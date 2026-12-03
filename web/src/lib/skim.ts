import { CODE_TAG_NAMES, decodeEntities } from '@shared/html';
import { sizeLabel } from './digest';

/**
 * 一覧モード（issue #52）の行に出す、要約カードの無い記事の中身の目安。
 *
 * 要約カード（issue #51）があればそちらを出す。無いフィード・まだ作っていない記事でも
 * 一覧が使えるよう、本文の書き出しと、カードと同じ機械的な値（文字数・コード・画像の数）を
 * 手元で出す。**AI は使わない。**
 *
 * 本文は取り込み時にサーバでサニタイズ済み（不変条件 4）で、形が決まっている。
 * DOM に組み立てずに文字列のまま数えるのは、Worker の単体テストと同じ node の環境で
 * 試せるようにするため。数えるタグと実体参照の表は Worker と共にする（shared/html.ts）
 */

export interface Skim {
  /** 本文の書き出し。LEAD_CHARS で切り、溢れたら … を付ける */
  lead: string;
  /** 文字数・コード・画像の数の表記（要約カードと同じ形） */
  size: string;
}

/** 書き出しの長さ。行の下に 2 行ほどで収まる */
const LEAD_CHARS = 120;

const DROPPED = new RegExp(`<(${CODE_TAG_NAMES.join('|')})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, 'giu');

/**
 * 記事と本文の組で覚える。**モジュールに置く**のは、一覧を出し直すたび（c で戻して
 * また一覧にした、通常の表示のフィードを挟んだ）に全行を数え直さないため。
 * 全文や訳文で本文が差し替わったら、本文の比較で数え直す
 */
const cache = new WeakMap<object, { body: string; skim: Skim }>();

export function skimOf(entry: object, html: string): Skim {
  const known = cache.get(entry);
  if (known?.body === html) return known.skim;
  const skim = countSkim(html);
  cache.set(entry, { body: html, skim });
  return skim;
}

export function countSkim(html: string): Skim {
  const codeBlocks = html.match(/<pre\b/giu)?.length ?? 0;
  const images = html.match(/<img\b/giu)?.length ?? 0;
  const text = decodeEntities(html.replace(DROPPED, ' ').replace(/<[^>]*>/gu, ' '))
    .replace(/\s+/gu, ' ')
    .trim();
  // 空白は 1 つずつに畳んであるので、数えるために写しを作らずに引ける
  const chars = text.length - (text.match(/ /gu)?.length ?? 0);

  // 書き出しはサロゲートペアの途中で切らない。本文全体を 1 文字ずつに割らず、要る分だけ読む
  let lead = '';
  let count = 0;
  for (const glyph of text) {
    if (count === LEAD_CHARS) {
      lead += '…';
      break;
    }
    lead += glyph;
    count += 1;
  }
  return { lead, size: sizeLabel({ chars, codeBlocks, images }) };
}
