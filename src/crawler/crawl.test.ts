import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { crawl } from './index';
import { purgeExpiredEntries } from '../retention';
import { getEntryRows, getFeedRow, seedFeed, setReadSeq } from '../test/seed';
import asobiReceptionsJson from './__fixtures__/asobiticket-receptions.json?raw';
import idolmasterNewsJson from './__fixtures__/idolmaster-news.json?raw';
import rss2Xml from './__fixtures__/rss2.xml?raw';
import newsListHtml from './__fixtures__/news-list.html?raw';

const NOW = Math.floor(Date.parse('2026-08-05T00:00:00Z') / 1000);

interface StubCall {
  url: string;
  headers: Headers;
}

/** 外に出て行かせない fetch。呼ばれた URL とヘッダを記録する */
function stubFetch(respond: (call: StubCall) => Response): {
  fetch: typeof fetch;
  calls: StubCall[];
} {
  const calls: StubCall[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const call = { url, headers: new Headers(init?.headers) };
    calls.push(call);
    return respond(call);
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

function xmlResponse(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/rss+xml', ...headers },
  });
}

/** rss2.xml に記事を 1 件足したもの。差分取り込みの検証に使う */
function rss2WithExtraItem(): string {
  return rss2Xml.replace(
    '    <item>',
    `    <item>
      <title>もっと新しい記事</title>
      <link>https://example.com/posts/3</link>
      <guid isPermaLink="false">tag:example.com,2026:post-3</guid>
      <pubDate>Wed, 05 Aug 2026 00:00:00 +0900</pubDate>
      <description>追加</description>
    </item>

    <item>`,
  );
}

describe('crawl', () => {
  it('記事を取り込み、フィードの取得状態を更新する', async () => {
    const id = await seedFeed(env.DB, 'https://example.com/feed.xml');
    const stub = stubFetch(() => xmlResponse(rss2Xml, { etag: 'W/"v1"' }));

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });
    expect(summary).toMatchObject({ checked: 1, updated: 1, inserted: 2, failed: 0 });

    const entries = await getEntryRows(env.DB, id);
    expect(entries).toHaveLength(2);
    // フィードは新しい順に並ぶので、逆順に入れて古い記事ほど小さい id を持たせる
    expect(entries.map((e) => e.title)).toEqual(['古い記事', '新しい記事']);
    expect(entries[0].id).toBeLessThan(entries[1].id);
    expect(entries[1].url).toBe('https://example.com/posts/2');
    expect(entries[1].author).toBe('kan');
    expect(entries[1].published_at).toBe(Math.floor(Date.parse('2026-08-04T03:34:56Z') / 1000));

    const feed = await getFeedRow(env.DB, id);
    expect(feed.etag).toBe('W/"v1"');
    expect(feed.content_hash).not.toBeNull();
    expect(feed.last_fetched_at).toBe(NOW);
    expect(feed.last_error).toBeNull();
    expect(feed.consecutive_failures).toBe(0);
    // 更新があったので間隔は 1 時間に戻る
    expect(feed.fetch_interval).toBe(3600);
    expect(feed.next_fetch_at).toBe(NOW + 3600);
    // 空だったタイトルはフィードの名乗りで埋める
    expect(feed.title).toBe('テストブログ');
    expect(feed.site_url).toBe('https://example.com/');
  });

  it('本文はサニタイズ済みで、相対リンクが解決されている', async () => {
    const id = await seedFeed(env.DB, 'https://sanitize.example.com/feed.xml');
    const xml = rss2Xml.replace(
      '<![CDATA[<p>本文です。<a href="/posts/1">前の記事</a></p>]]>',
      '<![CDATA[<p onclick="x()">本文</p><script>alert(1)</script><a href="/posts/1">前</a>]]>',
    );
    const stub = stubFetch(() => xmlResponse(xml));

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    const [, newer] = await getEntryRows(env.DB, id);
    expect(newer.body).not.toContain('<script');
    expect(newer.body).not.toContain('onclick');
    expect(newer.body).toContain('href="https://example.com/posts/1"');
  });

  it('記事の link が相対 URL でも本文中のリンクを落とさない', async () => {
    const id = await seedFeed(env.DB, 'https://relative.example.com/feed.xml');
    const xml = rss2Xml
      .replace('<link>https://example.com/posts/2</link>', '<link>/posts/2</link>')
      .replace(
        '<![CDATA[<p>本文です。<a href="/posts/1">前の記事</a></p>]]>',
        '<![CDATA[<p><img src="/a.png"><a href="/posts/1">前</a></p>]]>',
      );
    const stub = stubFetch(() => xmlResponse(xml));

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    const [, newer] = await getEntryRows(env.DB, id);
    expect(newer.url).toBe('https://example.com/posts/2');
    expect(newer.body).toContain('src="https://example.com/a.png"');
    expect(newer.body).toContain('href="https://example.com/posts/1"');
  });

  it('タイトルを配らないフィードでは、本文の書き出しを見出しにする', async () => {
    // Bluesky のプロフィール RSS には item の title が無い。そのままだと
    // 左ペインが「(無題)」で埋まり、開くまでどれがどれか分からない
    const feedId = await seedFeed(env.DB, 'https://bsky.app/profile/x.example.com/rss');
    const stub = stubFetch(() =>
      xmlResponse(
        `<?xml version="1.0" encoding="UTF-8"?>
         <rss version="2.0"><channel><title>@x</title>
           <link>https://bsky.app/profile/x.example.com</link>
           <item>
             <link>https://bsky.app/profile/x.example.com/post/3aaa</link>
             <description>今日の体重: 133.4kg&#xA;連続52日目</description>
             <guid isPermaLink="false">at://did:plc:example/app.bsky.feed.post/3aaa</guid>
           </item>
         </channel></rss>`,
      ),
    );

    await crawl(env, { now: NOW, fetchImpl: stub.fetch, feedIds: [feedId] });

    const [row] = await getEntryRows(env.DB, feedId);
    expect(row.title).toBe('今日の体重: 133.4kg 連続52日目');
  });

  it('見出しは、埋め込みを解いた後の本文から作る', async () => {
    // 引用だけの記事は、フィードには空の blockquote しか無い。解く前に作ると
    // 見出しが空になり、本文には読める引用があるのに「(無題)」で並ぶ
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const stub = stubFetch((call) => {
      if (call.url.startsWith('https://publish.x.com/')) {
        return new Response(
          JSON.stringify({
            html:
              '<blockquote class="twitter-tweet"><p lang="ja" dir="ltr">引用されたポストの本文</p>' +
              '&mdash; 誰か (@somebody) <a href="https://x.com/somebody/status/1">August 13, 2026</a>' +
              '</blockquote>',
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return xmlResponse(
        `<?xml version="1.0" encoding="UTF-8"?>
         <rss version="2.0"><channel><title>題の無いフィード</title>
           <link>https://example.com/</link>
           <item>
             <link>https://example.com/a</link>
             <description>&lt;blockquote class="twitter-tweet"&gt;&lt;a href="https://x.com/somebody/status/1"&gt;&lt;/a&gt;&lt;/blockquote&gt;</description>
             <guid>https://example.com/a</guid>
           </item>
         </channel></rss>`,
      );
    });

    await crawl(env, { now: NOW, fetchImpl: stub.fetch, feedIds: [feedId] });

    const [row] = await getEntryRows(env.DB, feedId);
    expect(row.title).toContain('引用されたポストの本文');
  });

  it('同じ記事を二重に取り込まず、新着だけを追加する', async () => {
    const id = await seedFeed(env.DB, 'https://again.example.com/feed.xml');
    const first = stubFetch(() => xmlResponse(rss2Xml));
    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: first.fetch });

    const second = stubFetch(() => xmlResponse(rss2WithExtraItem()));
    const summary = await crawl(env, { now: NOW + 3600, feedIds: [id], fetchImpl: second.fetch });

    expect(summary.inserted).toBe(1);
    const entries = await getEntryRows(env.DB, id);
    expect(entries.map((e) => e.title)).toEqual(['古い記事', '新しい記事', 'もっと新しい記事']);
  });

  it('保持期間で消えた記事は、フィードがまだ配っていても入れ直さない', async () => {
    // 直近 N 件を期間によらず配るフィード。読んで消えた記事が新しい id で入り直すと、
    // 新着が出るたびに過去の記事が未読に戻る
    const id = await seedFeed(env.DB, 'https://evergreen.example.com/feed.xml');
    await crawl(env, {
      now: NOW,
      feedIds: [id],
      fetchImpl: stubFetch(() => xmlResponse(rss2Xml)).fetch,
    });
    const read = await getEntryRows(env.DB, id);
    await setReadSeq(env.DB, id, read[read.length - 1].id);

    const later = NOW + 40 * 86_400;
    expect(await purgeExpiredEntries(env, { now: later })).toEqual({
      deleted: 2,
      robots: 0,
      done: true,
    });

    const summary = await crawl(env, {
      now: later,
      feedIds: [id],
      fetchImpl: stubFetch(() => xmlResponse(rss2WithExtraItem())).fetch,
    });

    expect(summary.inserted).toBe(1);
    const entries = await getEntryRows(env.DB, id);
    expect(entries.map((e) => e.title)).toEqual(['もっと新しい記事']);
  });

  it('guid だけが付け替わった記事は、同じ URL とタイトルなら入れ直さない', async () => {
    // BBC Japanese の guid 末尾の #N（issue #18）
    const id = await seedFeed(env.DB, 'https://revision.example.com/feed.xml');
    const crawlRevision = (revision: number, title: string) =>
      crawl(env, {
        now: NOW + revision * 3600,
        feedIds: [id],
        fetchImpl: stubFetch(() =>
          xmlResponse(
            rss2Xml
              .replace('tag:example.com,2026:post-2', `https://example.com/posts/2#${revision}`)
              .replace('<title>新しい記事</title>', `<title>${title}</title>`),
          ),
        ).fetch,
      });

    await crawlRevision(0, '新しい記事');
    expect((await crawlRevision(1, '新しい記事')).inserted).toBe(0);
    // 見出しが書き換わった続報は、未読として出す
    expect((await crawlRevision(2, '新しい記事（続報）')).inserted).toBe(1);
    const entries = await getEntryRows(env.DB, id);
    expect(entries.map((e) => e.title)).toEqual(['古い記事', '新しい記事', '新しい記事（続報）']);
  });

  it('URL が同じでもタイトルが違う記事は、別の記事として入れる', async () => {
    // 全ての記事がトップページにリンクするフィード（docs/DESIGN.md §3）
    const xml = rss2Xml.replaceAll(
      /<link>https:\/\/example\.com\/posts\/\d<\/link>/g,
      '<link>https://example.com/</link>',
    );
    const id = await seedFeed(env.DB, 'https://same-link.example.com/feed.xml');
    const summary = await crawl(env, {
      now: NOW,
      feedIds: [id],
      fetchImpl: stubFetch(() => xmlResponse(xml)).fetch,
    });

    expect(summary.inserted).toBe(2);
  });

  it('条件付き GET を送り、304 なら間隔を伸ばす', async () => {
    const id = await seedFeed(env.DB, 'https://cond.example.com/feed.xml', {
      etag: 'W/"v1"',
      lastModified: 'Mon, 03 Aug 2026 00:00:00 GMT',
      fetchInterval: 3600,
    });
    const stub = stubFetch(() => new Response(null, { status: 304 }));

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect(stub.calls[0].headers.get('if-none-match')).toBe('W/"v1"');
    expect(stub.calls[0].headers.get('if-modified-since')).toBe('Mon, 03 Aug 2026 00:00:00 GMT');
    expect(summary).toMatchObject({ inserted: 0, failed: 0 });

    const feed = await getFeedRow(env.DB, id);
    expect(feed.fetch_interval).toBe(5400);
    expect(feed.next_fetch_at).toBe(NOW + 5400);
    expect(feed.last_fetched_at).toBe(NOW);
  });

  it('304 を返さないサーバでも content_hash が同じならパースしない', async () => {
    const id = await seedFeed(env.DB, 'https://hash.example.com/feed.xml');
    await crawl(env, {
      now: NOW,
      feedIds: [id],
      fetchImpl: stubFetch(() => xmlResponse(rss2Xml)).fetch,
    });
    const afterFirst = await getFeedRow(env.DB, id);

    // 同じ本文をもう一度返す。ETag は付けない
    const summary = await crawl(env, {
      now: NOW + 3600,
      feedIds: [id],
      fetchImpl: stubFetch(() => xmlResponse(rss2Xml)).fetch,
    });

    expect(summary.inserted).toBe(0);
    expect(await getEntryRows(env.DB, id)).toHaveLength(2);
    const feed = await getFeedRow(env.DB, id);
    expect(feed.content_hash).toBe(afterFirst.content_hash);
    expect(feed.fetch_interval).toBe(5400);
  });

  it('取得に失敗したら last_error に残してバックオフする', async () => {
    const id = await seedFeed(env.DB, 'https://broken.example.com/feed.xml');
    const stub = stubFetch(() => new Response('nope', { status: 500, statusText: 'Server Error' }));

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });
    expect(summary).toMatchObject({ inserted: 0, failed: 1 });

    const feed = await getFeedRow(env.DB, id);
    expect(feed.consecutive_failures).toBe(1);
    expect(feed.last_error).toContain('500');
    // 5xx は時間を置けば直りうるので、消してよい失敗とは分けて記録する
    expect(feed.last_error_kind).toBe('server_error');
    expect(feed.next_fetch_at).toBe(NOW + 3600);
    expect(feed.disabled).toBe(0);
  });

  it('パースできない応答も失敗として扱う', async () => {
    const id = await seedFeed(env.DB, 'https://html.example.com/feed.xml');
    const stub = stubFetch(() => xmlResponse('<html><body>Not a feed</body></html>'));

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    const feed = await getFeedRow(env.DB, id);
    expect(feed.consecutive_failures).toBe(1);
    expect(feed.last_error).not.toBeNull();
    // 取れてはいるがフィードではない。URL を直すまで直らない
    expect(feed.last_error_kind).toBe('not_a_feed');
    expect(await getEntryRows(env.DB, id)).toHaveLength(0);
  });

  it('連続失敗が 20 回を超えたら無効化する', async () => {
    const id = await seedFeed(env.DB, 'https://dead.example.com/feed.xml', {
      consecutiveFailures: 20,
    });
    const stub = stubFetch(() => new Response('', { status: 404 }));

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    const feed = await getFeedRow(env.DB, id);
    expect(feed.consecutive_failures).toBe(21);
    expect(feed.disabled).toBe(1);
    expect(feed.next_fetch_at).toBe(NOW + 86400);
  });

  it('429 の Retry-After より前には取りに行かない（issue #39）', async () => {
    const id = await seedFeed(env.DB, 'https://busy.example.com/feed.xml');
    const stub = stubFetch(
      () => new Response('', { status: 429, headers: { 'retry-after': '18000' } }),
    );

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    const feed = await getFeedRow(env.DB, id);
    // 自前のバックオフ（1 回目は 1 時間）より、相手の指定（5 時間）を採る
    expect(feed.next_fetch_at).toBe(NOW + 18000);
  });

  it('同じホストのフィードは、429 を受けた後その回は取りに行かない（issue #39）', async () => {
    const first = await seedFeed(env.DB, 'https://busy.example.com/a.xml');
    const second = await seedFeed(env.DB, 'https://busy.example.com/b.xml');
    const stub = stubFetch(() => new Response('', { status: 429 }));

    await crawl(env, { now: NOW, feedIds: [first, second], fetchImpl: stub.fetch });

    expect(stub.calls).toHaveLength(1);
    // 取りに行かなかった側も、受けたのと同じ失敗として間隔を空ける
    expect((await getFeedRow(env.DB, second)).consecutive_failures).toBe(1);
  });

  it('全文取得の記事ページが robots.txt に禁じられていたら取りに行かず、印を残す（issue #39）', async () => {
    const id = await seedFeed(env.DB, 'https://example.com/feed.xml', { fullText: 1 });
    const stub = stubFetch(({ url }) => {
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /posts/');
      return xmlResponse(rss2Xml);
    });

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect(stub.calls.some((call) => call.url.includes('/posts/'))).toBe(false);
    expect((await getFeedRow(env.DB, id)).full_text_blocked).toBe(1);
    // 取り直しを止める印（''）が付く
    const entries = await getEntryRows(env.DB, id);
    expect(entries.every((entry) => entry.full_body === '')).toBe(true);
  });

  it('robots.txt を一時的に取れないだけなら、記事に印を付けず、禁じられたとも出さない（issue #39）', async () => {
    const id = await seedFeed(env.DB, 'https://example.com/feed.xml', { fullText: 1 });
    const stub = stubFetch(({ url }) => {
      if (url.endsWith('/robots.txt')) return new Response('', { status: 503 });
      return xmlResponse(rss2Xml);
    });

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect(stub.calls.some((call) => call.url.includes('/posts/'))).toBe(false);
    const feed = await getFeedRow(env.DB, id);
    expect(feed.full_text_blocked).toBe(0);
    expect(feed.consecutive_failures).toBe(0);
    // 次の機会に取り直せるよう、印（''）は付けない
    const entries = await getEntryRows(env.DB, id);
    expect(entries.every((entry) => entry.full_body === null)).toBe(true);
  });

  it('期限が来ていないフィードは取りに行かない', async () => {
    const due = await seedFeed(env.DB, 'https://due.example.com/feed.xml', { nextFetchAt: NOW });
    const notDue = await seedFeed(env.DB, 'https://notdue.example.com/feed.xml', {
      nextFetchAt: NOW + 1,
    });
    const stub = stubFetch(({ url }) =>
      url.includes('notdue') ? new Response('', { status: 500 }) : xmlResponse(rss2Xml),
    );

    await crawl(env, { now: NOW, fetchImpl: stub.fetch });

    expect(stub.calls.some((call) => call.url.includes('notdue'))).toBe(false);
    expect((await getFeedRow(env.DB, due)).last_fetched_at).toBe(NOW);
    expect((await getFeedRow(env.DB, notDue)).last_fetched_at).toBeNull();
  });

  it('無効化されたフィードは取りに行かない', async () => {
    const id = await seedFeed(env.DB, 'https://disabled.example.com/feed.xml', { disabled: 1 });
    const stub = stubFetch(() => xmlResponse(rss2Xml));

    await crawl(env, { now: NOW, fetchImpl: stub.fetch });

    expect(stub.calls.some((call) => call.url.includes('disabled'))).toBe(false);
    expect((await getFeedRow(env.DB, id)).last_fetched_at).toBeNull();
  });
});

/**
 * RSS を出していないサイト（src/crawler/source.ts）。取得とパースの部分だけが
 * 差し替わり、サニタイズや採番は RSS と同じ経路を通ることを見る
 */
describe('crawl（RSS を出さないサイト）', () => {
  function jsonResponse(body: string, headers: Record<string, string> = {}): Response {
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }

  it('公式ニュースは、一覧の並びによらず公開順に採番する', async () => {
    const id = await seedFeed(env.DB, 'https://idolmaster-official.jp/news');
    const stub = stubFetch(({ url }) =>
      url.includes('/Token/get')
        ? jsonResponse(JSON.stringify({ data: { token: 't' } }))
        : jsonResponse(idolmasterNewsJson),
    );

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });
    expect(summary).toMatchObject({ checked: 1, inserted: 3, failed: 0 });

    const entries = await getEntryRows(env.DB, id);
    expect(entries.map((entry) => entry.url)).toEqual([
      'https://idolmaster-official.jp/news/01_19485',
      'https://idolmaster-official.jp/news/01_19820',
      'https://idolmaster-official.jp/news/01_19812',
    ]);
    expect((await getFeedRow(env.DB, id)).title).toBe('アイドルマスター公式 ニュース');
  });

  it('アソビチケットは受付中のものを取り込み、受付の案内をサニタイズする', async () => {
    const id = await seedFeed(env.DB, 'https://asobiticket2.asobistore.jp/booths');
    const stub = stubFetch(() => jsonResponse(asobiReceptionsJson, { etag: 'W/"v1"' }));

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect(stub.calls.map((call) => call.url)).toEqual([
      'https://asobi-ticket.api.app.t-riple.com/api/v1/public/receptions',
    ]);
    const entries = await getEntryRows(env.DB, id);
    expect(entries.map((entry) => entry.url)).toEqual([
      'https://asobiticket2.asobistore.jp/receptions/32c81b97-dca0-4bf4-a52e-fbb237dc806d',
      'https://asobiticket2.asobistore.jp/receptions/c8ebec95-7950-4db1-8177-05e72fe230d2',
    ]);
    // フィクスチャの受付の案内には <script> を仕込んである
    expect(entries[1].body).toContain('限定の受付となります。');
    expect(entries[1].body).not.toContain('<script');
    expect((await getFeedRow(env.DB, id)).etag).toBe('W/"v1"');
  });

  it('アソビチケットは、更新が無くても取得の間隔を 1 時間より延ばさない', async () => {
    const id = await seedFeed(env.DB, 'https://asobiticket2.asobistore.jp/booths', {
      etag: 'W/"v1"',
      fetchInterval: 3600,
    });
    const stub = stubFetch(() => new Response(null, { status: 304 }));

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect(stub.calls[0].headers.get('if-none-match')).toBe('W/"v1"');
    const feed = await getFeedRow(env.DB, id);
    expect(feed.fetch_interval).toBe(3600);
    expect(feed.next_fetch_at).toBe(NOW + 3600);
  });
});

/** 取得定義で読むフィード（issue #40） */
describe('crawl（取得定義）', () => {
  const PAGE = 'https://www.example.co.jp/news/';
  /** サイトの作り替えで、もう当たらなくなった定義 */
  const STALE = JSON.stringify({
    version: 1,
    list: {
      url: PAGE,
      format: 'html',
      items: 'div.old-list > div.old-item',
      fields: { url: { selector: 'a', attr: 'href' }, title: { selector: 'a' } },
    },
  });
  const site = () =>
    stubFetch(({ url }) =>
      url.endsWith('/robots.txt')
        ? new Response('', { status: 404 })
        : new Response(newsListHtml, { headers: { 'content-type': 'text/html' } }),
    );

  it('推定した定義が当たらなくなったら、取れたページから推定し直して覚える', async () => {
    const id = await seedFeed(env.DB, PAGE, { recipe: STALE, recipeSource: 'score' });

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: site().fetch });

    expect(summary.inserted).toBe(4);
    const feed = await getFeedRow(env.DB, id);
    expect(feed.recipe).not.toBe(STALE);
    expect(feed.recipe_source).toBe('score');
    expect(feed.last_error).toBeNull();
  });

  it('手で書いた定義は推定し直さず、失敗として残す', async () => {
    const id = await seedFeed(env.DB, PAGE, { recipe: STALE, recipeSource: 'manual' });

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: site().fetch });

    const feed = await getFeedRow(env.DB, id);
    expect(feed.recipe).toBe(STALE);
    expect(feed.last_error).toContain('取得定義で記事が 1 件も取れない');
    expect(feed.last_error_kind).toBe('other');
  });

  it('一覧のページが robots.txt に禁じられていたら取りに行かない', async () => {
    const id = await seedFeed(env.DB, PAGE, { recipe: STALE, recipeSource: 'score' });
    const stub = stubFetch(({ url }) =>
      url.endsWith('/robots.txt')
        ? new Response('User-agent: *\nDisallow: /news/')
        : new Response(newsListHtml),
    );

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect(stub.calls.map((call) => call.url)).toEqual(['https://www.example.co.jp/robots.txt']);
    expect((await getFeedRow(env.DB, id)).last_error).toContain('robots.txt');
  });

  it('一覧のページの robots.txt を取れなければ、控えが切れるまで待つ', async () => {
    const id = await seedFeed(env.DB, PAGE, { recipe: STALE, recipeSource: 'score' });
    const stub = stubFetch(({ url }) =>
      url.endsWith('/robots.txt') ? new Response('', { status: 503 }) : new Response(newsListHtml),
    );

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    const feed = await getFeedRow(env.DB, id);
    expect(feed.last_error).toContain('robots.txt を取れない');
    expect(feed.next_fetch_at).toBe(NOW + 3_600);
  });

  it('一覧のページの Retry-After を引き継ぐ（issue #39）', async () => {
    const id = await seedFeed(env.DB, PAGE, { recipe: STALE, recipeSource: 'score' });
    const stub = stubFetch(({ url }) =>
      url.endsWith('/robots.txt')
        ? new Response('', { status: 404 })
        : new Response('', { status: 429, headers: { 'retry-after': '18000' } }),
    );

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: stub.fetch });

    expect((await getFeedRow(env.DB, id)).next_fetch_at).toBe(NOW + 18000);
  });
});

/** 翻訳（issue #42） */
describe('crawl（翻訳）', () => {
  const ENGLISH = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Squirrel News</title><link>https://en.example.com/</link>
  <item><title>Squirrels found storing nuts in parked cars</title><link>https://en.example.com/2</link>
    <guid>https://en.example.com/2</guid><description>&lt;p&gt;Residents were surprised to find acorns in their engines.&lt;/p&gt;</description></item>
  <item><title>A quiet week in the forest canopy</title><link>https://en.example.com/1</link>
    <guid>https://en.example.com/1</guid><description>&lt;p&gt;Nothing much happened, and that is good news.&lt;/p&gt;</description></item>
</channel></rss>`;
  const ai = {
    run: (_model: string, input: { messages: { content: string }[] }) => {
      const texts = JSON.parse(input.messages[1].content) as string[];
      return Promise.resolve({ response: JSON.stringify(texts.map((text) => `訳:${text}`)) });
    },
  } as unknown as Ai;
  const english = () => stubFetch(() => xmlResponse(ENGLISH));

  it('訳すフィードは、取り込んだその回に訳して訳文を残す。原文は上書きしない', async () => {
    const id = await seedFeed(env.DB, 'https://en.example.com/feed', { translate: 1 });

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: english().fetch, ai });

    const entries = await getEntryRows(env.DB, id);
    expect(entries.map((entry) => entry.translated_title)).toEqual([
      '訳:A quiet week in the forest canopy',
      '訳:Squirrels found storing nuts in parked cars',
    ]);
    expect(entries[0].translated_body).toContain('訳:Nothing much happened');
    expect(entries[0].title).toBe('A quiet week in the forest canopy');
    expect(summary.filledEntryIds).toHaveLength(2);
  });

  it('訳さないフィードでも、日本語でなければ訳すことを勧めるだけにする', async () => {
    const id = await seedFeed(env.DB, 'https://en.example.com/feed');

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: english().fetch, ai });

    expect((await getFeedRow(env.DB, id)).translate_suggested).toBe(1);
    expect((await getEntryRows(env.DB, id)).every((e) => e.translated_body === null)).toBe(true);
  });

  it('AI が使えない回は印を付けず、次の回に訳す', async () => {
    const id = await seedFeed(env.DB, 'https://en.example.com/feed', { translate: 1 });
    const down = { run: () => Promise.reject(new Error('quota')) } as unknown as Ai;

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: english().fetch, ai: down });
    expect((await getEntryRows(env.DB, id)).every((e) => e.translated_body === null)).toBe(true);

    await crawl(env, { now: NOW + 3600, feedIds: [id], fetchImpl: english().fetch, ai });
    const after = await getEntryRows(env.DB, id);
    expect(after.every((e) => e.translated_body?.includes('訳:'))).toBe(true);
  });

  it('訳している間に翻訳を切られたら、訳文を書き戻さない', async () => {
    const id = await seedFeed(env.DB, 'https://en.example.com/feed', { translate: 1 });
    // AI の応答待ちの間に、利用者が購読管理画面で翻訳を切った
    const slow = {
      run: async (model: string, input: { messages: { content: string }[] }) => {
        await env.DB.prepare('UPDATE feeds SET translate = 0 WHERE id = ?').bind(id).run();
        return ai.run(model as never, input as never);
      },
    } as unknown as Ai;

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: english().fetch, ai: slow });

    const entries = await getEntryRows(env.DB, id);
    expect(entries.every((e) => e.translated_body === null)).toBe(true);
  });

  it('見出しも本文も短い外国語の記事も訳す（日本語の印を付けない）', async () => {
    const id = await seedFeed(env.DB, 'https://en.example.com/feed', { translate: 1 });
    const short = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Releases</title><link>https://en.example.com/</link>
  <item><title>v2.1 released</title><link>https://en.example.com/r</link>
    <guid>https://en.example.com/r</guid><description>See notes.</description></item>
</channel></rss>`;

    await crawl(env, {
      now: NOW,
      feedIds: [id],
      fetchImpl: stubFetch(() => xmlResponse(short)).fetch,
      ai,
    });

    const [entry] = await getEntryRows(env.DB, id);
    expect(entry.translated_title).toBe('訳:v2.1 released');
  });

  it('回の上限を超えた分は残し、次の回に訳す', async () => {
    const id = await seedFeed(env.DB, 'https://en.example.com/feed', { translate: 1 });

    await crawl(env, {
      now: NOW,
      feedIds: [id],
      fetchImpl: english().fetch,
      ai,
      translateLimit: 1,
    });
    const once = await getEntryRows(env.DB, id);
    expect(once.filter((e) => e.translated_body !== null)).toHaveLength(1);

    await crawl(env, { now: NOW + 3600, feedIds: [id], fetchImpl: english().fetch, ai });
    const twice = await getEntryRows(env.DB, id);
    expect(twice.filter((e) => e.translated_body !== null)).toHaveLength(2);
  });
});

/** 要約カード（issue #51） */
describe('crawl（要約カード）', () => {
  const FEED = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Tech Blog</title><link>https://blog.example.com/</link>
  <item><title>Lambda を試した</title><link>https://blog.example.com/2</link>
    <guid>https://blog.example.com/2</guid><description>&lt;p&gt;Lambda で関数を動かした。&lt;/p&gt;&lt;pre&gt;code&lt;/pre&gt;</description></item>
  <item><title>S3 の新機能</title><link>https://blog.example.com/1</link>
    <guid>https://blog.example.com/1</guid><description>&lt;p&gt;S3 に新しい機能が入った。&lt;/p&gt;</description></item>
</channel></rss>`;
  const ANSWER = {
    kind: 'update',
    topics: ['S3'],
    tldr: '新機能の紹介。',
    takeaway: '便利になる。',
  };
  const ai = {
    run: () => Promise.resolve({ response: JSON.stringify(ANSWER) }),
  } as unknown as Ai;
  const blog = () => stubFetch(() => xmlResponse(FEED));

  it('入れたフィードは、取り込んだその回にカードを作る', async () => {
    const id = await seedFeed(env.DB, 'https://blog.example.com/feed', { digest: 1 });

    const summary = await crawl(env, { now: NOW, feedIds: [id], fetchImpl: blog().fetch, ai });

    const entries = await getEntryRows(env.DB, id);
    const cards = entries.map((entry) => JSON.parse(entry.digest ?? 'null') as unknown);
    expect(cards[0]).toEqual({
      ...ANSWER,
      chars: 'S3に新しい機能が入った。'.length,
      codeBlocks: 0,
      images: 0,
    });
    expect(cards[1]).toMatchObject({ codeBlocks: 1 });
    expect(entries.every((entry) => entry.body_updated_at !== null)).toBe(true);
    expect(summary.filledEntryIds).toHaveLength(2);
  });

  it('入れていないフィードには作らない', async () => {
    const id = await seedFeed(env.DB, 'https://blog.example.com/feed');
    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: blog().fetch, ai });
    expect((await getEntryRows(env.DB, id)).every((e) => e.digest === null)).toBe(true);
  });

  it('AI が使えない回は印を付けず、次の回に作る。読めない応答には印を付ける', async () => {
    const id = await seedFeed(env.DB, 'https://blog.example.com/feed', { digest: 1 });
    const down = { run: () => Promise.reject(new Error('quota')) } as unknown as Ai;

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: blog().fetch, ai: down });
    expect((await getEntryRows(env.DB, id)).every((e) => e.digest === null)).toBe(true);

    const broken = { run: () => Promise.resolve({ response: '無理' }) } as unknown as Ai;
    await crawl(env, { now: NOW + 3600, feedIds: [id], fetchImpl: blog().fetch, ai: broken });
    expect((await getEntryRows(env.DB, id)).every((e) => e.digest === '')).toBe(true);
  });

  it('作っている間に切られたら、カードを書き戻さない', async () => {
    const id = await seedFeed(env.DB, 'https://blog.example.com/feed', { digest: 1 });
    const slow = {
      run: async () => {
        await env.DB.prepare('UPDATE feeds SET digest = 0 WHERE id = ?').bind(id).run();
        return { response: JSON.stringify(ANSWER) };
      },
    } as unknown as Ai;

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: blog().fetch, ai: slow });

    expect((await getEntryRows(env.DB, id)).every((e) => e.digest === null)).toBe(true);
  });

  it('回の上限を超えた分は残し、次の回に新しい記事から作る', async () => {
    const id = await seedFeed(env.DB, 'https://blog.example.com/feed', { digest: 1 });

    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: blog().fetch, ai, digestLimit: 1 });
    const once = await getEntryRows(env.DB, id);
    expect(once.map((e) => e.digest !== null)).toEqual([false, true]);

    await crawl(env, { now: NOW + 3600, feedIds: [id], fetchImpl: blog().fetch, ai });
    expect((await getEntryRows(env.DB, id)).every((e) => e.digest !== null)).toBe(true);
  });

  it('既読の記事には作らない', async () => {
    const id = await seedFeed(env.DB, 'https://blog.example.com/feed');
    await crawl(env, { now: NOW, feedIds: [id], fetchImpl: blog().fetch, ai });
    const entries = await getEntryRows(env.DB, id);
    await setReadSeq(env.DB, id, entries[0].id);
    await env.DB.prepare('UPDATE feeds SET digest = 1 WHERE id = ?').bind(id).run();

    await crawl(env, { now: NOW + 3600, feedIds: [id], fetchImpl: blog().fetch, ai });

    expect((await getEntryRows(env.DB, id)).map((e) => e.digest !== null)).toEqual([false, true]);
  });

  /** 公開日が now から seconds 前の記事を count 件並べたフィード */
  function busyFeed(count: number, seconds: number): string {
    const items = Array.from(
      { length: count },
      (_, i) => `<item><title>記事 ${i}</title><link>https://busy.example.com/${i}</link>
        <guid>https://busy.example.com/${i}</guid>
        <pubDate>${new Date((NOW - seconds) * 1000).toUTCString()}</pubDate>
        <description>本文</description></item>`,
    ).join('');
    return `<?xml version="1.0"?><rss version="2.0"><channel><title>Busy</title>
      <link>https://busy.example.com/</link>${items}</channel></rss>`;
  }

  it('直近 1 日の新着が 20 件あれば勧める。古い記事をまとめて取り込んだだけでは勧めない', async () => {
    const busy = await seedFeed(env.DB, 'https://busy.example.com/feed');
    await crawl(env, {
      now: NOW,
      feedIds: [busy],
      fetchImpl: stubFetch(() => xmlResponse(busyFeed(20, 3600))).fetch,
    });
    expect((await getFeedRow(env.DB, busy)).digest_suggested).toBe(1);

    const old = await seedFeed(env.DB, 'https://old.example.com/feed');
    await crawl(env, {
      now: NOW,
      feedIds: [old],
      fetchImpl: stubFetch(() => xmlResponse(busyFeed(30, 3 * 86_400))).fetch,
    });
    expect((await getFeedRow(env.DB, old)).digest_suggested).toBe(0);

    const few = await seedFeed(env.DB, 'https://few.example.com/feed');
    await crawl(env, {
      now: NOW,
      feedIds: [few],
      fetchImpl: stubFetch(() => xmlResponse(busyFeed(19, 3600))).fetch,
    });
    expect((await getFeedRow(env.DB, few)).digest_suggested).toBe(0);
  });
});
