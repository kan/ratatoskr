import type { FeedErrorKind } from '../../shared/types';
import { DIGEST_SUGGEST_THRESHOLD } from '../../shared/types';
import {
  markFetchFailure,
  markFetchSuccess,
  markDigestSuggested,
  markFetchUnchanged,
  markFullTextSuggested,
  markTranscribeSuggested,
  markTranslateSuggested,
  selectCrawlTargets,
  selectCrawlTargetsByIds,
  updateRecipe,
  type CrawlTarget,
} from '../db/feeds';
import {
  fillMissingAudio,
  insertEntries,
  selectKnownGuidHashes,
  type NewEntry,
} from '../db/entries';
import { sha256Hex } from '../lib/hash';
import { mayHaveTweetEmbed, resolveTweetEmbeds } from './embed';
import type { FetchBudget } from './fetch';
import { fillFullText, looksSummaryOnly, type FullTextOptions } from './fulltext';
import { createPoliteFetch } from './polite';
import { needsTranslation, translatePending } from './translate';
import { digestPending } from './digest';
import { sanitizeHtml } from './sanitize';
import { sourceFor } from './source';
import { titleFromBody } from './title';
import { httpUrl } from './url';
import {
  delayAfterFailure,
  intervalAfterNoUpdate,
  intervalAfterUpdate,
  shouldDisable,
} from './schedule';
import type { ParsedItem } from './types';

/**
 * クローラの入口。cron から呼ばれる。
 *
 * 1 回の実行で処理するフィード数は必ず絞る。サブリクエスト上限があるため、
 * LIMIT を外してはいけない（docs/DESIGN.md §5）。
 */

/** 1 回の cron で処理するフィード数 */
const MAX_FEEDS_PER_RUN = 20;
/** 同時に取りに行くフィード数。相手のサーバに配慮して広げない */
const CONCURRENCY = 4;
/** 1 フィードから 1 回に取り込む記事数の上限 */
const MAX_ITEMS_PER_FEED = 100;
/** last_error に入れる長さの上限 */
const MAX_ERROR_LENGTH = 500;

/**
 * 1 回の cron で取りに行く記事ページの上限（全フィード合わせて）。
 *
 * フィード本体を 20 本取ったうえに積み上がるので、サブリクエスト上限に収まる幅に
 * 抑える（docs/DESIGN.md §5）。全文取得を入れたフィードは数本のはずなので、
 * 定常状態ではここに当たらない
 */
const MAX_FULL_TEXT_PER_RUN = 20;

/**
 * 1 回の cron で訳す記事数の上限（全フィード合わせて。issue #42）。
 *
 * 1 記事に Workers AI を 1〜数回呼ぶ。5 分毎の実行なので 1 日に最大 2,880 記事ぶんになるが、
 * 実際には訳すフィードの新着の数で決まる。無料枠を食い潰さない程度に抑える
 */
const MAX_TRANSLATIONS_PER_RUN = 10;

/**
 * 1 回の cron で要約カードを作る記事数の上限（全フィード合わせて。issue #51）。
 *
 * 1 記事に Workers AI を 1 回呼ぶ。翻訳とは別の枠にする（同じ枠だと、新着の多いフィードの
 * カードが翻訳の分を食う）
 */
const MAX_DIGESTS_PER_RUN = 20;

export interface CrawlOptions {
  now?: number;
  limit?: number;
  concurrency?: number;
  /** テストや手動クロールで差し替える */
  fetchImpl?: typeof fetch;
  /** 指定すると next_fetch_at を無視してこのフィードだけを処理する */
  feedIds?: number[];
  /** 記事ページのどこが本文かを判定させる（M7）。無ければ点数だけで決める */
  ai?: Ai;
  /** 記事ページを取りに行ける数の上限。既定は MAX_FULL_TEXT_PER_RUN */
  fullTextLimit?: number;
  /** 訳せる記事数の上限。既定は MAX_TRANSLATIONS_PER_RUN */
  translateLimit?: number;
  /** 要約カードを作れる記事数の上限。既定は MAX_DIGESTS_PER_RUN */
  digestLimit?: number;
}

export interface CrawlSummary {
  /** 取りに行ったフィード数 */
  checked: number;
  /** 新着記事があったフィード数 */
  updated: number;
  /** 追加した記事の総数 */
  inserted: number;
  /** 取得・パースに失敗したフィード数 */
  failed: number;
  /**
   * 記事ページから本文を埋めた記事の id（M7）。
   *
   * 件数ではなく id を返すのは、手動更新（POST /api/feeds/:id/fetch）が
   * 「本文が差し替わった記事」をクライアントに返すため。既にクライアントが
   * 持っている記事なので、id が無いと差分として取り出しようがない
   */
  filledEntryIds: number[];
}

export async function crawl(env: Env, options: CrawlOptions = {}): Promise<CrawlSummary> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  // フィードをまたいで減っていく。1 本のフィードが使い切ることがある
  const budget: FetchBudget = { remaining: options.fullTextLimit ?? MAX_FULL_TEXT_PER_RUN };
  // 外向きの要求は全てこの包みを通す（issue #39）。同じホストへは 1 本ずつ、
  // 流量の制限を受けたホストにはその回もう出さない、記事ページは robots.txt を見る。
  // robots.txt を取りに行く分も、記事ページと同じ枠から引く
  const polite = createPoliteFetch(options.fetchImpl ?? fetch, { db: env.DB, now, budget });
  const fetchImpl = polite.fetch;
  const concurrency = options.concurrency ?? CONCURRENCY;

  const targets = options.feedIds
    ? await selectCrawlTargetsByIds(env.DB, options.feedIds)
    : await selectCrawlTargets(env.DB, now, options.limit ?? MAX_FEEDS_PER_RUN);

  const summary: CrawlSummary = {
    checked: targets.length,
    updated: 0,
    inserted: 0,
    failed: 0,
    filledEntryIds: [],
  };
  const translateBudget: FetchBudget = {
    remaining: options.translateLimit ?? MAX_TRANSLATIONS_PER_RUN,
  };
  const digestBudget: FetchBudget = { remaining: options.digestLimit ?? MAX_DIGESTS_PER_RUN };

  // Promise.allSettled をチャンクに分けて回す。1 本の失敗で他を巻き込まない
  for (let i = 0; i < targets.length; i += concurrency) {
    const chunk = targets.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      chunk.map((target) =>
        crawlFeed(env.DB, target, now, {
          fetchImpl,
          fetchPage: polite.page,
          ai: options.ai ?? env.AI,
          budget,
          translateBudget,
          digestBudget,
        }),
      ),
    );

    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        // crawlFeed 内で拾い切れなかった例外。フィードの状態は更新できていないので
        // 記録だけして次回の cron に任せる
        console.error('crawl failed unexpectedly', chunk[index].url, result.reason);
        summary.failed += 1;
        continue;
      }
      if (result.value.failed) summary.failed += 1;
      if (result.value.inserted > 0) summary.updated += 1;
      summary.inserted += result.value.inserted;
      summary.filledEntryIds.push(...result.value.filled);
    }
  }

  return summary;
}

interface FeedResult {
  inserted: number;
  failed: boolean;
  /** 記事ページから本文を埋めた記事の id（M7） */
  filled: number[];
}

interface CrawlFeedOptions extends FullTextOptions {
  translateBudget: FetchBudget;
  digestBudget: FetchBudget;
}

async function crawlFeed(
  db: D1Database,
  target: CrawlTarget,
  now: number,
  options: CrawlFeedOptions,
): Promise<FeedResult> {
  const source = sourceFor(target);
  const outcome = await source.fetch(target, options.fetchImpl, now, {
    fetchPage: options.fetchPage,
    ai: options.ai,
    saveRecipe: (json, recipeSource) => updateRecipe(db, target.id, json, recipeSource),
  });

  if (outcome.kind === 'error') {
    await recordFailure(db, target, now, outcome.message, outcome.reason, outcome.retryAfter);
    return { inserted: 0, failed: true, filled: [] };
  }

  if (outcome.kind === 'notModified' || outcome.kind === 'unchanged') {
    const fetchInterval = intervalAfterNoUpdate(target.fetchInterval, source.maxInterval);
    await markFetchUnchanged(db, {
      id: target.id,
      now,
      nextFetchAt: now + fetchInterval,
      fetchInterval,
    });
    // 新着が無くても、まだ全文の入っていない未読は埋める。設定を入れた直後に
    // 手持ちの未読が置き去りになるのを防ぐ
    const { filled } = await fillFullText(db, target, options);
    return {
      inserted: 0,
      failed: false,
      filled: [...filled, ...(await enrich(db, target, options))],
    };
  }

  const parsed = outcome.feed;

  // フィードは新しい記事から並べるのが通例。逆順に入れて、古い記事ほど小さい
  // id を持つようにする。id の並びがそのまま読む順序になる（CLAUDE.md 不変条件 1）
  const items = parsed.items.slice(0, MAX_ITEMS_PER_FEED).reverse();
  const baseUrl = parsed.siteUrl ?? target.url;
  const rows = await Promise.all(items.map((item) => toNewEntry(target.id, item, baseUrl)));

  // 埋め込みを埋める前に測る。埋めた分だけ本文が伸びるので、後で測ると
  // 要約しか配信していないフィードを取りこぼす
  const summaryOnly = !target.fullText && looksSummaryOnly(rows);

  // **全文取得を入れているフィードでもここで解決する。** 記事ページ側の本文が
  // 採用されたときは無駄になるが、採用されなかった記事（抽出が短すぎた・ページが
  // 取れなかった）はフィード本文が読み出しに使われるので、飛ばすと「全文取得を
  // 入れたせいで埋め込みが消える」ことになる。
  //
  // 無駄の側はほぼ起きない。全文取得を入れるのは要約しか配信しないフィードで、
  // その要約に埋め込みは載っていない（手元の購読を数えたところ、フィード本文に
  // ポストの引用を持つフィードは全て全文取得を入れていないものだった）。
  // mayHaveTweetEmbed の足切りで、そういうフィードは 1 回も取りに行かない
  await resolveEmbedsInNewEntries(db, target.id, rows, options);
  // **本文が確定してから見出しを作る。** 埋め込みを解いた後の本文を見るので、
  // 引用だけの記事（フィードには空の blockquote しか無い）でも見出しが付く
  await fillMissingTitles(db, target.id, rows);
  const inserted = await insertEntries(db, rows, now);

  const fetchInterval =
    inserted > 0
      ? intervalAfterUpdate()
      : intervalAfterNoUpdate(target.fetchInterval, source.maxInterval);
  await markFetchSuccess(db, {
    id: target.id,
    now,
    nextFetchAt: now + fetchInterval,
    fetchInterval,
    etag: outcome.etag,
    lastModified: outcome.lastModified,
    contentHash: outcome.contentHash,
    title: parsed.title,
    siteUrl: parsed.siteUrl,
  });

  // 要約しか配信していないなら、購読管理画面で全文取得を勧める。
  // 勧めるだけで取りには行かない。相手のサーバに記事の数だけ取りに行く動作なので、
  // 始めるかどうかはユーザが決める（migrations/0003_full_text.sql）
  if (summaryOnly) await markFullTextSuggested(db, target.id);
  // 日本語でないなら訳すことを勧める（issue #42）。勧めるだけで、訳すかはユーザが決める
  if (!target.translate && looksForeign(rows)) await markTranslateSuggested(db, target.id);
  // 音声付きの記事が初めて届いたら文字起こしを勧め（issue #46）、取り込み済みの記事にも
  // 音声を書き足す（音声の列ができる前から購読していた Podcast のため）。1 度知れば
  // 以降は何もしない（勧めの印が 0 でなくなる）
  if (!target.podcast && rows.some((row) => row.audio !== undefined)) {
    await fillMissingAudio(db, rows);
    await markTranscribeSuggested(db, target.id);
  }
  // 新着が多ければ要約カードを勧める（issue #51）。勧めるだけで、作るかはユーザが決める
  if (!target.digest && !target.digestSettled && inserted > 0) {
    await markDigestSuggested(db, target.id, now, DIGEST_SUGGEST_THRESHOLD);
  }

  // **全文を取ってから訳し、要約カードを作る。** どちらも読み出す本文（全文があれば全文）
  // から作るので、逆の順にすると要約から作った後で全文が入り、作り直しになる
  const { filled } = await fillFullText(db, target, options);
  return { inserted, failed: false, filled: [...filled, ...(await enrich(db, target, options))] };
}

/**
 * 全文を取った後の仕事（翻訳と要約カード）。書き込んだ記事の id を返す。
 *
 * 2 つは互いに依存しない（要約カードは訳文ではなく原文から作る）ので並べて進める。
 * 両方が同じ記事に書いたときは id を 1 つにまとめる。
 *
 * **メールの取り込み（src/mail/ingest.ts）もここを通す。** メールのフィードはクロールの
 * 対象から外してあるので、後の仕事を足したときに片方だけに書き足すと、メールにだけ効かない
 */
export async function enrich(
  db: D1Database,
  target: Pick<CrawlTarget, 'id' | 'translate' | 'digest'>,
  options: Pick<CrawlFeedOptions, 'ai' | 'translateBudget' | 'digestBudget'>,
): Promise<number[]> {
  const [translated, digested] = await Promise.all([
    translatePending(db, target, { ai: options.ai, budget: options.translateBudget }),
    digestPending(db, target, { ai: options.ai, budget: options.digestBudget }),
  ]);
  return [...new Set([...translated, ...digested])];
}

/**
 * 取り込んだ記事が日本語でないか。見出しを繋げて見る（本文は要約しか無いことがあり、
 * 見出し 1 本では短すぎて判定できない）
 */
function looksForeign(rows: NewEntry[]): boolean {
  return needsTranslation(rows.map((row) => row.title).join(' '));
}

/**
 * フィードが配信した本文に埋め込まれた X のポストを、読める形に直す（M7）。
 *
 * **まだ取り込んでいない記事だけを対象にする。** フィードは更新のたびに全件を
 * 配り直すので、既知の記事まで対象にすると同じポストを何度も問い合わせることになる。
 * 埋め込みを含む記事はごく一部なので、文字列で足切りしてから DB を引く。
 */
async function resolveEmbedsInNewEntries(
  db: D1Database,
  feedId: number,
  rows: NewEntry[],
  options: FullTextOptions,
): Promise<void> {
  const candidates = rows.filter((row) => mayHaveTweetEmbed(row.body));
  if (candidates.length === 0) return;

  const known = await selectKnownGuidHashes(
    db,
    feedId,
    candidates.map((row) => row.guidHash),
  );
  for (const row of candidates) {
    if (known.has(row.guidHash)) continue;
    row.body = await resolveTweetEmbeds(row.body, options);
  }
}

/**
 * タイトルを配らないフィードで、本文の書き出しを見出しに補う（src/crawler/title.ts）。
 *
 * **まだ取り込んでいない記事だけを対象にする。** フィードは更新のたびに全件を
 * 配り直すので、既知の記事まで対象にすると毎クロール 100 件ぶんの走査が無駄になる
 * （取り込みは `INSERT OR IGNORE` なので、既知の行の題はどのみち書き換わらない）。
 * 埋め込みの解決と同じ考え方。
 *
 * `guidHash` は既に `toNewEntry` で元の item から作ってあるので、ここで題を
 * 補っても記事の同一性は動かない（導出した値を識別に混ぜると、フィードが本文を
 * 書き直しただけで別の記事として入り直す）。
 */
async function fillMissingTitles(db: D1Database, feedId: number, rows: NewEntry[]): Promise<void> {
  const candidates = rows.filter((row) => row.title === '');
  if (candidates.length === 0) return;

  const known = await selectKnownGuidHashes(
    db,
    feedId,
    candidates.map((row) => row.guidHash),
  );
  for (const row of candidates) {
    if (known.has(row.guidHash)) continue;
    row.title = await titleFromBody(row.body);
  }
}

async function toNewEntry(feedId: number, item: ParsedItem, baseUrl: string): Promise<NewEntry> {
  const url = item.url === null ? null : absoluteUrl(item.url, baseUrl);
  return {
    feedId,
    guidHash: await guidHash(item),
    url,
    title: item.title,
    author: item.author,
    // 生のフィード HTML は DB に入れない（CLAUDE.md の不変条件 4）。
    // 本文中の相対 URL の基準には絶対化した記事 URL を使う。item.url をそのまま
    // 渡すと、相対リンクを返すフィードでは基準自体が相対 URL になり、
    // 本文中の href / src が全て落ちる
    body: await sanitizeHtml(item.body, url ?? baseUrl),
    publishedAt: item.publishedAt,
    ...resolveAudio(item, baseUrl),
  };
}

/**
 * エピソードの音声を絶対 URL にして添える（issue #46）。http / https 以外は捨てる
 * （画面がそのまま audio 要素の src にするため。javascript: などを通さない）。
 * 相対 URL はフィードの側を基準にする（記事のページではなく、フィードに書かれた値なので）
 */
function resolveAudio(item: ParsedItem, baseUrl: string): Pick<NewEntry, 'audio'> {
  if (item.audio === undefined) return {};
  const url = httpUrl(item.audio.url, baseUrl);
  return url === null ? {} : { audio: { ...item.audio, url: url.href } };
}

/**
 * 同一性判定の材料を選ぶ。guid → link → title + published の優先順
 * （docs/DESIGN.md §3）。どれも無いフィードでも決定的な値になるようにする。
 */
function guidHash(item: ParsedItem): Promise<string> {
  const source = item.guid ?? item.url ?? `${item.title}\n${item.publishedAt ?? ''}`;
  return sha256Hex(source);
}

function absoluteUrl(url: string, baseUrl: string): string | null {
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return null;
  }
}

async function recordFailure(
  db: D1Database,
  target: CrawlTarget,
  now: number,
  message: string,
  reason: FeedErrorKind,
  retryAfter: number | undefined,
): Promise<void> {
  const failures = target.consecutiveFailures + 1;
  await markFetchFailure(db, {
    id: target.id,
    now,
    nextFetchAt: now + delayAfterFailure(failures, retryAfter),
    failures,
    message: message.slice(0, MAX_ERROR_LENGTH),
    reason,
    disabled: shouldDisable(failures),
  });
}
