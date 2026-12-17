/**
 * MCP のツール（issue #59）。**全て読み取り専用。** 既読・ピン・購読の変更は出さない。
 *
 * 時刻の入出力は ISO 8601 にする（呼ぶ側が LLM なので、Unix 秒より取り違えにくい）。
 * 中では Unix 秒で扱う（CLAUDE.md）。
 */

import {
  type ArticleRange,
  type ArticleRow,
  searchArticles,
  selectArticleById,
  selectArticleByUrl,
  selectFeedSummaries,
  selectRecentArticles,
} from '../db/articles';
import { sha256Hex } from '../lib/hash';
import { asNumber, asString } from '../lib/json';
import { htmlToMarkdown, snippetOf } from './markdown';

/** 呼び出しの引数が誤っているとき。MCP ではツールの失敗（isError）として返し、呼ぶ側に直させる */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

type ToolHandler = (db: D1Database, args: Record<string, unknown>) => Promise<unknown>;

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  handler: ToolHandler;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const MAX_FEED_IDS = 100;
const MAX_TERMS = 5;
const MAX_QUERY_LENGTH = 200;

/**
 * 整数の引数の範囲。**スキーマと検証の両方をここから作る。** 別々に書くと、LLM に見せる上限と
 * 実際に断る上限が食い違う
 */
interface IntRange {
  default: number;
  min: number;
  max: number;
}

const RECENT_LIMIT: IntRange = { default: 50, min: 1, max: 100 };
const SEARCH_LIMIT: IntRange = { default: 20, min: 1, max: 50 };
const OFFSET: IntRange = { default: 0, min: 0, max: Number.MAX_SAFE_INTEGER };
const MAX_CHARS: IntRange = { default: 50_000, min: 1000, max: 200_000 };

function intSchema(range: IntRange, description?: string) {
  return {
    type: 'integer',
    minimum: range.min,
    maximum: range.max,
    default: range.default,
    ...(description === undefined ? {} : { description }),
  };
}

const RANGE_PROPERTIES = {
  since: {
    type: 'string',
    description: '取り込んだ時刻（fetched_at）がこの時刻以降の記事に絞る。ISO 8601',
  },
  until: {
    type: 'string',
    description: '取り込んだ時刻（fetched_at）がこの時刻より前の記事に絞る。ISO 8601',
  },
  feed_ids: {
    type: 'array',
    items: { type: 'integer' },
    maxItems: MAX_FEED_IDS,
    description: 'フィードの ID（list_feeds の feed_id）。省くと全フィード',
  },
};

const CURSOR_PROPERTY = {
  type: 'string',
  description: '前の応答の next_cursor。続きを引くときに渡す',
};

const TOOLS: Tool[] = [
  {
    name: 'list_feeds',
    title: 'フィードの一覧',
    description:
      '購読しているフィードの一覧。feed_ids の指定に使う。last_fetched_at が古い、または last_error が' +
      'あるフィードは、取得が止まっている可能性がある',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    handler: listFeeds,
  },
  {
    name: 'list_recent_articles',
    title: '新着記事の一覧',
    description:
      '取り込んだ時刻（fetched_at）が期間内の記事を、取り込んだ順に返す。next_cursor が null に' +
      'なるまで辿れば、期間内の記事を漏れなく拾える。fetched_at で絞るので、公開日の古い記事が' +
      '後から取り込まれても拾える。既読で 30 日を過ぎた記事は消えている',
    inputSchema: {
      type: 'object',
      properties: {
        ...RANGE_PROPERTIES,
        limit: intSchema(RECENT_LIMIT),
        cursor: CURSOR_PROPERTY,
      },
      required: ['since'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: listRecentArticles,
  },
  {
    name: 'search_articles',
    title: '記事の検索',
    description:
      'タイトルか本文に語を含む記事を、新しく取り込んだ順に返す。空白で区切った語は全てを含む記事に' +
      '絞る（AND）。部分一致で、英字の大小は区別しない。snippet は最初に当たった語の前後。' +
      '既読で 30 日を過ぎた記事は消えているので引けない',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_LENGTH },
        ...RANGE_PROPERTIES,
        limit: intSchema(SEARCH_LIMIT),
        cursor: CURSOR_PROPERTY,
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: searchArticlesTool,
  },
  {
    name: 'get_article',
    title: '記事の全文',
    description:
      '記事の全文を Markdown で返す。article_id か source_url のどちらか一方で指定する。本文中の' +
      'リンクは本文に残し、links にも並べる。body が max_chars で切れたときは truncated が true に' +
      'なり、next_offset を offset に渡すと続きを読める。content_hash は本文が変わると変わる',
    inputSchema: {
      type: 'object',
      properties: {
        article_id: { type: 'integer', minimum: 1 },
        source_url: { type: 'string', description: '記事の URL（元のサイトの URL）' },
        offset: intSchema(OFFSET, 'body の開始位置（文字）'),
        max_chars: intSchema(MAX_CHARS, 'body の最大の文字数'),
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: getArticle,
  },
];

/** tools/list で返す形（ハンドラを除く） */
export function toolDefinitions(): Omit<Tool, 'handler'>[] {
  return TOOLS.map(({ handler: _handler, ...definition }) => definition);
}

export function findTool(name: string): ToolHandler | null {
  return TOOLS.find((tool) => tool.name === name)?.handler ?? null;
}

async function listFeeds(db: D1Database): Promise<unknown> {
  const rows = await selectFeedSummaries(db);
  return {
    feeds: rows.map((row) => ({
      feed_id: row.id,
      name: feedName(row.title, row.url),
      feed_url: row.url,
      site_url: row.site_url,
      last_fetched_at: isoOrNull(row.last_fetched_at),
      last_error: row.last_error,
      disabled: row.disabled === 1,
    })),
  };
}

async function listRecentArticles(db: D1Database, args: Record<string, unknown>): Promise<unknown> {
  const range = readRange(args, true);
  const limit = readInt(args, 'limit', RECENT_LIMIT);
  const afterId = readCursor(args) ?? 0;

  const rows = await selectRecentArticles(db, { ...range, afterId, limit: limit + 1 });
  const { page, nextCursor } = paginate(rows, limit);
  return { articles: page.map(articleMeta), next_cursor: nextCursor };
}

async function searchArticlesTool(db: D1Database, args: Record<string, unknown>): Promise<unknown> {
  const query = asString(args.query)?.trim() ?? '';
  if (query === '') throw new ToolInputError('query を指定する');
  if (query.length > MAX_QUERY_LENGTH) {
    throw new ToolInputError(`query は ${MAX_QUERY_LENGTH} 文字以内で指定する`);
  }
  const terms = [...new Set(query.split(/\s+/u))];
  if (terms.length > MAX_TERMS) throw new ToolInputError(`語は ${MAX_TERMS} 個までにする`);

  const range = readRange(args, false);
  const limit = readInt(args, 'limit', SEARCH_LIMIT);
  const beforeId = readCursor(args);

  const rows = await searchArticles(db, { ...range, terms, beforeId, limit: limit + 1 });
  const { page, nextCursor } = paginate(rows, limit);
  const articles = await Promise.all(
    page.map(async (row) => {
      const { markdown } = await htmlToMarkdown(row.body);
      return { ...articleMeta(row), snippet: snippetOf(markdown, terms) };
    }),
  );
  return { articles, next_cursor: nextCursor };
}

/** limit より 1 件多く引いた行から、返すページと続きのカーソル（最後に返した記事の id）を作る */
function paginate<T extends { id: number }>(
  rows: T[],
  limit: number,
): { page: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  return { page, nextCursor: rows.length > limit ? String(page[page.length - 1].id) : null };
}

async function getArticle(db: D1Database, args: Record<string, unknown>): Promise<unknown> {
  const hasId = args.article_id !== undefined;
  const hasUrl = args.source_url !== undefined;
  if (hasId === hasUrl) {
    throw new ToolInputError('article_id か source_url のどちらか一方を指定する');
  }
  const offset = readInt(args, 'offset', OFFSET);
  const maxChars = readInt(args, 'max_chars', MAX_CHARS);

  let row;
  if (hasId) {
    const id = asNumber(args.article_id);
    if (id === null || id < 1) throw new ToolInputError('article_id は 1 以上の整数で指定する');
    row = await selectArticleById(db, id);
  } else {
    row = await selectArticleByUrl(db, urlCandidates(asString(args.source_url) ?? ''));
  }
  if (row === null) {
    throw new ToolInputError(
      '記事が見つからない。まだ取り込まれていないか、保持期間（既読で 30 日）を過ぎて消えている',
    );
  }

  const { markdown, links } = await htmlToMarkdown(row.body);
  // 文字数はコードポイントで数える。切る位置で絵文字のサロゲートペアを割らないため
  const chars = [...markdown];
  const end = offset + maxChars;
  return {
    ...articleMeta(row),
    content_hash: await sha256Hex(row.body),
    total_chars: chars.length,
    offset,
    truncated: end < chars.length,
    next_offset: end < chars.length ? end : null,
    body: chars.slice(offset, end).join(''),
    links,
  };
}

/**
 * source_url の照合に使う候補。保存した URL は new URL() を通した形（sanitize と同じ）なので、
 * 渡された URL も同じ形に直す。末尾のスラッシュの有無だけが違う URL も試す
 * （週次チェックで見つけた URL を手で写すと、ここがずれやすい）
 */
function urlCandidates(raw: string): string[] {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ToolInputError('source_url は絶対 URL で指定する');
  }
  url.hash = '';
  const primary = url.href;
  const candidates = [primary];
  if (raw.trim() !== primary) candidates.push(raw.trim());
  if (url.search === '') {
    candidates.push(url.pathname.endsWith('/') ? primary.replace(/\/$/u, '') : `${primary}/`);
  }
  return [...new Set(candidates)];
}

function articleMeta(row: ArticleRow) {
  return {
    article_id: row.id,
    feed_id: row.feed_id,
    feed_name: feedName(row.feed_title, row.feed_url),
    title: row.title,
    source_url: row.url,
    published_at: isoOrNull(row.published_at),
    fetched_at: iso(row.stored_at),
    updated_at: isoOrNull(row.body_updated_at),
  };
}

/** タイトルを配らないフィードもあるので、そのときは URL で呼ぶ */
function feedName(title: string, url: string): string {
  return title === '' ? url : title;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

function isoOrNull(seconds: number | null): string | null {
  return seconds === null ? null : iso(seconds);
}

function readRange(args: Record<string, unknown>, sinceRequired: boolean): ArticleRange {
  const since = readTime(args, 'since');
  if (sinceRequired && since === null) throw new ToolInputError('since を指定する');
  const until = readTime(args, 'until');

  const raw = args.feed_ids ?? [];
  if (!Array.isArray(raw)) throw new ToolInputError('feed_ids は整数の配列で指定する');
  if (raw.length > MAX_FEED_IDS) {
    throw new ToolInputError(`feed_ids は ${MAX_FEED_IDS} 個までにする`);
  }
  const feedIds = raw.map((value: unknown) => {
    const id = asNumber(value);
    if (id === null || id < 1) throw new ToolInputError('feed_ids は整数の配列で指定する');
    return id;
  });
  return { since, until, feedIds };
}

/** ISO 8601 の日付か日時。日付だけなら UTC の 0 時として読む（Date.parse の決まり） */
function readTime(args: Record<string, unknown>, name: string): number | null {
  const value = args[name];
  if (value === undefined || value === null) return null;
  const text = asString(value);
  // Date.parse は「Dec 14 2026」のような形も読むが、読み方が実装に任されている。ISO 8601 だけ通す
  const ms = text !== null && /^\d{4}-\d{2}-\d{2}/u.test(text) ? Date.parse(text) : Number.NaN;
  if (Number.isNaN(ms)) throw new ToolInputError(`${name} は ISO 8601 の日時で指定する`);
  return Math.floor(ms / 1000);
}

function readInt(args: Record<string, unknown>, name: string, range: IntRange): number {
  const value = args[name];
  if (value === undefined || value === null) return range.default;
  const number = asNumber(value);
  if (number === null || number < range.min || number > range.max) {
    throw new ToolInputError(`${name} は ${range.min} 以上 ${range.max} 以下の整数で指定する`);
  }
  return number;
}

/** カーソルは記事の id の文字列。呼ぶ側には中身を決めていない値として渡している */
function readCursor(args: Record<string, unknown>): number | null {
  const value = args.cursor;
  if (value === undefined || value === null || value === '') return null;
  const text = asString(value);
  const id = text !== null && /^\d+$/u.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(id)) throw new ToolInputError('cursor が読めない');
  return id;
}
