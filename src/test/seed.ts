import type { TranscriptSummary } from '../../shared/types';

/**
 * テスト用の足場。ここだけは src/db/ の外で SQL を書く。
 *
 * クエリ層（src/db/）の INSERT は本番の経路が必要とするものだけを置く。
 * テストが必要とする細かい初期状態（etag や連続失敗回数）はここで作る。
 */

export interface FeedSeed {
  url: string;
  title: string;
  siteUrl: string | null;
  rate: number;
  folder: string;
  readSeq: number;
  etag: string | null;
  lastModified: string | null;
  contentHash: string | null;
  nextFetchAt: number;
  fetchInterval: number;
  consecutiveFailures: number;
  disabled: number;
  fullText: number;
  fullTextSelector: string | null;
  recipe: string | null;
  recipeSource: string | null;
  translate: number;
  transcribe: number;
  digest: number;
}

export interface FeedRow {
  id: number;
  url: string;
  title: string;
  site_url: string | null;
  rate: number;
  folder: string;
  read_seq: number;
  etag: string | null;
  last_modified: string | null;
  content_hash: string | null;
  next_fetch_at: number;
  fetch_interval: number;
  consecutive_failures: number;
  last_error: string | null;
  last_error_kind: string | null;
  last_fetched_at: number | null;
  disabled: number;
  full_text: number;
  full_text_suggested: number;
  full_text_selector: string | null;
  full_text_source: string | null;
  full_text_blocked: number;
  recipe: string | null;
  recipe_source: string | null;
  translate: number;
  translate_suggested: number;
  transcribe: number;
  transcribe_suggested: number;
  digest: number;
  digest_suggested: number;
  view: string;
  skimmed: number;
}

export interface EntryRow {
  id: number;
  feed_id: number;
  guid_hash: string;
  url: string | null;
  title: string;
  author: string | null;
  body: string;
  published_at: number | null;
  stored_at: number;
  full_body: string | null;
  body_updated_at: number | null;
  translated_title: string | null;
  translated_body: string | null;
  audio_url: string | null;
  audio_type: string | null;
  audio_duration: number | null;
  audio_chapters: string | null;
  digest: string | null;
}

/**
 * テスト間で D1 は共有される（テストごとの巻き戻しは無い）ので、
 * 順序や件数を見るテストは beforeEach でこれを呼んで白紙から始める。
 * entries は feeds の CASCADE で消える。
 */
export async function resetDb(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM feeds'),
    db.prepare('DELETE FROM pins'),
    db.prepare('DELETE FROM robots_txt'),
  ]);
}

export async function seedFeed(
  db: D1Database,
  url: string,
  overrides: Partial<FeedSeed> = {},
): Promise<number> {
  const seed: FeedSeed = {
    url,
    title: '',
    siteUrl: null,
    rate: 3,
    folder: '',
    readSeq: 0,
    etag: null,
    lastModified: null,
    contentHash: null,
    nextFetchAt: 0,
    fetchInterval: 900,
    consecutiveFailures: 0,
    disabled: 0,
    fullText: 0,
    fullTextSelector: null,
    recipe: null,
    recipeSource: null,
    translate: 0,
    transcribe: 0,
    digest: 0,
    ...overrides,
  };

  const row = await db
    .prepare(
      `INSERT INTO feeds
         (url, title, site_url, rate, folder, read_seq, etag, last_modified, content_hash,
          next_fetch_at, fetch_interval, consecutive_failures, disabled, created_at,
          full_text, full_text_selector, recipe, recipe_source, translate, transcribe, digest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
    .bind(
      seed.url,
      seed.title,
      seed.siteUrl,
      seed.rate,
      seed.folder,
      seed.readSeq,
      seed.etag,
      seed.lastModified,
      seed.contentHash,
      seed.nextFetchAt,
      seed.fetchInterval,
      seed.consecutiveFailures,
      seed.disabled,
      0,
      seed.fullText,
      seed.fullTextSelector,
      seed.recipe,
      seed.recipeSource,
      seed.translate,
      seed.transcribe,
      seed.digest,
    )
    .first<{ id: number }>();

  if (row === null) throw new Error('feed の投入に失敗');
  return row.id;
}

export interface EntrySeed {
  guidHash: string;
  url: string | null;
  title: string;
  author: string | null;
  body: string;
  publishedAt: number | null;
  storedAt: number;
  audioUrl: string | null;
  audioType: string | null;
  audioDuration: number | null;
  /** JSON のまま入れる */
  audioChapters: string | null;
}

// guid_hash は (feed_id, guid_hash) で UNIQUE。テストごとに衝突しない値を配る
let seedCounter = 0;

export async function seedEntry(
  db: D1Database,
  feedId: number,
  overrides: Partial<EntrySeed> = {},
): Promise<number> {
  seedCounter += 1;
  const seed: EntrySeed = {
    guidHash: `seed-${seedCounter}`,
    url: `https://example.com/entries/${seedCounter}`,
    title: `記事 ${seedCounter}`,
    author: null,
    body: '<p>本文</p>',
    publishedAt: null,
    storedAt: 0,
    audioUrl: null,
    audioType: null,
    audioDuration: null,
    audioChapters: null,
    ...overrides,
  };

  const row = await db
    .prepare(
      `INSERT INTO entries (feed_id, guid_hash, url, title, author, body, published_at, stored_at,
                            audio_url, audio_type, audio_duration, audio_chapters)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
    .bind(
      feedId,
      seed.guidHash,
      seed.url,
      seed.title,
      seed.author,
      seed.body,
      seed.publishedAt,
      seed.storedAt,
      seed.audioUrl,
      seed.audioType,
      seed.audioDuration,
      seed.audioChapters,
    )
    .first<{ id: number }>();

  if (row === null) throw new Error('entry の投入に失敗');
  return row.id;
}

/**
 * 記事をまとめて投入する。ページングの境界を試すために件数が要るときだけ使う
 * （1 件ずつ INSERT すると遅いので、再帰 CTE で 1 文にまとめる）。
 */
export async function seedManyEntries(
  db: D1Database,
  feedId: number,
  count: number,
): Promise<void> {
  seedCounter += 1;
  await db
    .prepare(
      `INSERT INTO entries (feed_id, guid_hash, url, title, author, body, published_at, stored_at)
       WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       SELECT ?, ? || n, NULL, 'bulk ' || n, NULL, '', NULL, 0 FROM seq`,
    )
    .bind(count, feedId, `bulk-${seedCounter}-`)
    .run();
}

export async function seedPin(
  db: D1Database,
  url: string,
  title = 'ピン',
  entryId: number | null = null,
): Promise<number> {
  const row = await db
    .prepare(`INSERT INTO pins (entry_id, title, url, pinned_at) VALUES (?, ?, ?, ?) RETURNING id`)
    .bind(entryId, title, url, 0)
    .first<{ id: number }>();
  if (row === null) throw new Error('pin の投入に失敗');
  return row.id;
}

/** 文字起こし（issue #46）の状態と要約を、記事に直接書く */
export async function seedTranscript(
  db: D1Database,
  entryId: number,
  state: 'running' | 'done' | 'failed',
  summary: TranscriptSummary | null = null,
): Promise<void> {
  await db
    .prepare('UPDATE entries SET transcript_state = ?, transcript_summary = ? WHERE id = ?')
    .bind(state, summary === null ? null : JSON.stringify(summary), entryId)
    .run();
}

/** 手動で未読に戻した記事（ウォーターマークからの例外）を作る */
export async function seedEntryState(
  db: D1Database,
  entryId: number,
  unread: boolean,
): Promise<void> {
  await db
    .prepare('INSERT OR REPLACE INTO entry_states (entry_id, unread, updated_at) VALUES (?, ?, 0)')
    .bind(entryId, unread ? 1 : 0)
    .run();
}

export async function setReadSeq(db: D1Database, feedId: number, readSeq: number): Promise<void> {
  await db.prepare('UPDATE feeds SET read_seq = ? WHERE id = ?').bind(readSeq, feedId).run();
}

export async function getFeedRow(db: D1Database, id: number): Promise<FeedRow> {
  const row = await db.prepare('SELECT * FROM feeds WHERE id = ?').bind(id).first<FeedRow>();
  if (row === null) throw new Error(`feed ${id} が無い`);
  return row;
}

/** id 昇順。採番順＝読む順序なので、順序の検証もこれで行う */
export async function getEntryRows(db: D1Database, feedId: number): Promise<EntryRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM entries WHERE feed_id = ? ORDER BY id')
    .bind(feedId)
    .all<EntryRow>();
  return results;
}
