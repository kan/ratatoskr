import type { Entry } from '@shared/types';

/**
 * 記事の見出しと本文のうち、画面に出す方（issue #42）。訳した記事は訳文、原文を
 * 覗いている間（t キー）だけ原文。
 *
 * 1 件ずつ読む画面（App.vue）と一覧モード（SkimList.vue、issue #52）の両方がこれを通る。
 * 規則が 2 か所にあると、t の振る舞いを変えたときに片方だけ原文のまま残る
 */
export function shownText(
  entry: Pick<Entry, 'title' | 'body' | 'translation'>,
  original: boolean,
): { title: string; body: string; translated: boolean } {
  if (entry.translation === undefined || original) {
    return { title: entry.title, body: entry.body, translated: false };
  }
  return { ...entry.translation, translated: true };
}
