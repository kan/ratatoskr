import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from './index';
import { CRAWL_CRON, RETENTION_CRON } from './cron';
import config from '../cloudflare.config.ts?raw';
import packageJson from '../package.json?raw';
import { getEntryRows, seedEntry, seedFeed, setReadSeq } from './test/seed';

/**
 * cron の振り分け（M9）。5 分毎の取得と、1 日 1 回の保持期間の掃除を
 * event.cron で分けている。
 */

const NOW = Math.floor(Date.parse('2026-09-01T00:00:00Z') / 1000);
/** 保持期間（30 日）の外 */
const OLD = NOW - 40 * 86_400;

/** 既読で保持期間を過ぎた記事を 1 件だけ持つフィードを作る */
async function seedExpired(): Promise<number> {
  const feedId = await seedFeed(env.DB, 'https://example.com/feed.xml', {
    // 取得の cron に拾われないよう、次の取得は先の時刻にしておく
    nextFetchAt: NOW + 86_400,
  });
  const entryId = await seedEntry(env.DB, feedId, { storedAt: OLD });
  await setReadSeq(env.DB, feedId, entryId);
  return feedId;
}

async function runScheduled(cron: string): Promise<void> {
  const ctx = createExecutionContext();
  const controller = { cron, scheduledTime: Date.now(), noRetry: () => undefined };
  await worker.scheduled?.(controller, env, ctx);
  await waitOnExecutionContext(ctx);
}

describe('scheduled', () => {
  it('掃除の cron では保持期間を過ぎた記事を消す', async () => {
    const feedId = await seedExpired();

    await runScheduled(RETENTION_CRON);

    expect(await getEntryRows(env.DB, feedId)).toEqual([]);
  });

  it('取得の cron では記事を消さない', async () => {
    const feedId = await seedExpired();

    // 5 分毎に掃除まで走ると、記事が入るまでの時間にただ積み上がる
    await runScheduled(CRAWL_CRON);

    expect(await getEntryRows(env.DB, feedId)).toHaveLength(1);
  });
  it.each([
    ['取得', CRAWL_CRON],
    ['掃除', RETENTION_CRON],
  ])('%sの cron が cloudflare.config.ts に登録されている', (_, cron) => {
    // **文字列が食い違うとその仕事は一度も走らない。** しかも何も起きないだけなので、
    // 動かしていて気付ける類の壊れ方ではない。設定は Node の API を読むので workerd では
    // 評価できず、文字列として探す
    expect(config).toContain(`triggers.scheduled({ schedule: '${cron}' })`);
  });
});

describe('ローカルの D1', () => {
  it('npm run db:console が開発サーバと同じ D1 を開く', () => {
    // ローカルの D1 のファイルは ID から決まる。食い違うと db:console だけが空の別 DB を開く
    const id = /const LOCAL_DATABASE_ID = '([^']+)'/.exec(config)?.[1];
    expect(id).toBeDefined();
    const scripts = (JSON.parse(packageJson) as { scripts: Record<string, string> }).scripts;
    expect(scripts['db:console']).toContain(` ${id} `);
  });
});
