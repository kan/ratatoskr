import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, snippetOf } from './markdown';

describe('htmlToMarkdown', () => {
  it('段落・見出し・リンク・画像を Markdown に直し、リンクを一覧にも出す', async () => {
    const result = await htmlToMarkdown(
      '<h2>公演情報</h2><p>申込は<a href="https://example.com/ticket">こちら</a>から。</p>' +
        '<p><img src="https://example.com/schedule.png" alt="日程表"></p>',
    );
    expect(result.markdown).toBe(
      '## 公演情報\n\n申込は[こちら](https://example.com/ticket)から。\n\n' +
        '![日程表](https://example.com/schedule.png)',
    );
    expect(result.links).toEqual([{ text: 'こちら', url: 'https://example.com/ticket' }]);
  });

  it('箇条書きと番号付きの一覧、入れ子を直す', async () => {
    const { markdown } = await htmlToMarkdown(
      '<ul><li>A<ul><li>A-1</li></ul></li><li>B</li></ul><ol start="3"><li>三</li><li>四</li></ol>',
    );
    expect(markdown).toBe('- A\n  - A-1\n- B\n\n3. 三\n4. 四');
  });

  it('表を Markdown の表にし、セルの中の改行を畳む', async () => {
    const { markdown } = await htmlToMarkdown(
      '<table><tr>\n  <th>日付</th>\n  <th>会場</th>\n</tr>' +
        '<tr><td>12/14</td><td><p>幕張</p><p>メッセ</p></td></tr></table>',
    );
    expect(markdown).toBe('| 日付 | 会場 |\n| --- | --- |\n| 12/14 | 幕張 メッセ |');
  });

  it('セルの中の | と \\ を逃がし、セルが割れないようにする', async () => {
    // \ を逃がさないと、元の文字 \| が \\| になり、| がセルの区切りとして読まれる
    const { markdown } = await htmlToMarkdown('<table><tr><td>a|b</td><td>c\\|d</td></tr></table>');
    expect(markdown).toBe('| a\\|b | c\\\\\\|d |\n| --- | --- |');
  });

  it('実体参照を戻し、空白を畳む', async () => {
    const { markdown } = await htmlToMarkdown('<p>A &amp; B\n   &lt;C&gt;</p>');
    expect(markdown).toBe('A & B <C>');
  });

  it('pre の中は空白を保つ', async () => {
    const { markdown } = await htmlToMarkdown('<pre><code>a  b\n  c</code></pre>');
    expect(markdown).toBe('```\na  b\n  c\n```');
  });

  it('引用の行に > を付ける', async () => {
    const { markdown } = await htmlToMarkdown(
      '<blockquote><p>一行目</p><p>二行目</p></blockquote>',
    );
    expect(markdown).toBe('> 一行目\n>\n> 二行目');
  });

  it('画像だけのリンクは、一覧では alt を文字にする', async () => {
    const { markdown, links } = await htmlToMarkdown(
      '<a href="https://example.com/a"><img src="https://example.com/b.png" alt="バナー"></a>',
    );
    expect(markdown).toBe('[![バナー](https://example.com/b.png)](https://example.com/a)');
    expect(links).toEqual([{ text: 'バナー', url: 'https://example.com/a' }]);
  });

  it('属性値の実体参照を戻す', async () => {
    const { markdown, links } = await htmlToMarkdown(
      '<a href="https://example.com/?a=1&amp;b=2">x</a><img src="https://example.com/i.png" alt="&#x65E5;&#x7A0B;">',
    );
    expect(markdown).toBe('[x](https://example.com/?a=1&b=2)![日程](https://example.com/i.png)');
    expect(links).toEqual([{ text: 'x', url: 'https://example.com/?a=1&b=2' }]);
  });

  it('同じリンクは一覧で 1 つにまとめる', async () => {
    const { links } = await htmlToMarkdown(
      '<p><a href="https://example.com/x">x</a> <a href="https://example.com/x">x</a></p>',
    );
    expect(links).toHaveLength(1);
  });

  it('要素に包まれていない素のテキストも拾う', async () => {
    const { markdown } = await htmlToMarkdown('素のテキスト<br>次の行');
    expect(markdown).toBe('素のテキスト\n次の行');
  });
});

describe('snippetOf', () => {
  it('最初に当たった語の前後を切り出す', () => {
    const text = `${'あ'.repeat(100)}申込期間${'い'.repeat(100)}`;
    const snippet = snippetOf(text, ['申込期間'], 10);
    expect(snippet).toBe(`…${'あ'.repeat(10)}申込期間${'い'.repeat(6)}…`);
  });

  it('切る位置に絵文字があってもサロゲートペアを割らない', () => {
    const snippet = snippetOf(`${'😀'.repeat(5)}語${'😀'.repeat(5)}`, ['語'], 3);
    expect(snippet).toBe('…😀😀😀語😀😀…');
    expect(snippet).not.toMatch(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])(?<![\uD800-\uDBFF])/u);
  });

  it('英字の大小を区別しない', () => {
    expect(snippetOf('Hello World', ['world'], 80)).toBe('Hello World');
  });

  it('リンクと画像は文字だけにする', () => {
    expect(
      snippetOf(
        '[![バナー](https://e.com/b.png)](https://e.com/%E3%81%82) と [申込](https://e.com/t)',
        ['申込'],
      ),
    ).toBe('バナー と 申込');
  });

  it('当たらなければ書き出しを返す', () => {
    expect(snippetOf('本文', ['無い'])).toBe('本文');
  });
});
