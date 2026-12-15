import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach } from 'vitest';
import { applyMigrations, MIGRATIONS } from '../db/migrate';
import { resetDb } from './seed';

// テスト用の D1 は空で立ち上がるので、本番と同じく Worker に埋め込んだ migrations/ を
// Worker 自身の手順で当てる（src/db/migrate.ts）。スキーマの取り違えを防ぐため、
// テスト専用の CREATE TABLE は書かない
beforeAll(async () => {
  await applyMigrations(env.DB, MIGRATIONS);
});

// D1 はテスト間で共有され、テストごとの巻き戻しは無い。各ファイルで書き忘れると
// そのファイルだけ前のテストの残留データを引きずるので、ここで一律に白紙化する
beforeEach(async () => {
  await resetDb(env.DB);
});
