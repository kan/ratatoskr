import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { AiUsageResponse } from '../../shared/types';
import { selectAiUsage } from '../db/ai-usage';
import { apiJson } from '../test/request';
import { AiMeter, meterEnv, withPurpose } from './ai-usage';

/** テキスト生成・文字起こし・失敗を返す差し替えの AI */
function fakeAi(): Ai {
  return {
    run: async (model: string) => {
      if (model === 'broken') throw new Error('無料枠切れ');
      if (model === 'whisper') return { text: 'x', transcription_info: { duration: 12.5 } };
      return { response: 'ok', usage: { prompt_tokens: 100, completion_tokens: 20 } };
    },
    secret: 'kept',
  } as unknown as Ai;
}

const DAY = 86_400;

/** Workers AI の使用量（issue #51） */
describe('AiMeter', () => {
  it('用途ごとに、回数・トークン数・音声の秒数を足し込む（モデルは読み出しで足す）', async () => {
    const day = 1000 * DAY;
    const meter = new AiMeter(() => day + 10);
    const ai = meter.wrap(fakeAi(), 'other');

    await ai.run('llama' as never, {} as never);
    await withPurpose(ai, 'translate').run('llama' as never, {} as never);
    await withPurpose(ai, 'translate').run('llama' as never, {} as never);
    await withPurpose(ai, 'podcast').run('whisper' as never, {} as never);
    await withPurpose(ai, 'podcast').run('llama' as never, {} as never);
    await expect(withPurpose(ai, 'digest').run('broken' as never, {} as never)).rejects.toThrow();
    await meter.flush(env.DB);
    // 2 度目の書き込みは足される（上書きしない）
    await withPurpose(ai, 'translate').run('llama' as never, {} as never);
    await meter.flush(env.DB);

    const rows = await selectAiUsage(env.DB, day);
    const byPurpose = Object.fromEntries(rows.map((row) => [row.purpose, row]));
    expect(byPurpose.other).toMatchObject({ calls: 1, inputTokens: 100, outputTokens: 20 });
    expect(byPurpose.translate).toMatchObject({
      day,
      calls: 3,
      failures: 0,
      inputTokens: 300,
      outputTokens: 60,
    });
    expect(byPurpose.podcast).toMatchObject({ calls: 2, inputTokens: 100, audioSeconds: 12.5 });
    expect(byPurpose.digest).toMatchObject({ calls: 1, failures: 1, inputTokens: 0 });
  });

  it('run 以外は元の AI のものを返す', () => {
    const ai = new AiMeter().wrap(fakeAi(), 'other');
    expect((ai as unknown as { secret: string }).secret).toBe('kept');
  });

  it('数えていない AI は用途を付け替えずにそのまま返す', () => {
    const ai = fakeAi();
    expect(withPurpose(ai, 'translate')).toBe(ai);
    expect(withPurpose(undefined, 'translate')).toBeUndefined();
  });

  it('何も呼ばなければ書き込まない', async () => {
    const meter = new AiMeter(() => 2000 * DAY);
    await meter.flush(env.DB);
    expect(await selectAiUsage(env.DB, 2000 * DAY)).toEqual([]);
  });

  it('env の AI は読まれるまで包まない', () => {
    let touched = 0;
    const source = {
      DB: env.DB,
      get AI(): Ai {
        touched += 1;
        return fakeAi();
      },
    } as unknown as Env;
    const metered = meterEnv(source, new AiMeter());
    expect(metered.DB).toBe(env.DB);
    expect(touched).toBe(0);
    void metered.AI;
    void metered.AI;
    expect(touched).toBe(1);
  });
});

describe('GET /api/ai-usage', () => {
  it('直近 7 日の使用量を新しい日から返す', async () => {
    const today = Math.floor(Date.now() / 1000 / DAY) * DAY;
    for (const [offset, purpose] of [
      [0, 'digest'],
      [6, 'translate'],
      // 7 日より前は返さない
      [7, 'podcast'],
    ] as const) {
      const meter = new AiMeter(() => today - offset * DAY);
      await meter.wrap(fakeAi(), purpose).run('llama' as never, {} as never);
      await meter.flush(env.DB);
    }

    const body = await apiJson<AiUsageResponse>('/api/ai-usage');
    expect(body.usage.map((row) => [row.day, row.purpose])).toEqual([
      [today, 'digest'],
      [today - 6 * DAY, 'translate'],
    ]);
  });
});
