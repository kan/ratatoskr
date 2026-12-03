import type { DigestKind, EntryDigest } from '../../shared/types';
import { DIGEST_KINDS, isDigestKind } from '../../shared/types';
import { selectUndigested, updateDigests } from '../db/entries';
import { withPurpose } from '../lib/ai-usage';
import { errorMessage } from '../lib/errors';
import { asArray, asString } from '../lib/json';
import { readAnswer, readJsonObject, TEXT_MODEL } from './choose';
import { reserveBudget, type FetchBudget } from './fetch';
import { CODE_TAGS, elementScope, htmlResponse, onEndTag } from './rewriter';
import { normalizeText } from './title';

/**
 * 記事に要約カードを添える（issue #51）。
 *
 * 更新の多いブログ（DevelopersIO は re:Invent の時期だと 7 時間で 30 件）は、見出しだけでは
 * 中身がつかめず、本文を開かないと読むか流すかを決められない。そこで取り込みと同じ
 * クロールの中で、記事 1 件ごとに「どんな記事か・何をしたか・何がわかったか」を作って添える。
 * **見出しはそのまま残す**（docs/DESIGN.md「見出しは要約や言い換えにしない」）。
 *
 * - **LLM には本文のテキストだけを渡す。** h2 / h3 の見出しは行頭の印で残し、コード
 *   （pre / code）は落とす。翻訳（translate.ts）が LLM にコードを見せないのと同じ考え方で、
 *   コードは要約の材料にならず、文脈長を食うだけ
 * - **1 記事に 1 回だけ問い合わせる。** 数件をまとめると、1 件の応答が崩れただけで
 *   まとめた全件を捨てることになる。neurons はトークン数で決まるので、まとめて減るのは
 *   指示の分だけ
 * - **カードは HTML ではなく値で持つ**（EntryDigest）。画面は文字として描くだけで、
 *   v-html にもサニタイズにも通さない（不変条件 4 の外に置く）
 * - 文字数・コード・画像の数は AI を使わずに本文から数える
 */

/** LLM に見せる本文の文字数の上限。超えた分は捨てる（何の記事かは頭で分かる） */
const MAX_TEXT_CHARS = 6000;

/** 1 フィードにつき 1 回のクロールで作る記事数 */
const MAX_PER_FEED = 10;

/** 応答の各欄の長さの上限。超えたら崩れた応答とみなす（1〜2 文を頼んである） */
const MAX_TLDR_CHARS = 200;
const MAX_TAKEAWAY_CHARS = 150;
const MAX_TOPIC_CHARS = 60;
const MAX_TOPICS = 3;

/** 前で行を改める要素。テキストが行の切れ目なしにくっつかないようにする */
const BLOCK_TAGS = 'p, div, li, br, blockquote, tr, figcaption, h1, h4, h5, h6, dt, dd';

const KIND_GUIDE: Record<DigestKind, string> = {
  howto: '実際に試した手順や結果を書いた記事（やってみた）',
  update: '新機能・新サービス・アップデートの紹介',
  report: 'イベントやセッションのレポート',
  explain: '仕組みや概念の解説',
  other: 'どれにも当てはまらない',
};

const SYSTEM_PROMPT = [
  'あなたはブログやニュースの記事を読み、読む前に中身をつかむための要約カードを作ります。',
  '与えられるのは記事の見出しと本文のテキストです。コードは省いてあります。',
  '「## 」「### 」で始まる行は本文中の小見出しです。',
  '次の形の JSON オブジェクトだけを返してください。前置き・説明・コードブロックの囲みは付けません。',
  '{"kind": "…", "topics": ["…"], "tldr": "…", "takeaway": "…"}',
  '- kind: 記事の種類。次のどれか 1 つ。',
  ...DIGEST_KINDS.map((kind) => `  ${kind}: ${KIND_GUIDE[kind]}`),
  `- topics: 記事が扱うサービスや技術の名前。本文の表記のまま、多くて ${MAX_TOPICS} つ。`,
  '- tldr: 何をした記事か。日本語の 1〜2 文。',
  '- takeaway: 結論、わかったこと。日本語の 1 文。',
  '記事が日本語でなくても、tldr と takeaway は日本語で書いてください。',
  '本文に書かれていないことは書かないでください。',
].join('\n');

/** 本文から拾ったもの。text は LLM に渡すテキスト、残りはカードにそのまま載せる数 */
export interface DigestSource {
  text: string;
  /** コードを除いた本文の文字数（空白は数えない） */
  chars: number;
  codeBlocks: number;
  images: number;
}

/**
 * 本文の HTML から、LLM に渡すテキストと、AI を使わずに出す数を拾う。
 *
 * テキストのかけらは実体参照を含んだ HTML のソースのまま渡ってくるので、行に組んでから
 * 行ごとに実体参照を戻して空白を畳む
 */
export async function readDigestSource(html: string): Promise<DigestSource> {
  let dropped = 0;
  let codeBlocks = 0;
  let images = 0;
  let raw = '';
  const rewriter = new HTMLRewriter()
    .on(CODE_TAGS, {
      element(element) {
        if (element.tagName === 'pre') codeBlocks += 1;
        elementScope(
          element,
          () => (dropped += 1),
          () => (dropped -= 1),
        );
      },
    })
    .on('img', {
      element() {
        images += 1;
      },
    })
    .on('h2, h3', {
      element(element) {
        if (dropped > 0) return;
        raw += element.tagName === 'h2' ? '\n## ' : '\n### ';
        onEndTag(element, () => (raw += '\n'));
      },
    })
    .on(BLOCK_TAGS, {
      element() {
        if (dropped === 0) raw += '\n';
      },
    })
    .onDocument({
      text(chunk) {
        if (dropped === 0) raw += chunk.text;
      },
    });
  await rewriter.transform(htmlResponse(html)).text();

  const lines = raw
    .split('\n')
    .map(normalizeText)
    // 印だけ残った小見出し（中身がコードだけだった）は落とす
    .filter((line) => line !== '' && line !== '##' && line !== '###');
  const chars = lines
    .map((line) => line.replace(/^#{2,3} /u, ''))
    .join('')
    .replace(/\s/gu, '').length;
  return { text: lines.join('\n'), chars, codeBlocks, images };
}

/** AI が作る欄 */
type DigestSummary = Pick<EntryDigest, 'kind' | 'topics' | 'tldr' | 'takeaway'>;

/**
 * 応答からカードの欄を読む。形が崩れている・欄が空・長すぎる応答は null（使わない）
 */
export function parseDigestAnswer(answer: string): DigestSummary | null {
  const value = readJsonObject(answer);
  if (value === null || !isDigestKind(value.kind)) return null;

  const tldr = normalizeText(asString(value.tldr) ?? '');
  const takeaway = normalizeText(asString(value.takeaway) ?? '');
  if (tldr === '' || tldr.length > MAX_TLDR_CHARS) return null;
  if (takeaway === '' || takeaway.length > MAX_TAKEAWAY_CHARS) return null;

  // 欄の形が違うものは捨てるが、題目は飾りなので、崩れた 1 つのためにカードごと捨てない
  const topics = [
    ...new Set(
      asArray(value.topics).flatMap((topic) => {
        const text = normalizeText(asString(topic) ?? '');
        return text === '' || text.length > MAX_TOPIC_CHARS ? [] : [text];
      }),
    ),
  ].slice(0, MAX_TOPICS);
  return { kind: value.kind, topics, tldr, takeaway };
}

/**
 * 作れなかった理由。**取り直してよいかで分ける**（翻訳の TranslationFailure と同じ）。
 *
 * - unavailable … Workers AI が使えなかった（障害・無料枠切れ）。時間を置けば作れる
 * - unreadable … 応答が読めなかった。同じ記事は同じ応答になりやすく、取り直しても
 *   無料枠を使い続けるだけ
 */
export type DigestFailure = 'unavailable' | 'unreadable';

/** 記事 1 件のカードを作る。本文に文字が無ければ問い合わせずに unreadable */
export async function digestEntry(
  title: string,
  bodyHtml: string,
  ai: Ai,
): Promise<EntryDigest | DigestFailure> {
  const source = await readDigestSource(bodyHtml);
  if (source.text === '') return 'unreadable';

  let answer: string;
  try {
    const result = await ai.run(TEXT_MODEL, {
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `見出し: ${title}\n\n${source.text.slice(0, MAX_TEXT_CHARS)}`,
        },
      ],
      max_tokens: 512,
      temperature: 0,
    });
    answer = readAnswer(result);
  } catch (err) {
    console.warn('要約カードを作れなかった', errorMessage(err));
    return 'unavailable';
  }
  const summary = parseDigestAnswer(answer);
  if (summary === null) return 'unreadable';
  return {
    ...summary,
    chars: source.chars,
    codeBlocks: source.codeBlocks,
    images: source.images,
  };
}

export interface DigestOptions {
  ai: Ai | undefined;
  /** cron 1 回で作れる記事数。フィードをまたいで減っていく（Workers AI の無料枠のため） */
  budget: FetchBudget;
}

/**
 * 要約カードを入れたフィードの、まだカードの無い未読に作る（取り込みの後、同じクロールの中で）。
 *
 * **全文を取ってから作る。** カードは読み出す本文（全文があれば全文）の原文から作るので、
 * 全文が後から入ったら作り直す。上限で溢れた分はカード無しで先に届き、次の回に作って
 * 差分同期で差し替える（body_updated_at。翻訳と同じ）。
 *
 * @returns カードを書き込んだ記事の id
 */
export async function digestPending(
  db: D1Database,
  feed: { id: number; digest: boolean },
  options: DigestOptions,
): Promise<number[]> {
  if (!feed.digest || options.ai === undefined || options.budget.remaining <= 0) return [];
  // **引けた件数だけ枠を取る。** 先に上限ぶんを押さえると、同じ回に並べて処理している
  // 他のフィードは、後で返される枠を待たずに 0 件で終わる（1 フィード 10 件・1 回 20 件なので、
  // 2 本で押さえ切ってしまう）
  const candidates = await selectUndigested(db, feed.id, MAX_PER_FEED);
  const targets = candidates.slice(0, reserveBudget(options.budget, candidates.length));

  const ai = withPurpose(options.ai, 'digest');
  // 記事は互いに依存しないので並べて問い合わせる（待ちは CPU 時間に計上されない）
  const outcomes = await Promise.all(
    targets.map(async (target) => {
      const digest = await digestEntry(target.title, target.body, ai);
      // **AI が使えないときは印を付けない。** 付けると、障害や無料枠切れの間に回ってきた
      // 記事が二度と作られない（翻訳で踏んだのと同じ）
      if (digest === 'unavailable') return null;
      // 読めない応答・文字の無い本文には印を付けて取り直しを止める
      return { id: target.id, digest: typeof digest === 'string' ? '' : JSON.stringify(digest) };
    }),
  );
  const rows = outcomes.filter((row) => row !== null);
  await updateDigests(db, rows);
  return rows.filter((row) => row.digest !== '').map((row) => row.id);
}
