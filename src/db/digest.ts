import type { EntryDigest } from '../../shared/types';
import { isDigestKind } from '../../shared/types';
import { asArray, asNumber, asObject, asString, parseJson } from '../lib/json';

/**
 * 要約カード（issue #51）の列 entries.digest の読み出し。書いたのはクローラ
 * （src/crawler/digest.ts）だが、列の中身は形を確かめてから使う。'' と NULL は呼ばない
 * （読み出しの SQL で NULL に畳んである）
 */
export function parseDigest(json: string | null): EntryDigest | null {
  if (json === null) return null;
  const value = asObject(parseJson(json));
  const kind = value?.kind;
  const tldr = asString(value?.tldr);
  const takeaway = asString(value?.takeaway);
  const chars = asNumber(value?.chars);
  const codeBlocks = asNumber(value?.codeBlocks);
  const images = asNumber(value?.images);
  if (!isDigestKind(kind) || tldr === null || takeaway === null) return null;
  if (chars === null || codeBlocks === null || images === null) return null;
  const topics = asArray(value?.topics).flatMap((topic) =>
    typeof topic === 'string' ? [topic] : [],
  );
  return { kind, topics, tldr, takeaway, chars, codeBlocks, images };
}
