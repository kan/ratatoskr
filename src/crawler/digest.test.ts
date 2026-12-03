import { describe, expect, it } from 'vitest';
import type { EntryDigest } from '../../shared/types';
import { digestEntry, parseDigestAnswer, readDigestSource, type DigestFailure } from './digest';

/**
 * 要約カード（issue #51）。Workers AI は差し替える。見るのは「LLM にコードを見せない」
 * 「崩れた応答を使わない」「AI が使えないことと読めない応答を分ける」。
 */

const ANSWER = {
  kind: 'howto',
  topics: ['Amazon S3', 'AWS Lambda'],
  tldr: 'S3 のイベントで Lambda を動かす構成を作った。',
  takeaway: '設定は 3 か所で済む。',
};

/** 決まった応答を返す AI。渡された本文を残す */
function stubAi(answer: unknown = ANSWER) {
  const seen: string[] = [];
  const ai = {
    run: (_model: string, input: { messages: { content: string }[] }) => {
      seen.push(input.messages[1].content);
      return Promise.resolve({
        response: typeof answer === 'string' ? answer : JSON.stringify(answer),
      });
    },
  } as unknown as Ai;
  return { ai, seen };
}

function made(result: EntryDigest | DigestFailure): EntryDigest {
  if (typeof result === 'string') throw new Error(`作れていない: ${result}`);
  return result;
}

const ARTICLE = `<p>S3 &amp; Lambda を<a href="https://example.com">試した</a>。</p>
<h2>手順</h2>
<pre><code>aws s3 mb s3://bucket</code></pre>
<p>バケットを作る。</p>
<img src="https://example.com/a.png" alt="">
<h3><code>handler.ts</code></h3>
<pre>export const handler = () =&gt; {};</pre>
<ul><li>1 つ目</li><li>2 つ目</li></ul>`;

describe('readDigestSource', () => {
  it('コードを落とし、小見出しを行頭の印で残し、コード・画像を数える', async () => {
    const source = await readDigestSource(ARTICLE);
    expect(source.text).toBe(
      ['S3 & Lambda を試した。', '## 手順', 'バケットを作る。', '1 つ目', '2 つ目'].join('\n'),
    );
    expect(source.codeBlocks).toBe(2);
    expect(source.images).toBe(1);
    // 空白と小見出しの印は数えない。コードの文字も数えない
    expect(source.chars).toBe('S3&Lambdaを試した。手順バケットを作る。1つ目2つ目'.length);
  });
});

describe('parseDigestAnswer', () => {
  it('前後に説明が付いていても読み、題目は 3 つまでに詰める', () => {
    const answer = `はい。\n\`\`\`json\n${JSON.stringify({
      ...ANSWER,
      topics: ['A', ' A ', '', 3, 'B', 'C', 'D'],
    })}\n\`\`\``;
    expect(parseDigestAnswer(answer)).toEqual({ ...ANSWER, topics: ['A', 'B', 'C'] });
  });

  it('列挙の外の kind、空や長すぎる文は使わない', () => {
    expect(parseDigestAnswer(JSON.stringify({ ...ANSWER, kind: 'tutorial' }))).toBeNull();
    expect(parseDigestAnswer(JSON.stringify({ ...ANSWER, tldr: ' ' }))).toBeNull();
    expect(parseDigestAnswer(JSON.stringify({ ...ANSWER, tldr: 'あ'.repeat(201) }))).toBeNull();
    expect(parseDigestAnswer(JSON.stringify({ ...ANSWER, takeaway: undefined }))).toBeNull();
    expect(parseDigestAnswer('要約できません')).toBeNull();
  });
});

describe('digestEntry', () => {
  it('本文のテキストだけを渡し、AI の欄と数えた値を合わせて返す', async () => {
    const { ai, seen } = stubAi();
    const digest = made(await digestEntry('S3 と Lambda', ARTICLE, ai));
    expect(digest).toMatchObject({ ...ANSWER, codeBlocks: 2, images: 1 });
    expect(seen[0]).toContain('見出し: S3 と Lambda');
    expect(seen[0]).not.toContain('aws s3 mb');
    expect(seen[0]).not.toContain('<p>');
  });

  it('6,000 字を超える本文は頭だけを渡す', async () => {
    const { ai, seen } = stubAi();
    await digestEntry('長い記事', `<p>${'あ'.repeat(7000)}</p>`, ai);
    expect(seen[0].match(/あ/gu)).toHaveLength(6000);
  });

  it('AI が使えないときは、読めない応答と分けて返す（取り直してよい）', async () => {
    const down = { run: () => Promise.reject(new Error('quota')) } as unknown as Ai;
    expect(await digestEntry('題', '<p>本文</p>', down)).toBe('unavailable');
    expect(await digestEntry('題', '<p>本文</p>', stubAi('読めない').ai)).toBe('unreadable');
  });

  it('文字の無い本文は問い合わせない', async () => {
    const { ai, seen } = stubAi();
    expect(await digestEntry('画像だけ', '<p><img src="https://example.com/a.png"></p>', ai)).toBe(
      'unreadable',
    );
    expect(seen).toHaveLength(0);
  });
});
