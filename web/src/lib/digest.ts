import type { DigestKind } from '@shared/types';

/**
 * 要約カード（issue #51）と一覧モード（issue #52）で同じ印を出すための表記。
 * 2 か所で書き分けると、同じ記事が画面によって違う名前で出る
 */
export const KIND_LABELS: Record<DigestKind, string> = {
  howto: 'やってみた',
  update: 'アップデート',
  report: 'レポート',
  explain: '解説',
  other: 'その他',
};

/**
 * 読み終えるまでの目安。**分に直さない**（同じ字数でも日本語と英語で読む速さが違う）
 */
export function sizeLabel(size: { chars: number; codeBlocks: number; images: number }): string {
  const parts = [`${size.chars.toLocaleString('ja-JP')} 字`];
  if (size.codeBlocks > 0) parts.push(`コード ${size.codeBlocks}`);
  if (size.images > 0) parts.push(`画像 ${size.images}`);
  return parts.join(' / ');
}
