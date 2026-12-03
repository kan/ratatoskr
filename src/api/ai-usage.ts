import type { AiUsageResponse } from '../../shared/types';
import { selectAiUsage } from '../db/ai-usage';
import { utcDay } from '../lib/ai-usage';
import { json } from '../lib/errors';

/** 返す日数。今日を含めて 7 日 */
const DAYS = 7;

/**
 * GET /api/ai-usage — Workers AI の 1 日の使用量（issue #51）
 *
 * **ヘルス（/api/health）には載せない。** あちらは Access の設定を壊したときの切り分けの
 * ために認証の対象外にしてあり、載せると使い方が外から見える。購読管理画面が出す
 */
export async function aiUsage(env: Env): Promise<Response> {
  const today = utcDay(Math.floor(Date.now() / 1000));
  const body: AiUsageResponse = {
    usage: await selectAiUsage(env.DB, today - (DAYS - 1) * 86_400),
  };
  return json(body);
}
