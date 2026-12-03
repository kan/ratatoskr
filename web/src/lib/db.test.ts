import { describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import { plain } from './db';

/**
 * IndexedDB は structured clone で値を書く。Vue のプロキシが 1 つでも残っていると
 * DataCloneError で書き込みが落ちる（u で未読に戻した、訳文のある記事で踏んだ）
 */
describe('plain', () => {
  const entry = {
    id: 11,
    title: 'Title',
    translation: { title: '題', body: '<p>訳</p>' },
    audio: { url: 'https://example.com/1.mp3', chapters: [{ start: 0, title: '頭' }] },
  };

  it('ストアの記事（入れ子もプロキシ）を、structured clone できる素の値に戻す', () => {
    const stored = reactive({ list: [structuredClone(entry)] }).list[0];
    // 入れ子を読んだ時点でプロキシが作られる
    expect(stored.translation.title).toBe('題');
    expect(() => structuredClone(stored)).toThrow();

    expect(structuredClone(plain(stored))).toEqual(entry);
  });

  it('ストアの記事を浅く写したもの（入れ子だけがプロキシ）も戻す', () => {
    const stored = reactive(structuredClone(entry));
    const spread = { ...stored, title: '訳した題' };
    expect(() => structuredClone(spread)).toThrow();

    expect(structuredClone(plain(spread))).toEqual({ ...entry, title: '訳した題' });
  });
});
