import { handleApi } from './api/router';
import { crawl } from './crawler';
import { RETENTION_CRON } from './cron';
import { ensureMigrated } from './db/migrate';
import { ingestMail } from './mail/ingest';
import { handleMcp, MCP_PATH } from './mcp/server';
import { transcribePending } from './crawler/transcribe';
import { AiMeter, meterEnv } from './lib/ai-usage';
import { errorMessage } from './lib/errors';
import { purgeExpiredEntries } from './retention';

/**
 * Workers AI の使用量（issue #51）を D1 へ足し込む。**足し込みの失敗で本来の仕事を
 * 失敗にしない。** 記録はおまけで、取り込んだ記事や応答の方が大事なので、記録して先へ進む
 */
async function flushUsage(meter: AiMeter, env: Env): Promise<void> {
  try {
    await meter.flush(env.DB);
  } catch (err) {
    console.error('AI の使用量を書き込めなかった', errorMessage(err));
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    // /api/* は Worker が処理し、それ以外は Static Assets に委ねる。
    // cloudflare.config.ts の notFoundHandling: single-page-application により、
    // 未知のパスは index.html にフォールバックする
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      // 購読の追加と手動更新は、取り込みと同じく翻訳・要約カードで AI を使う
      const meter = new AiMeter();
      try {
        return await handleApi(request, meterEnv(env, meter));
      } finally {
        // 応答を待たせない
        ctx.waitUntil(flushUsage(meter, env));
      }
    }
    // 記事を読み取る MCP サーバ（issue #59）。Access ではなく Bearer トークンで守る
    if (pathname === MCP_PATH) return handleMcp(request, env);
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, _ctx): Promise<void> {
    await ensureMigrated(env.DB);
    // 例外は握りつぶさず投げ直す。cron の失敗として観測できるようにするため
    if (event.cron === RETENTION_CRON) {
      const summary = await purgeExpiredEntries(env);
      console.log('purge', JSON.stringify(summary));
      return;
    }

    const meter = new AiMeter();
    const metered = meterEnv(env, meter);
    try {
      const { filledEntryIds, ...counts } = await crawl(metered);
      // filledEntryIds は記事の id をそのまま持つので、件数だけを残す。
      // cron のログは毎回出るものなので、追える形で短くしておく
      console.log('crawl', JSON.stringify({ ...counts, filled: filledEntryIds.length }));

      // Podcast の文字起こし（issue #46）。フィードの取得とは別の仕事として毎回進める
      // （src/crawler/transcribe.ts）
      const transcribed = await transcribePending(metered);
      if (transcribed.length > 0) console.log('transcribe', JSON.stringify({ done: transcribed }));
    } finally {
      await flushUsage(meter, env);
    }
  },

  // メールマガジンの取り込み（issue #41）。Cloudflare Email Routing でこの Worker に
  // 回したメールが届く
  async email(message, env, ctx): Promise<void> {
    await ensureMigrated(env.DB);
    const meter = new AiMeter();
    try {
      const outcome = await ingestMail(
        meterEnv(env, meter),
        { to: message.to, raw: message.raw, rawSize: message.rawSize },
        Math.floor(Date.now() / 1000),
      );
      // 断ったメールは送り手に戻す。転送元（Gmail）に戻るので、設定の誤りに気付ける
      if (outcome.kind === 'rejected') message.setReject(outcome.reason);
      console.log('email', JSON.stringify(outcome));
    } finally {
      ctx.waitUntil(flushUsage(meter, env));
    }
  },
} satisfies ExportedHandler<Env>;
