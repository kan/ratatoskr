import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it } from 'vitest';
import { applyMigrations, MIGRATIONS, splitSql, type Migration } from './migrate';

describe('MIGRATIONS', () => {
  it('migrations/ を CLI と同じ文に分けて埋め込んでいる', () => {
    // TEST_MIGRATIONS は @cloudflare/vitest-plugin の readD1Migrations が読んだもの
    // （vitest.config.ts）。wrangler / cf が当てるのと同じ分け方なので、ここで食い違うと
    // CLI で当てた環境と Worker が当てた環境でスキーマがずれる。
    // readD1Migrations は文が 1 つだけのファイルを末尾の ; と改行ごと返すので、そこだけそろえる
    const trimEnd = (query: string) => query.replace(/;?\s*$/, '');
    expect(MIGRATIONS).toEqual(
      env.TEST_MIGRATIONS.map(({ name, queries }) => ({ name, queries: queries.map(trimEnd) })),
    );
  });
});

describe('splitSql', () => {
  it('コメントと引用の中の ; では切らない', () => {
    const sql = [
      '-- 例: UPDATE feeds SET read_seq = 1;',
      'INSERT INTO t VALUES (\'a;b\', "c;d", [e;f], `g;h`);',
      '/* ; */ SELECT 1;',
      '-- 末尾のコメントだけ;',
    ].join('\n');

    expect(splitSql(sql)).toEqual([
      '-- 例: UPDATE feeds SET read_seq = 1;\nINSERT INTO t VALUES (\'a;b\', "c;d", [e;f], `g;h`)',
      '/* ; */ SELECT 1',
    ]);
  });

  it("引用の中の重ねた閉じ文字（''）を文字列の終わりと取り違えない", () => {
    expect(splitSql("SELECT 'it''s; ok'; SELECT 2")).toEqual(["SELECT 'it''s; ok'", 'SELECT 2']);
  });
});

describe('applyMigrations', () => {
  const extra: Migration = {
    name: '9999_migrate_test.sql',
    queries: ['CREATE TABLE migrate_test (id INTEGER)', 'INSERT INTO migrate_test VALUES (1)'],
  };

  afterEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DROP TABLE IF EXISTS migrate_test'),
      env.DB.prepare('DELETE FROM d1_migrations WHERE name = ?').bind(extra.name),
    ]);
  });

  async function rowsOf(): Promise<number> {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM migrate_test').first<{
      n: number;
    }>();
    return row?.n ?? 0;
  }

  it('当たっていないものだけを当て、記録を残す', async () => {
    await applyMigrations(env.DB, [...MIGRATIONS, extra]);

    expect(await rowsOf()).toBe(1);
    const recorded = await env.DB.prepare('SELECT name FROM d1_migrations WHERE name = ?')
      .bind(extra.name)
      .first();
    expect(recorded).not.toBeNull();
  });

  it('当て直さない', async () => {
    await applyMigrations(env.DB, [extra]);
    // 2 回目で CREATE が走ると「既にある」で落ち、INSERT が走ると行が 2 つになる
    await applyMigrations(env.DB, [extra]);

    expect(await rowsOf()).toBe(1);
  });

  it('同時に当てても 1 回しか当たらず、どちらも失敗しない', async () => {
    // cron と要求が別の isolate で同時に起動したとき。どちらも「未適用」と読んでから当てに行く
    await Promise.all([applyMigrations(env.DB, [extra]), applyMigrations(env.DB, [extra])]);

    expect(await rowsOf()).toBe(1);
  });

  it('記録の無い失敗は投げる', async () => {
    const broken: Migration = { name: '9999_migrate_test.sql', queries: ['NOT SQL'] };

    await expect(applyMigrations(env.DB, [broken])).rejects.toThrow();
    // batch ごと巻き戻るので、記録も残らない
    const recorded = await env.DB.prepare('SELECT name FROM d1_migrations WHERE name = ?')
      .bind(broken.name)
      .first();
    expect(recorded).toBeNull();
  });
});
