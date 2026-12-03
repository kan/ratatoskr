import { describe, expect, it } from 'vitest';
import { countSkim, skimOf } from './skim';

describe('countSkim', () => {
  it('本文の書き出しを、タグを外し実体参照を戻して出す', () => {
    // 全角の空白（&#12288;）も空白として畳む
    expect(countSkim('<p>Tom &amp; Jerry&#x3002;</p><p>次の&#12288;段落</p>').lead).toBe(
      'Tom & Jerry。 次の 段落',
    );
  });

  it('英語のブログでよく出る実体参照も 1 文字に戻して数える', () => {
    expect(countSkim('<p>Tom&rsquo;s update&hellip;</p>')).toEqual({
      lead: 'Tom’s update…',
      size: '12 字',
    });
  });

  it('コードは書き出しにも文字数にも入れず、塊の数だけ数える', () => {
    expect(
      countSkim(
        '<p>手順</p><pre><code>npm install</code></pre><p>終わり<code>x</code></p><img src="a.png">',
      ),
    ).toEqual({ lead: '手順 終わり', size: '5 字 / コード 1 / 画像 1' });
  });

  it('長い本文は 120 字で切って … を付ける', () => {
    expect(countSkim(`<p>${'あ'.repeat(200)}</p>`)).toEqual({
      lead: `${'あ'.repeat(120)}…`,
      size: '200 字',
    });
    // ちょうど 120 字なら付けない
    expect(countSkim(`<p>${'あ'.repeat(120)}</p>`).lead).toBe('あ'.repeat(120));
  });

  it('文字の無い本文は空の書き出し', () => {
    expect(countSkim('<p><img src="a.png"></p>')).toEqual({ lead: '', size: '0 字 / 画像 1' });
  });
});

describe('skimOf', () => {
  it('同じ記事と本文なら数え直さず、本文が差し替わったら数え直す', () => {
    const entry = {};
    const first = skimOf(entry, '<p>要約</p>');
    expect(skimOf(entry, '<p>要約</p>')).toBe(first);
    expect(skimOf(entry, '<p>全文の本文</p>').lead).toBe('全文の本文');
  });
});
