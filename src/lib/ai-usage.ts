import type { AiPurpose } from '../../shared/types';
import { addAiUsage, type AiUsageDelta } from '../db/ai-usage';
import { asObject } from './json';

/**
 * Workers AI の使用量を数える（issue #51）。
 *
 * **呼び出す側には手を入れず、`env.AI` を包んで数える。** AI を呼ぶ箇所は本文の位置決め・
 * 取得定義の推定・翻訳・要約カード・文字起こし・清書・Podcast の要約に散っていて、
 * 箇所ごとに記録を書き足すと、新しく足した呼び出しだけが数えられないまま残る。
 *
 * 用途は、包んだ AI を各処理へ渡す境目で付け替える（`withPurpose`）。付け替えなければ
 * other に数える。数えた分は手元で足し合わせておき、実行の終わりに 1 度だけ D1 へ
 * 足し込む（`flush`）。
 */

const DAY_SECONDS = 86_400;

/**
 * その時刻を含む日の UTC の 0 時（Unix 秒）。Workers AI の無料枠は UTC の 0 時で戻るので、
 * 使用量の日はこれで切る。書く側（AiMeter）と読む側（GET /api/ai-usage）で同じものを使う
 */
export function utcDay(seconds: number): number {
  return Math.floor(seconds / DAY_SECONDS) * DAY_SECONDS;
}

interface Metered {
  raw: Ai;
  meter: AiMeter;
}

/**
 * 包んだ AI（Proxy）から、元の AI と数え先を引く。**包んだ側を鍵に引くので、包んでいない
 * AI（リモートへの中継）の欄は読まない**（読むだけで接続しに行き、繋げなければ投げる）
 */
const links = new WeakMap<object, Metered>();

type RunFunction = (...args: unknown[]) => Promise<unknown>;

export class AiMeter {
  private readonly deltas = new Map<string, AiUsageDelta>();

  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  /**
   * 呼び出しを数える AI を返す。`run` 以外はそのまま元の AI に渡す。
   * **渡された AI には、呼ばれるまで触らない**（上の links と同じ理由）
   */
  wrap(raw: Ai, purpose: AiPurpose): Ai {
    const run: RunFunction = async (...args) => {
      const model = typeof args[0] === 'string' ? args[0] : 'unknown';
      try {
        const result = await (raw.run as RunFunction).apply(raw, args);
        this.record(purpose, model, result, false);
        return result;
      } catch (err) {
        this.record(purpose, model, null, true);
        throw err;
      }
    };
    const proxy = new Proxy(raw, {
      get(target, property) {
        if (property === 'run') return run;
        const value: unknown = Reflect.get(target, property, target);
        // 元の AI のメソッドは元の AI を this にして呼ばせる（Proxy を this にすると、
        // 内部の private な欄に届かない）
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    links.set(proxy, { raw, meter: this });
    return proxy;
  }

  /** 数えた分を D1 へ足し込み、手元の分を空にする。何も呼んでいなければ D1 に触らない */
  async flush(db: D1Database): Promise<void> {
    const deltas = [...this.deltas.values()];
    this.deltas.clear();
    await addAiUsage(db, deltas);
  }

  private record(purpose: AiPurpose, model: string, result: unknown, failed: boolean): void {
    const day = utcDay(this.now());
    const key = `${day}\n${purpose}\n${model}`;
    const delta = this.deltas.get(key) ?? {
      day,
      purpose,
      model,
      calls: 0,
      failures: 0,
      inputTokens: 0,
      outputTokens: 0,
      audioSeconds: 0,
    };
    delta.calls += 1;
    if (failed) delta.failures += 1;
    const object = asObject(result);
    const usage = asObject(object?.usage);
    delta.inputTokens += countOf(usage?.prompt_tokens);
    delta.outputTokens += countOf(usage?.completion_tokens);
    const info = asObject(object?.transcription_info);
    delta.audioSeconds += countOf(info?.duration);
    this.deltas.set(key, delta);
  }
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 用途を付け替える。数えている AI でなければ（テストで差し替えた AI など）そのまま返す。
 * 包んだ AI の元を包み直すので、二重には数えない
 */
export function withPurpose<T extends Ai | undefined>(ai: T, purpose: AiPurpose): T {
  if (ai === undefined) return ai;
  const link = links.get(ai);
  return link === undefined ? ai : (link.meter.wrap(link.raw, purpose) as T);
}

/**
 * `env.AI` を数える AI に差し替えた env を返す。
 *
 * **`env.AI` には読まれるまで触らない。** `wrangler dev` では触るだけでリモートへの
 * 接続が要る（src/crawler/transcribe.ts の transcribePending）。AI を使わない要求で
 * 接続しに行かないよう、差し替えは読まれたときに行う
 */
export function meterEnv(env: Env, meter: AiMeter): Env {
  let wrapped: Ai | undefined;
  // 他の欄は写して自前の欄にしておく（継承にすると、env を写す・列挙するコードで欄が消える）。
  // 欄の記述子を写すので、getter は評価しない
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(env),
      AI: { get: () => (wrapped ??= meter.wrap(env.AI, 'other')), enumerable: true },
    },
  ) as Env;
}
