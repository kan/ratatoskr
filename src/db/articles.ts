/**
 * MCP（src/mcp/）が記事を読むためのクエリ（issue #59）。SQL は src/db/ の外に書かない（CLAUDE.md）。
 *
 * 画面向けのクエリ（entries.ts）と分けたのは、引き方が違うため。画面は「未読を読む順に」引き、
 * こちらは「取り込んだ時刻の範囲で」「語を含む記事を」引く。既読の状態には一切触れない
 * （MCP は読み取り専用で、外から読まれても未読は減らない）。
 */

import { BODY_EXPR } from './entries';

/** 記事の 1 行。本文は持たない（一覧で全件の本文を読み出さないため） */
export interface ArticleRow {
  id: number;
  feed_id: number;
  feed_title: string;
  feed_url: string;
  url: string | null;
  title: string;
  published_at: number | null;
  stored_at: number;
  body_updated_at: number | null;
}

export interface ArticleWithBodyRow extends ArticleRow {
  /** サニタイズ済み HTML。全文があればそちら（entries.ts の読み出しと同じ式） */
  body: string;
}

export interface FeedSummaryRow {
  id: number;
  title: string;
  url: string;
  site_url: string | null;
  last_fetched_at: number | null;
  last_error: string | null;
  disabled: number;
}

const ARTICLE_COLUMNS = `e.id, e.feed_id, f.title AS feed_title, f.url AS feed_url, e.url, e.title,
         e.published_at, e.stored_at, e.body_updated_at`;

const BODY_COLUMN = `${BODY_EXPR} AS body`;

const ARTICLE_FROM = 'FROM entries e JOIN feeds f ON f.id = e.feed_id';

/**
 * 1 語の照合。タイトルか本文のどちらかに含むか。本文は文字のままの語と、実体参照にした語の
 * 両方で見る（searchArticles）。同じ値が 2 回渡ることもあるが、結果は変わらない
 */
const TERM_CONDITION = `(e.title LIKE ? ESCAPE '\\' OR ${BODY_EXPR} LIKE ? ESCAPE '\\'
                         OR ${BODY_EXPR} LIKE ? ESCAPE '\\')`;

/** 取り込んだ時刻（stored_at）とフィードでの絞り込み。どちらのツールも同じ意味で受ける */
export interface ArticleRange {
  /** stored_at がこれ以上（Unix 秒） */
  since: number | null;
  /** stored_at がこれ未満（Unix 秒） */
  until: number | null;
  /** 空なら全フィード */
  feedIds: number[];
}

function rangeConditions(range: ArticleRange): {
  conditions: string[];
  params: (number | string)[];
} {
  const conditions: string[] = [];
  const params: (number | string)[] = [];
  if (range.since !== null) {
    conditions.push('e.stored_at >= ?');
    params.push(range.since);
  }
  if (range.until !== null) {
    conditions.push('e.stored_at < ?');
    params.push(range.until);
  }
  if (range.feedIds.length > 0) {
    // **ID を 1 つの JSON にまとめて渡す。** D1 は 1 文にバインドできる値が 100 個までなので、
    // ID ごとに ? を並べると、feed_ids を多めに渡しただけで想定外のエラーになる
    conditions.push('e.feed_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(range.feedIds));
  }
  return { conditions, params };
}

/**
 * 範囲内の記事を id の昇順で返す。続きは afterId より大きい id から引く。
 *
 * **id で辿るので、何件あっても取りこぼさない。** id は取り込みの順に採番される
 * （不変条件 1）ので、ページを辿る間に新着が入っても、既に返した記事の間に割り込まない
 */
export async function selectRecentArticles(
  db: D1Database,
  range: ArticleRange & { afterId: number; limit: number },
): Promise<ArticleRow[]> {
  const { conditions, params } = rangeConditions(range);
  conditions.push('e.id > ?');
  const { results } = await db
    .prepare(
      `SELECT ${ARTICLE_COLUMNS}
         ${ARTICLE_FROM}
        WHERE ${conditions.join(' AND ')}
        ORDER BY e.id
        LIMIT ?`,
    )
    .bind(...params, range.afterId, range.limit)
    .all<ArticleRow>();
  return results;
}

/**
 * テキストの中で実体参照になっている文字を、同じ形に直す。src/crawler/sanitize.ts の
 * escapeHtml は `"` も `&quot;` にするが、本文のテキストの `"` は素のまま入っているので使わない
 */
function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** LIKE の特殊文字を文字どおりに扱わせる。ESCAPE '\' と対で使う */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * 全ての語を、タイトルか本文のどちらかに含む記事を新しい順に返す。続きは beforeId より
 * 小さい id から引く（null なら最新から）。
 *
 * **索引を使わずに全件を走査する。** 記事は保持期間（30 日）で消えるので件数に上限があり、
 * 週に数回の裏取りなら走査で足りる（issue #59 で決めた）。本文は HTML のまま照合するので、
 * 属性値（リンク先の URL など）に当たった記事も返る
 */
export async function searchArticles(
  db: D1Database,
  query: ArticleRange & { terms: string[]; beforeId: number | null; limit: number },
): Promise<ArticleWithBodyRow[]> {
  const { conditions, params } = rangeConditions(query);
  const bindings = [...params];
  for (const term of query.terms) {
    // 本文は HTML なので、`&` `<` `>` は実体参照で入っている（タイトルは文字のまま）。
    // 実体参照にした語でも照合する。文字のままの語も残すのは、`&` を素で書く配信元があるため
    conditions.push(TERM_CONDITION);
    const pattern = likePattern(term);
    bindings.push(pattern, pattern, likePattern(escapeHtmlText(term)));
  }
  if (query.beforeId !== null) {
    conditions.push('e.id < ?');
    bindings.push(query.beforeId);
  }
  const { results } = await db
    .prepare(
      `SELECT ${ARTICLE_COLUMNS}, ${BODY_COLUMN}
         ${ARTICLE_FROM}
        WHERE ${conditions.join(' AND ')}
        ORDER BY e.id DESC
        LIMIT ?`,
    )
    .bind(...bindings, query.limit)
    .all<ArticleWithBodyRow>();
  return results;
}

export async function selectArticleById(
  db: D1Database,
  id: number,
): Promise<ArticleWithBodyRow | null> {
  return db
    .prepare(
      `SELECT ${ARTICLE_COLUMNS}, ${BODY_COLUMN}
         ${ARTICLE_FROM}
        WHERE e.id = ?`,
    )
    .bind(id)
    .first<ArticleWithBodyRow>();
}

/**
 * 記事の URL から引く。候補の URL を順に試し、最初に見つかったものの最新の記事を返す。
 *
 * 同じ URL の記事は複数ありうる（同じ記事を配る別のフィードを購読しているとき）。
 * そのときは後から取り込んだ方を返す。entries.url だけの索引は無いので走査になるが、
 * 件数は保持期間で抑えられている
 */
export async function selectArticleByUrl(
  db: D1Database,
  urls: string[],
): Promise<ArticleWithBodyRow | null> {
  if (urls.length === 0) return null;
  const statement = db.prepare(
    `SELECT ${ARTICLE_COLUMNS}, ${BODY_COLUMN}
       ${ARTICLE_FROM}
      WHERE e.url = ?
      ORDER BY e.id DESC
      LIMIT 1`,
  );
  const results = await db.batch<ArticleWithBodyRow>(urls.map((url) => statement.bind(url)));
  for (const result of results) {
    const row = result.results[0];
    if (row !== undefined) return row;
  }
  return null;
}

export async function selectFeedSummaries(db: D1Database): Promise<FeedSummaryRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, title, url, site_url, last_fetched_at, last_error, disabled
         FROM feeds
        ORDER BY id`,
    )
    .all<FeedSummaryRow>();
  return results;
}
