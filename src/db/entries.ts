import type { AudioSource, Entry, EntryAudio } from '../../shared/types';
import { isTranscriptState } from '../../shared/types';
import { parseChapters, parseSummary } from './audio';
import { parseDigest } from './digest';
import { UNREAD_JOIN, UNREAD_PREDICATE } from './unread';

/**
 * entries に対するクエリ。SQL は src/db/ の外に書かない（CLAUDE.md）。
 */

interface EntryRow {
  id: number;
  feed_id: number;
  url: string | null;
  title: string;
  author: string | null;
  body: string;
  published_at: number | null;
  stored_at: number;
  translated_title: string | null;
  translated_body: string | null;
  audio_url: string | null;
  audio_type: string | null;
  audio_duration: number | null;
  audio_chapters: string | null;
  transcript_state: string | null;
  transcript_summary: string | null;
  digest: string | null;
}

function toEntry(row: EntryRow): Entry {
  const entry: Entry = {
    id: row.id,
    feedId: row.feed_id,
    url: row.url,
    title: row.title,
    author: row.author,
    body: row.body,
    publishedAt: row.published_at,
    storedAt: row.stored_at,
  };
  // 訳文は訳したものにだけ付ける。訳していない記事の応答を太らせない
  if (row.translated_body !== null) {
    entry.translation = { title: row.translated_title ?? row.title, body: row.translated_body };
  }
  // 音声も音声付きの記事にだけ付ける（issue #46）
  if (row.audio_url !== null) entry.audio = toAudio(row, row.audio_url);
  // 要約カードも作り終えた記事にだけ付ける（issue #51）
  const digest = parseDigest(row.digest);
  if (digest !== null) entry.digest = digest;
  return entry;
}

function toAudio(row: EntryRow, url: string): EntryAudio {
  const audio: EntryAudio = {
    url,
    type: row.audio_type,
    duration: row.audio_duration,
    chapters: parseChapters(row.audio_chapters),
  };
  if (isTranscriptState(row.transcript_state)) audio.transcript = row.transcript_state;
  // 要約は終えたとき（completeTranscript）にしか書かれない
  const summary = parseSummary(row.transcript_summary);
  if (summary !== null) audio.summary = summary;
  return audio;
}

// 全文が取れていればそちらを body として返す。フィードが配信した本文（e.body）は
// 残したままにしてあるので、クライアントからはどちらが入っているか見えない（M7）。
// full_body の '' は「取りに行ったが採らなかった」印なので、本文としては使わない。
// **本文を読む文は全てこの式を使う**（画面・翻訳・要約カード・MCP で同じ本文を見るため）
export const BODY_EXPR = `COALESCE(NULLIF(e.full_body, ''), e.body)`;

const ENTRY_COLUMNS = `e.id, e.feed_id, e.url, e.title, e.author,
         ${BODY_EXPR} AS body,
         e.published_at, e.stored_at,
         NULLIF(e.translated_title, '') AS translated_title,
         NULLIF(e.translated_body, '') AS translated_body,
         e.audio_url, e.audio_type, e.audio_duration, e.audio_chapters,
         e.transcript_state, e.transcript_summary,
         NULLIF(e.digest, '') AS digest`;

/**
 * 保持期間を過ぎた記事を消す（docs/DESIGN.md §3「保持期間」）。
 *
 * 消すのは「既読で、ピンが付いておらず、取り込みから一定期間が過ぎたもの」だけ。
 *
 * - 既読の判定は未読判定の裏返しをそのまま使う（src/db/unread.ts）。手で未読に戻した
 *   記事（entry_states）は未読なので残る。ここで独自の条件を書くと、画面には未読として
 *   出ているのに実体が消えている状態になる
 * - ピンは記事より長く生きる（docs/DESIGN.md §3）。ピンの付いた記事は期間に関わらず残す。
 *   ピンそのものは title / url を持っているので、記事が消えても壊れない
 * - entry_states は ON DELETE CASCADE、pins.entry_id は ON DELETE SET NULL で追随する
 *
 * **消す記事の (feed_id, guid_hash) を entry_tombstones に残す。** 残さないと、フィードが
 * まだ配っている記事は次の取得で入り直し、新しい id で未読に戻る
 * （migrations/0005_entry_tombstones.sql）。印を残す文と消す文は同じ対象を選ぶ必要が
 * あるので、1 つの batch（= 1 トランザクション）に入れる。印の側は entries にも feeds にも
 * 書かないので、2 文目が選ぶ行は 1 文目と変わらない。
 *
 * **一度に消す件数を必ず区切る。** D1 には長時間トランザクションが無く、初回は数万行が
 * 対象になり得るため（呼び出し側が刻んで回す。src/retention.ts）。
 *
 * @param before stored_at がこの時刻より前のものを対象にする
 * @param now 印に残す削除時刻
 * @returns 実際に消した件数
 */
export async function deleteExpiredEntries(
  db: D1Database,
  before: number,
  limit: number,
  now: number,
): Promise<number> {
  const expired = `SELECT e.id
            FROM entries e
            JOIN feeds f ON f.id = e.feed_id
            ${UNREAD_JOIN}
           WHERE e.stored_at < ?
             AND NOT (${UNREAD_PREDICATE})
             AND NOT EXISTS (SELECT 1 FROM pins p WHERE p.entry_id = e.id)
           ORDER BY e.id
           LIMIT ?`;

  const [, deleted] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO entry_tombstones (feed_id, guid_hash, deleted_at)
         SELECT feed_id, guid_hash, ? FROM entries WHERE id IN (${expired})`,
      )
      .bind(now, before, limit),
    db.prepare(`DELETE FROM entries WHERE id IN (${expired})`).bind(before, limit),
  ]);
  return deleted.meta.changes ?? 0;
}

export interface EntryQuery {
  /** この id より大きい記事を返す。ページングは必ずこれで行う（オフセットは使わない） */
  sinceId: number;
  feedId: number | null;
  unreadOnly: boolean;
  limit: number;
}

/** id 昇順。採番順がそのまま読む順序なので、並べ替えの余地は無い */
export async function selectEntries(db: D1Database, query: EntryQuery): Promise<Entry[]> {
  const conditions = ['e.id > ?'];
  const params: (number | string)[] = [query.sinceId];

  if (query.feedId !== null) {
    conditions.push('e.feed_id = ?');
    params.push(query.feedId);
  }
  if (query.unreadOnly) {
    conditions.push(UNREAD_PREDICATE);
  }
  params.push(query.limit);

  const { results } = await db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
         FROM entries e
         JOIN feeds f ON f.id = e.feed_id
         ${UNREAD_JOIN}
        WHERE ${conditions.join(' AND ')}
        ORDER BY e.id
        LIMIT ?`,
    )
    .bind(...params)
    .all<EntryRow>();
  return results.map(toEntry);
}

/**
 * 指定したフィードの未読記事を、フィードごとに件数を区切って返す。
 * bootstrap が上位レートのフィードの本文を同梱するために使う。
 */
export async function selectUnreadEntriesByFeed(
  db: D1Database,
  feedIds: number[],
  perFeed: number,
): Promise<Entry[]> {
  if (feedIds.length === 0 || perFeed <= 0) return [];

  // フィードごとに LIMIT を効かせたいので 1 フィード 1 文にし、batch で 1 往復にまとめる
  const statement = db.prepare(
    `SELECT ${ENTRY_COLUMNS}
       FROM entries e
       JOIN feeds f ON f.id = e.feed_id
       ${UNREAD_JOIN}
      WHERE e.feed_id = ? AND ${UNREAD_PREDICATE}
      ORDER BY e.id
      LIMIT ?`,
  );
  const results = await db.batch<EntryRow>(feedIds.map((id) => statement.bind(id, perFeed)));
  return results.flatMap((result) => result.results.map(toEntry));
}

/** この時点でサーバが持つ最大 id。クライアントの差分取得のカーソルになる */
export async function selectMaxEntryId(db: D1Database): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM entries')
    .first<{ max_id: number }>();
  return row?.max_id ?? 0;
}

export interface NewEntry {
  feedId: number;
  /** guid / link / (title + published) の優先順で選んだ値の SHA-256 */
  guidHash: string;
  url: string | null;
  title: string;
  author: string | null;
  /** サニタイズ済み HTML のみ */
  body: string;
  publishedAt: number | null;
  /** Podcast のエピソードの音声（issue #46）。url は http / https の絶対 URL */
  audio?: AudioSource;
}

// D1 の 1 バッチが際限なく膨らまないように区切る。フィード 1 本あたりの
// 記事数はたかが知れているので、この程度で十分
const BATCH_SIZE = 50;

/**
 * 記事を追加する。既に取り込み済みのものは (feed_id, guid_hash) の UNIQUE 制約に
 * 当たって黙って捨てられる。
 *
 * **guid が違っても、同じフィードに URL とタイトルが同じ記事があれば入れない。**
 * guid だけを付け替えて同じ記事を配り直すフィードがあるため。URL だけで
 * 照合しない理由は docs/DESIGN.md §3。同じ batch の中で先に入った行も見えるので、
 * 1 回の取得に同じ記事が 2 つ並んでいても 1 件になる。
 *
 * **保持期間で消した記事も入れない**（entry_tombstones）。フィードが配り続けている限り、
 * 読んで消えた記事が未読として戻ってくるため。
 *
 * **配列の順序がそのまま id の採番順になる。** id は読む順序と未読判定の両方を
 * 担うので、呼び出し側は古い記事から順に並べて渡すこと（CLAUDE.md の不変条件 1）。
 *
 * @returns 実際に挿入された件数
 */
export async function insertEntries(
  db: D1Database,
  entries: NewEntry[],
  storedAt: number,
): Promise<number> {
  if (entries.length === 0) return 0;

  const statement = db.prepare(
    `INSERT OR IGNORE INTO entries
       (feed_id, guid_hash, url, title, author, body, published_at, stored_at,
        audio_url, audio_type, audio_duration, audio_chapters)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
      WHERE NOT EXISTS (
              SELECT 1 FROM entries WHERE feed_id = ?1 AND url = ?3 AND title = ?4
            )
        AND NOT EXISTS (
              SELECT 1 FROM entry_tombstones WHERE feed_id = ?1 AND guid_hash = ?2
            )`,
  );

  let inserted = 0;
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    // D1 には長時間トランザクションが無いので batch() にまとめる（CLAUDE.md）
    const results = await db.batch(
      entries
        .slice(i, i + BATCH_SIZE)
        .map((e) =>
          statement.bind(
            e.feedId,
            e.guidHash,
            e.url,
            e.title,
            e.author,
            e.body,
            e.publishedAt,
            storedAt,
            ...audioColumns(e),
          ),
        ),
    );
    for (const result of results) inserted += result.meta.changes ?? 0;
  }
  return inserted;
}

/** 記事ページから取ってくる対象。全文がまだ入っていない記事 */
export interface FullTextTarget {
  id: number;
  url: string;
  /** フィードが配信した本文。取れた全文がこれより短ければ抽出を疑う */
  bodyLength: number;
}

/**
 * 全文をまだ取りに行っていない未読記事を、**新しい順（id 降順）**に返す。
 *
 * 未読に絞るのは、読まないと決めた記事のために相手のサーバへ取りに行かないため。
 *
 * **読む順（id 昇順）とは逆にしてある。** 上限で打ち切られるほど積み残しがあるときは、
 * 古い記事より新しい記事の全文の方が読む価値が高い（docs/DESIGN.md §5「要約フィードの
 * 全文取得」）。
 *
 * full_body が '' の記事は「取りに行ったが採らなかった」ので二度と拾わない
 * （migrations/0003_full_text.sql）。
 */
export async function selectMissingFullText(
  db: D1Database,
  feedId: number,
  limit: number,
): Promise<FullTextTarget[]> {
  if (limit <= 0) return [];

  const { results } = await db
    .prepare(
      `SELECT e.id, e.url, LENGTH(e.body) AS body_length
         FROM entries e
         JOIN feeds f ON f.id = e.feed_id
         ${UNREAD_JOIN}
        WHERE e.feed_id = ? AND e.full_body IS NULL AND e.url IS NOT NULL
          AND ${UNREAD_PREDICATE}
        ORDER BY e.id DESC
        LIMIT ?`,
    )
    .bind(feedId, limit)
    .all<{ id: number; url: string; body_length: number }>();

  return results.map((row) => ({ id: row.id, url: row.url, bodyLength: row.body_length }));
}

/**
 * 取れた全文を書き込む。body は触らない（元の要約を残す。migrations/0003 参照）。
 * fullBody に '' を渡すと「取りに行ったが採らなかった」印になり、次から拾われない。
 *
 * 全文を入れた記事には body_updated_at を刻み、差分同期で届け直させる
 * （migrations/0007）。'' の印では読み出しが変わらないので刻まない。
 */
export async function updateFullBodies(
  db: D1Database,
  bodies: { id: number; fullBody: string }[],
): Promise<void> {
  if (bodies.length === 0) return;

  const statement = db.prepare(
    `UPDATE entries
        SET full_body = ?1,
            body_updated_at = CASE WHEN ?1 = '' THEN body_updated_at ELSE ?2 END,
            -- 訳文は要約から作ったものなので、全文が入ったら訳し直す（issue #42）
            translated_title = CASE WHEN ?1 = '' THEN translated_title ELSE NULL END,
            translated_body = CASE WHEN ?1 = '' THEN translated_body ELSE NULL END,
            -- 要約カードも要約から作ったものなので作り直す（issue #51）
            digest = CASE WHEN ?1 = '' THEN digest ELSE NULL END
      WHERE id = ?3`,
  );
  for (let i = 0; i < bodies.length; i += BATCH_SIZE) {
    // **書き込む直前の時刻を刻む。** クロールの開始時刻を使うと、クロール中に走った
    // 差分同期の serverTime より古い時刻が付き、次の同期の since から漏れる
    const now = Math.floor(Date.now() / 1000);
    await db.batch(
      bodies.slice(i, i + BATCH_SIZE).map((body) => statement.bind(body.fullBody, now, body.id)),
    );
  }
}

/**
 * 差分同期（GET /api/sync）で届け直す、本文が変わった未読の記事。
 *
 * - `since` 以降に本文が変わったもの（body_updated_at。migrations/0007）
 * - 端末が持っている範囲（id <= maxId）だけ。それより新しい記事は新着として
 *   最新の本文で届く
 * - 未読だけ。既読の記事は読み返しのためにしか使わず、本文が要約のままでも
 *   読み進める妨げにならない。既読まで返すと、保持期間で端末から消した記事が戻ってくる
 *
 * 並べ替えを `+e.id` にしているのは、主キーの順に読ませないため。`e.id` のままだと
 * SQLite は `id <= maxId`（ほぼ全件）を主キーで走査し、body_updated_at の索引を使わない
 * （本番で 1 回 4 千行近くを読み、100ms を超えた）。`since` 以降の記事は少ないので、
 * 索引で引いてから並べ替える方が軽い
 */
export async function selectUpdatedEntries(
  db: D1Database,
  query: { since: number; maxId: number },
): Promise<Entry[]> {
  const { results } = await db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
         FROM entries e
         JOIN feeds f ON f.id = e.feed_id
         ${UNREAD_JOIN}
        WHERE e.body_updated_at >= ? AND e.id <= ? AND ${UNREAD_PREDICATE}
        ORDER BY +e.id`,
    )
    .bind(query.since, query.maxId)
    .all<EntryRow>();
  return results.map(toEntry);
}

/** 手動更新（POST /api/feeds/:id/fetch）が、全文を埋めた記事を返すために使う */
export async function selectEntriesByIds(db: D1Database, ids: number[]): Promise<Entry[]> {
  if (ids.length === 0) return [];

  const placeholders = ids.map(() => '?').join(', ');
  const { results } = await db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
         FROM entries e
        WHERE e.id IN (${placeholders})
        ORDER BY e.id`,
    )
    .bind(...ids)
    .all<EntryRow>();
  return results.map(toEntry);
}

/**
 * 「取りに行ったが採らなかった」印を消して、もう一度試させる。
 *
 * 本文の位置を判定し直したとき（サイトの作り替え）に呼ぶ。前のセレクタで採れなかった
 * 記事は、新しいセレクタなら採れるかもしれない。取れている本文（'' でないもの）は残す。
 */
export async function clearRejectedFullText(db: D1Database, feedId: number): Promise<void> {
  await db
    .prepare(`UPDATE entries SET full_body = NULL WHERE feed_id = ? AND full_body = ''`)
    .bind(feedId)
    .run();
}

/**
 * そのフィードの全文を全て捨てる文。全文取得を切ったときに、設定の更新と同じ
 * batch に混ぜて使う（src/db/feeds.ts の updateFeedSettings）。
 *
 * 捨てないと、抽出が本文でないものを掴んでいた場合に元へ戻す手段が無くなる
 * （読み出しは COALESCE なので、設定を切っただけでは差し替わったままになる）。
 *
 * 全文が入っていた記事は本文が要約に戻るので、body_updated_at を刻んで他の端末にも
 * 差分同期で届け直す（migrations/0007）。バインドは (時刻, feed_id)。
 */
export const CLEAR_FULL_BODIES = `UPDATE entries
    SET body_updated_at = CASE WHEN full_body <> '' THEN ? ELSE body_updated_at END,
        translated_title = CASE WHEN full_body <> '' THEN NULL ELSE translated_title END,
        translated_body = CASE WHEN full_body <> '' THEN NULL ELSE translated_body END,
        digest = CASE WHEN full_body <> '' THEN NULL ELSE digest END,
        full_body = NULL
  WHERE feed_id = ?`;

/**
 * そのフィードの訳文を全て捨てる文（issue #42）。訳すのをやめたときに、設定の更新と
 * 同じ batch に混ぜて使う。訳文が付いていた記事は body_updated_at を刻んで、他の端末にも
 * 原文に戻ったことを届ける。バインドは (時刻, feed_id)
 */
export const CLEAR_TRANSLATIONS = `UPDATE entries
    SET body_updated_at = CASE WHEN translated_body <> '' THEN ? ELSE body_updated_at END,
        translated_title = NULL,
        translated_body = NULL
  WHERE feed_id = ?`;

export interface TranslationTarget {
  id: number;
  url: string | null;
  title: string;
  /** 読み出しと同じ本文（全文があれば全文） */
  body: string;
}

/**
 * まだ訳していない未読記事を、新しい順に返す（issue #42）。全文取得と同じく、
 * 上限で打ち切られるときは新しい記事を先に訳す。
 *
 * **全文を待っている記事は飛ばす。** 全文取得を入れたフィードで、全文がまだ入って
 * いない（full_body IS NULL）記事を訳すと、全文が入った時点で訳し直しになり、
 * 無料枠を 2 回使う
 */
export async function selectUntranslated(
  db: D1Database,
  feedId: number,
  limit: number,
): Promise<TranslationTarget[]> {
  if (limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT e.id, e.url, e.title, ${BODY_EXPR} AS body
         FROM entries e
         JOIN feeds f ON f.id = e.feed_id
         ${UNREAD_JOIN}
        WHERE e.feed_id = ? AND e.translated_body IS NULL
          AND (f.full_text = 0 OR e.full_body IS NOT NULL OR e.url IS NULL)
          AND ${UNREAD_PREDICATE}
        ORDER BY e.id DESC
        LIMIT ?`,
    )
    .bind(feedId, limit)
    .all<TranslationTarget>();
  return results;
}

/**
 * 訳文を書き込む。body に '' を渡すと「訳さないと決めた」印になる。
 * 訳文を入れた記事には body_updated_at を刻み、差分同期で届け直させる。
 *
 * **書く時点でフィードの translate を確かめ直す。** 訳している間（AI の応答待ち）に
 * 翻訳が切られると、CLEAR_TRANSLATIONS で消した後にここで訳文が書き戻り、
 * 切ったのに訳文が出続ける
 */
export async function updateTranslations(
  db: D1Database,
  rows: { id: number; title: string; body: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  const statement = db.prepare(
    `UPDATE entries
        SET translated_title = ?1, translated_body = ?2,
            body_updated_at = CASE WHEN ?2 = '' THEN body_updated_at ELSE ?3 END
      WHERE id = ?4
        AND feed_id IN (SELECT id FROM feeds WHERE translate = 1)`,
  );
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    await db.batch(
      rows.slice(i, i + BATCH_SIZE).map((row) => statement.bind(row.title, row.body, now, row.id)),
    );
  }
}

/**
 * そのフィードの要約カードを全て捨てる文（issue #51）。作るのをやめたときに、設定の
 * 更新と同じ batch に混ぜて使う。カードの付いていた記事は body_updated_at を刻んで、
 * 他の端末からもカードを消す。バインドは (時刻, feed_id)
 */
export const CLEAR_DIGESTS = `UPDATE entries
    SET body_updated_at = CASE WHEN digest <> '' THEN ? ELSE body_updated_at END,
        digest = NULL
  WHERE feed_id = ?`;

export interface DigestTarget {
  id: number;
  title: string;
  /** 読み出しと同じ本文（全文があれば全文）。訳文ではなく原文 */
  body: string;
}

/**
 * まだ要約カードの無い未読記事を、新しい順に返す（issue #51）。翻訳と同じく、上限で
 * 打ち切られるときは新しい記事を先に作り、全文を待っている記事は飛ばす（全文が入った
 * 時点で作り直しになり、無料枠を 2 回使う）
 */
export async function selectUndigested(
  db: D1Database,
  feedId: number,
  limit: number,
): Promise<DigestTarget[]> {
  if (limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT e.id, e.title, ${BODY_EXPR} AS body
         FROM entries e
         JOIN feeds f ON f.id = e.feed_id
         ${UNREAD_JOIN}
        WHERE e.feed_id = ? AND e.digest IS NULL
          AND (f.full_text = 0 OR e.full_body IS NOT NULL OR e.url IS NULL)
          AND ${UNREAD_PREDICATE}
        ORDER BY e.id DESC
        LIMIT ?`,
    )
    .bind(feedId, limit)
    .all<DigestTarget>();
  return results;
}

/**
 * 要約カードを書き込む。digest に '' を渡すと「作らないと決めた」印になる。
 * カードを入れた記事には body_updated_at を刻み、差分同期で届け直させる。
 *
 * **書く時点でフィードの digest を確かめ直す。** 作っている間（AI の応答待ち）に
 * 切られると、CLEAR_DIGESTS で消した後にここでカードが書き戻り、切ったのにカードが
 * 出続ける（翻訳の updateTranslations と同じ）
 *
 * 作っている間に全文が入った（updateFullBodies が NULL に戻した）ときは、要約から作った
 * カードが書き戻って残る。**これは受け入れている。** 全文の入る記事は全文を待ってから
 * 選ぶ（selectUndigested）ので、起きるのは作っている最中に全文取得を入れたときだけで、
 * 防ぐには選んだ時点の本文と突き合わせる仕組みが要る（訳文も同じ扱い）
 */
export async function updateDigests(
  db: D1Database,
  rows: { id: number; digest: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  const statement = db.prepare(
    `UPDATE entries
        SET digest = ?1,
            body_updated_at = CASE WHEN ?1 = '' THEN body_updated_at ELSE ?2 END
      WHERE id = ?3
        AND feed_id IN (SELECT id FROM feeds WHERE digest = 1)`,
  );
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    await db.batch(
      rows.slice(i, i + BATCH_SIZE).map((row) => statement.bind(row.digest, now, row.id)),
    );
  }
}

/**
 * 取り込み済みの記事に音声を書き足す（issue #46）。音声の列ができる前に取り込んだ
 * Podcast の記事は、取り込みが INSERT OR IGNORE なので音声を持たないまま残る。
 * 音声の付いた記事が初めて届いたフィードで 1 度だけ呼ぶ（src/crawler/index.ts）
 */
export async function fillMissingAudio(db: D1Database, entries: NewEntry[]): Promise<void> {
  const rows = entries.filter((entry) => entry.audio !== undefined);
  const statement = db.prepare(
    `UPDATE entries SET audio_url = ?, audio_type = ?, audio_duration = ?, audio_chapters = ?
      WHERE feed_id = ? AND guid_hash = ? AND audio_url IS NULL`,
  );
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    await db.batch(
      rows
        .slice(i, i + BATCH_SIZE)
        .map((row) => statement.bind(...audioColumns(row), row.feedId, row.guidHash)),
    );
  }
}

/** 音声の 4 列（audio_url, audio_type, audio_duration, audio_chapters）に入れる値 */
function audioColumns(entry: NewEntry): (string | number | null)[] {
  const audio = entry.audio;
  if (audio === undefined) return [null, null, null, null];
  return [
    audio.url,
    audio.type,
    audio.duration,
    audio.chapters.length === 0 ? null : JSON.stringify(audio.chapters),
  ];
}

/**
 * 既に取り込み済みの guid_hash を返す。
 *
 * 取り込みは INSERT OR IGNORE なので、重複を避けるためだけならこれは要らない。
 * 要るのは**新しい記事にだけ外部への問い合わせをしたい**ため（埋め込みの解決。
 * src/crawler/embed.ts）。フィードは毎回全件を配るので、これが無いと更新のたびに
 * 既知の記事のぶんまで X へ問い合わせることになる。
 *
 * **保持期間で消した記事（entry_tombstones）も取り込み済みに数える。** どのみち
 * 入れない記事なので、数えないと消えた後は更新のたびに問い合わせ続ける。
 */
export async function selectKnownGuidHashes(
  db: D1Database,
  feedId: number,
  guidHashes: string[],
): Promise<Set<string>> {
  if (guidHashes.length === 0) return new Set();

  const known = new Set<string>();
  for (let i = 0; i < guidHashes.length; i += BATCH_SIZE) {
    const chunk = guidHashes.slice(i, i + BATCH_SIZE);
    // 同じ値を 2 つの表に当てるので番号付きで書く（並べ直すと束縛の数が倍になる）
    const placeholders = chunk.map((_, index) => `?${index + 2}`).join(', ');
    const { results } = await db
      .prepare(
        `SELECT guid_hash FROM entries
          WHERE feed_id = ?1 AND guid_hash IN (${placeholders})
         UNION ALL
         SELECT guid_hash FROM entry_tombstones
          WHERE feed_id = ?1 AND guid_hash IN (${placeholders})`,
      )
      .bind(feedId, ...chunk)
      .all<{ guid_hash: string }>();
    for (const row of results) known.add(row.guid_hash);
  }
  return known;
}
