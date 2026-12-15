/// <reference types="vite/types/importMeta.d.ts" />

/**
 * D1 のマイグレーションを Worker 自身が当てる（issue #62）。
 *
 * **CLI の `d1 migrations apply` に頼らない理由は、Deploy to Cloudflare のボタン。** cf の repo では
 * ボタンが `cf build` と `cf deploy --prebuilt` しか実行せず、間にマイグレーションを挟めない。
 * しかも `cf d1 migrations apply` は D1 の ID しか受け付けず、ボタンが作った D1 の ID は
 * クローン先へ書き戻されない。Worker が自分で当てれば、ボタン・手元のデプロイ・開発サーバ・
 * テストが同じ経路を通り、どこにも ID が要らない。
 *
 * 記録先は wrangler / cf と同じ `d1_migrations`（同じ列）。wrangler で当てた本番の記録を
 * そのまま引き継ぎ、当て直さない。
 */

export interface Migration {
  name: string;
  queries: string[];
}

const TABLE = 'd1_migrations';

/** migrations/*.sql をビルドに埋め込む。順序はファイル名（連番）で決まる */
const sources = import.meta.glob<string>('../../migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const MIGRATIONS: Migration[] = Object.entries(sources)
  .map(([path, sql]) => ({ name: path.slice(path.lastIndexOf('/') + 1), queries: splitSql(sql) }))
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/**
 * SQL を文に分ける。`;` で切るが、文字列・識別子の引用・コメントの中の `;` では切らない
 * （0001 のコメントに `;` を含む例文がある）。
 *
 * 結果は @cloudflare/vitest-plugin の readD1Migrations と同じ形にそろえる（前に付いた
 * コメントは文に残し、前後の空白と末尾の `;` を落とす。コメントだけの断片は捨てる）。
 * 一致は migrate.test.ts で確かめている。**CREATE TRIGGER の BEGIN … END は扱えない**
 * （中の `;` で切ってしまう）。要るようになったら、ここと突き合わせのテストを直す
 */
export function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  /** 今の断片にコメントと空白以外があるか。無い断片は文ではないので捨てる */
  let hasCode = false;
  const cut = (end: number) => {
    if (hasCode) statements.push(sql.slice(start, end).trim());
    start = end + 1;
    hasCode = false;
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (c === ';') {
      cut(i);
      i++;
    } else {
      if (!/\s/.test(c)) hasCode = true;
      if (c === "'" || c === '"' || c === '`' || c === '[') {
        const close = c === '[' ? ']' : c;
        // 引用の中の閉じ文字は 2 つ重ねて書く（'it''s'）。重なりは閉じて開き直すのと同じなので、
        // 次の閉じ文字まで飛ばすだけでよい
        const end = sql.indexOf(close, i + 1);
        i = end === -1 ? sql.length : end + 1;
      } else {
        i++;
      }
    }
  }
  cut(sql.length);
  return statements;
}

/**
 * まだ当たっていないマイグレーションを当てる。1 本ごとに、文と記録の INSERT を 1 つの
 * `batch()` にまとめる（D1 の batch はトランザクションなので、途中で落ちても半端に残らない）。
 *
 * 別の isolate が同時に同じ 1 本を当てることがある（cron と要求が重なったとき）。後から来た
 * 方は CREATE が「既にある」で失敗して丸ごと巻き戻るので、記録を読み直し、当たっていれば
 * 先へ進む
 */
export async function applyMigrations(db: D1Database, migrations: Migration[]): Promise<void> {
  const applied = await appliedNames(db);
  if (migrations.every((m) => applied.has(m.name))) return;

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`,
    )
    .run();
  const record = db.prepare(`INSERT INTO ${TABLE} (name) VALUES (?)`);
  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    try {
      await db.batch([
        ...migration.queries.map((query) => db.prepare(query)),
        record.bind(migration.name),
      ]);
    } catch (err) {
      if (!(await appliedNames(db)).has(migration.name)) throw err;
    }
  }
}

/** 当たっているマイグレーションの名前。表がまだ無ければ空 */
async function appliedNames(db: D1Database): Promise<Set<string>> {
  try {
    const { results } = await db.prepare(`SELECT name FROM ${TABLE}`).all<{ name: string }>();
    return new Set(results.map((row) => row.name));
  } catch (err) {
    if (/no such table/i.test(String(err))) return new Set();
    throw err;
  }
}

let ready: Promise<void> | undefined;

/**
 * isolate ごとに 1 回だけ当てる。**要求のたびに D1 を引かない**（記事送りの体感に関わる API の
 * 往復を増やさない）。失敗したら覚えず、次の要求でやり直す
 */
export function ensureMigrated(db: D1Database): Promise<void> {
  ready ??= applyMigrations(db, MIGRATIONS).catch((err: unknown) => {
    ready = undefined;
    throw err;
  });
  return ready;
}
