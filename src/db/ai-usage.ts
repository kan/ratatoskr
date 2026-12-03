import type { AiUsage } from '../../shared/types';
import { isAiPurpose } from '../../shared/types';

/**
 * Workers AI の使用量（issue #51。migrations/0014_ai_usage.sql）。SQL は src/db/ の外に
 * 書かない（CLAUDE.md）。
 */

/** 書くときの 1 行。表にはモデルごとに持つ（読み出しでは用途ごとに足す） */
export type AiUsageDelta = AiUsage & { model: string };

/**
 * 1 回の実行ぶんを足し込む。**上書きせずに足す。** cron と手動更新が同じ日・同じ用途に
 * 重なって書いても、どちらの分も残る
 */
export async function addAiUsage(db: D1Database, deltas: AiUsageDelta[]): Promise<void> {
  if (deltas.length === 0) return;
  const statement = db.prepare(
    `INSERT INTO ai_usage (day, purpose, model, calls, failures, input_tokens, output_tokens, audio_seconds)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, purpose, model) DO UPDATE SET
       calls = calls + excluded.calls,
       failures = failures + excluded.failures,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       audio_seconds = audio_seconds + excluded.audio_seconds`,
  );
  await db.batch(
    deltas.map((delta) =>
      statement.bind(
        delta.day,
        delta.purpose,
        delta.model,
        delta.calls,
        delta.failures,
        delta.inputTokens,
        delta.outputTokens,
        delta.audioSeconds,
      ),
    ),
  );
}

interface AiUsageRow {
  day: number;
  purpose: string;
  calls: number;
  failures: number;
  input_tokens: number;
  output_tokens: number;
  audio_seconds: number;
}

/**
 * since 以降の日の使用量を、日と用途ごとに足して返す（モデルは足し合わせる）。
 * 新しい日から、同じ日の中は用途の順
 */
export async function selectAiUsage(db: D1Database, since: number): Promise<AiUsage[]> {
  const { results } = await db
    .prepare(
      `SELECT day, purpose, SUM(calls) AS calls, SUM(failures) AS failures,
              SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
              SUM(audio_seconds) AS audio_seconds
         FROM ai_usage
        WHERE day >= ?
        GROUP BY day, purpose
        ORDER BY day DESC, purpose`,
    )
    .bind(since)
    .all<AiUsageRow>();
  // 用途は書く側が型で縛っているが、列は TEXT なので読み出しでも確かめる
  return results.flatMap((row) =>
    isAiPurpose(row.purpose)
      ? [
          {
            day: row.day,
            purpose: row.purpose,
            calls: row.calls,
            failures: row.failures,
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            audioSeconds: row.audio_seconds,
          },
        ]
      : [],
  );
}

/** 古い日の使用量を捨てる（保持期間の掃除から。src/retention.ts） */
export async function deleteOldAiUsage(db: D1Database, before: number): Promise<void> {
  await db.prepare('DELETE FROM ai_usage WHERE day < ?').bind(before).run();
}
