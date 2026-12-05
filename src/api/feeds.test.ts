import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BootstrapResponse,
  CreateFeedResponse,
  FeedCandidatesResponse,
  FeedResponse,
  FetchFeedResponse,
} from '../../shared/types';
import { updateFullBodies } from '../db/entries';
import { markFullTextSuggested, selectFeedById } from '../db/feeds';
import { apiJson, apiSend } from '../test/request';
import {
  getEntryRows,
  getFeedRow,
  seedEntry,
  seedFeed,
  seedPin,
  seedTranscript,
} from '../test/seed';
import newsListHtml from '../crawler/__fixtures__/news-list.html?raw';

/**
 * 購読管理。フィードの自動検出と初回クロールが絡むので、外向きの fetch は
 * グローバルごと差し替える（@cloudflare/vitest-plugin に fetchMock は無い）。
 */

const FEED_XML = `<?xml version="1.0"?>
<rss version="2.0">
  <channel>
    <title>テストブログ</title>
    <link>https://blog.example.com/</link>
    <!-- フィードは新しい記事から並べるのが通例。取り込みでは逆順にして、
         古い記事ほど小さい id を持たせる（読む順序 = id の順） -->
    <item>
      <title>新しい記事</title>
      <link>https://blog.example.com/2</link>
      <guid>https://blog.example.com/2</guid>
    </item>
    <item>
      <title>古い記事</title>
      <link>https://blog.example.com/1</link>
      <guid>https://blog.example.com/1</guid>
    </item>
  </channel>
</rss>`;

function html(links: string): string {
  return `<!doctype html><html><head><title>サイト</title>${links}</head><body>本文</body></html>`;
}

/** URL → 応答の対応表で fetch を差し替える。表に無い URL は 404 にする */
function stubFetch(routes: Record<string, { body: string; type: string }>): void {
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const found = routes[url];
    if (found === undefined) return Promise.resolve(new Response('not found', { status: 404 }));
    return Promise.resolve(
      new Response(found.body, { status: 200, headers: { 'content-type': found.type } }),
    );
  });
}

const XML = 'application/xml';
const HTML = 'text/html';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/feeds', () => {
  it('フィード URL をそのまま登録し、初回クロールまで済ませて返す', async () => {
    stubFetch({ 'https://blog.example.com/feed.xml': { body: FEED_XML, type: XML } });

    const response = await apiSend('POST', '/api/feeds', {
      url: 'https://blog.example.com/feed.xml',
      rate: 5,
      folder: 'tech',
    });
    expect(response.status).toBe(201);

    const body = (await response.json()) as CreateFeedResponse;
    expect(body.feed).toMatchObject({
      url: 'https://blog.example.com/feed.xml',
      title: 'テストブログ',
      rate: 5,
      folder: 'tech',
      readSeq: 0,
      unreadCount: 2,
    });
    // 登録直後から読める状態で返す（docs/API.md）。並びは古い順
    expect(body.entries.map((entry) => entry.title)).toEqual(['古い記事', '新しい記事']);
  });

  it('サイト URL からフィードを見つけて登録する', async () => {
    stubFetch({
      'https://blog.example.com/': {
        // title は「Atom」「RSS」のような総称であることが多い。名前には使わない
        body: html(
          '<link rel="alternate" type="application/rss+xml" title="RSS" href="/feed.xml">',
        ),
        type: HTML,
      },
      'https://blog.example.com/feed.xml': { body: FEED_XML, type: XML },
    });

    const response = await apiSend('POST', '/api/feeds', { url: 'blog.example.com' });
    expect(response.status).toBe(201);
    const body = (await response.json()) as CreateFeedResponse;
    // スキームの省略は補い、相対 href はサイト URL で解決する
    expect(body.feed.url).toBe('https://blog.example.com/feed.xml');
    // 名前はフィード自身の名乗りを使う
    expect(body.feed.title).toBe('テストブログ');
  });

  it('候補が複数あるときは登録せず候補を返す', async () => {
    stubFetch({
      'https://blog.example.com/': {
        body: html(
          '<link rel="alternate" type="application/rss+xml" title="記事" href="/feed.xml">' +
            '<link rel="alternate" type="application/atom+xml" title="コメント" href="/comments.xml">',
        ),
        type: HTML,
      },
    });

    const response = await apiSend('POST', '/api/feeds', { url: 'https://blog.example.com/' });
    expect(response.status).toBe(300);
    const body = (await response.json()) as FeedCandidatesResponse;
    expect(body.candidates).toEqual([
      { url: 'https://blog.example.com/feed.xml', title: '記事' },
      { url: 'https://blog.example.com/comments.xml', title: 'コメント' },
    ]);
  });

  it('上の階層で見つけた候補は、1 件でも登録せず選ばせる', async () => {
    // 貼られた URL とは違う場所のフィードなので、黙って登録すると
    // 「頼んでいないものが増えた」形になる
    stubFetch({
      'https://blog.example.com/entry/1': { body: html(''), type: HTML },
      'https://blog.example.com/entry/': { body: html(''), type: HTML },
      'https://blog.example.com/': {
        body: html('<link rel="alternate" type="application/rss+xml" href="/feed.xml">'),
        type: HTML,
      },
    });

    const response = await apiSend('POST', '/api/feeds', {
      url: 'https://blog.example.com/entry/1',
    });

    expect(response.status).toBe(300);
    const body = (await response.json()) as FeedCandidatesResponse;
    expect(body.candidates).toEqual([{ url: 'https://blog.example.com/feed.xml', title: null }]);
  });

  it('フィードが見つからないページは 404', async () => {
    stubFetch({ 'https://blog.example.com/': { body: html(''), type: HTML } });
    const response = await apiSend('POST', '/api/feeds', { url: 'https://blog.example.com/' });
    expect(response.status).toBe(404);
  });

  it('フィードが無いページは、記事の一覧を推定して候補にする（issue #40）', async () => {
    stubFetch({ 'https://www.example.co.jp/news/': { body: newsListHtml, type: HTML } });
    const response = await apiSend('POST', '/api/feeds', {
      url: 'https://www.example.co.jp/news/',
    });

    expect(response.status).toBe(300);
    const body = (await response.json()) as FeedCandidatesResponse;
    expect(body.candidates).toHaveLength(1);
    const [candidate] = body.candidates;
    expect(candidate.recipeSource).toBe('score');
    expect(candidate.preview?.[0]).toBe('冬季休業のお知らせ & 窓口の受付時間について');
    // 登録はまだしない
    expect(await selectFeedById(env.DB, 1)).toBeNull();

    // 候補の定義をそのまま送り返すと、その定義で読むフィードとして登録される
    const created = await apiSend('POST', '/api/feeds', {
      url: candidate.url,
      recipe: candidate.recipe,
      recipeSource: candidate.recipeSource,
    });
    expect(created.status).toBe(201);
    const { feed, entries } = (await created.json()) as CreateFeedResponse;
    expect(feed.recipeSource).toBe('score');
    expect(entries.map((entry) => entry.title)).toContain('秋の展示会に出展します');
  });

  it('推定しようとしたページが robots.txt で禁じられていたら、その理由を返す', async () => {
    stubFetch({
      'https://www.example.co.jp/news/': { body: newsListHtml, type: HTML },
      'https://www.example.co.jp/robots.txt': {
        body: 'User-agent: *\nDisallow: /news/',
        type: 'text/plain',
      },
    });
    const response = await apiSend('POST', '/api/feeds', {
      url: 'https://www.example.co.jp/news/',
    });
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).toContain('robots.txt');
  });

  it('壊れた取得定義は 400', async () => {
    const response = await apiSend('POST', '/api/feeds', {
      url: 'https://www.example.co.jp/news/',
      recipe: { version: 1 },
    });
    expect(response.status).toBe(400);
  });

  it('取得そのものに失敗したら 502', async () => {
    stubFetch({});
    const response = await apiSend('POST', '/api/feeds', { url: 'https://blog.example.com/' });
    expect(response.status).toBe(502);
  });

  it('購読済みの URL は 409', async () => {
    await seedFeed(env.DB, 'https://blog.example.com/feed.xml');
    stubFetch({ 'https://blog.example.com/feed.xml': { body: FEED_XML, type: XML } });

    const response = await apiSend('POST', '/api/feeds', {
      url: 'https://blog.example.com/feed.xml',
    });
    expect(response.status).toBe(409);
  });

  it('URL とレートを検証する', async () => {
    expect((await apiSend('POST', '/api/feeds', {})).status).toBe(400);
    expect((await apiSend('POST', '/api/feeds', { url: '   ' })).status).toBe(400);
    // file: や data: を取りに行かせない
    expect((await apiSend('POST', '/api/feeds', { url: 'file:///etc/passwd' })).status).toBe(400);
    expect(
      (await apiSend('POST', '/api/feeds', { url: 'https://a.example.com/', rate: 9 })).status,
    ).toBe(400);
  });
});

describe('PATCH /api/feeds/:id', () => {
  it('指定した項目だけを更新する', async () => {
    const id = await seedFeed(env.DB, 'https://patch.example.com/feed', {
      title: 'もとの名前',
      rate: 3,
    });

    const response = await apiSend('PATCH', `/api/feeds/${id}`, { rate: 5, folder: 'tech' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as FeedResponse;
    expect(body.feed).toMatchObject({ rate: 5, folder: 'tech', title: 'もとの名前' });
  });

  it('無効化を解除したら次の取得対象に戻す', async () => {
    const id = await seedFeed(env.DB, 'https://revive.example.com/feed', {
      disabled: 1,
      consecutiveFailures: 21,
      nextFetchAt: 4_000_000_000,
    });

    await apiSend('PATCH', `/api/feeds/${id}`, { disabled: false });
    const row = await getFeedRow(env.DB, id);
    expect(row).toMatchObject({ disabled: 0, consecutive_failures: 0, next_fetch_at: 0 });
  });

  it('存在しない id は 404、範囲外のレートは 400', async () => {
    expect((await apiSend('PATCH', '/api/feeds/999999', { rate: 1 })).status).toBe(404);

    const id = await seedFeed(env.DB, 'https://bad.example.com/feed');
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { rate: 0 })).status).toBe(400);
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { title: '' })).status).toBe(400);
  });
});

/**
 * NSFW の印（issue #23）。隠すのは画面側なので、サーバで見るのは印が保存されて
 * 配られることと、ピンに写した印が追随することだけ。
 */
describe('PATCH /api/feeds/:id の nsfw', () => {
  it('既定は false で、付けた印はそのまま配られる', async () => {
    const id = await seedFeed(env.DB, 'https://nsfw.example.com/feed');
    expect((await selectFeedById(env.DB, id))?.nsfw).toBe(false);

    const response = await apiSend('PATCH', `/api/feeds/${id}`, { nsfw: true });
    expect(((await response.json()) as FeedResponse).feed.nsfw).toBe(true);

    // 他の項目だけを変えても外れない
    await apiSend('PATCH', `/api/feeds/${id}`, { rate: 5 });
    expect((await selectFeedById(env.DB, id))?.nsfw).toBe(true);
  });

  it('そのフィードの記事に立てたピンにも印を写し、外せば戻す', async () => {
    const id = await seedFeed(env.DB, 'https://nsfw-pin.example.com/feed');
    const other = await seedFeed(env.DB, 'https://sfw-pin.example.com/feed');
    const entryId = await seedEntry(env.DB, id);
    const otherEntryId = await seedEntry(env.DB, other);
    await seedPin(env.DB, 'https://nsfw-pin.example.com/1', 'ピン', entryId);
    await seedPin(env.DB, 'https://sfw-pin.example.com/1', 'ピン', otherEntryId);

    const nsfwOf = async (): Promise<Record<string, boolean>> => {
      const { pins } = await apiJson<BootstrapResponse>('/api/bootstrap');
      return Object.fromEntries(pins.map((pin) => [pin.url, pin.nsfw]));
    };

    await apiSend('PATCH', `/api/feeds/${id}`, { nsfw: true });
    expect(await nsfwOf()).toMatchObject({
      'https://nsfw-pin.example.com/1': true,
      'https://sfw-pin.example.com/1': false,
    });

    await apiSend('PATCH', `/api/feeds/${id}`, { nsfw: false });
    expect(await nsfwOf()).toMatchObject({ 'https://nsfw-pin.example.com/1': false });
  });

  it('真偽値以外は 400', async () => {
    const id = await seedFeed(env.DB, 'https://nsfw-bad.example.com/feed');
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { nsfw: 1 })).status).toBe(400);
  });
});

describe('PATCH /api/feeds/:id の translate（issue #42）', () => {
  it('訳文は記事に添えて配り、訳すのをやめたら捨てて原文に戻す', async () => {
    const feedId = await seedFeed(env.DB, 'https://en.example.com/feed');
    const entryId = await seedEntry(env.DB, feedId, { title: 'Hello', body: '<p>World</p>' });
    await env.DB.prepare(
      `UPDATE entries SET translated_title = '訳題', translated_body = '<p>訳文</p>' WHERE id = ?`,
    )
      .bind(entryId)
      .run();
    await apiSend('PATCH', `/api/feeds/${feedId}`, { translate: true });

    const before = await apiJson<BootstrapResponse>('/api/bootstrap');
    const entry = before.entries.find((e) => e.id === entryId);
    expect(entry?.title).toBe('Hello');
    expect(entry?.translation).toEqual({ title: '訳題', body: '<p>訳文</p>' });
    expect(before.feeds.find((f) => f.id === feedId)?.translate).toBe(true);

    await apiSend('PATCH', `/api/feeds/${feedId}`, { translate: false });
    const after = await apiJson<BootstrapResponse>('/api/bootstrap');
    expect(after.entries.find((e) => e.id === entryId)?.translation).toBeUndefined();
    const [row] = await getEntryRows(env.DB, feedId);
    expect(row.translated_body).toBeNull();
    expect(row.body_updated_at).not.toBeNull();
  });
});

describe('PATCH /api/feeds/:id の digest（issue #51）', () => {
  const CARD = {
    kind: 'howto',
    topics: ['Lambda'],
    tldr: '試した。',
    takeaway: '動いた。',
    chars: 120,
    codeBlocks: 1,
    images: 0,
  };

  it('カードは記事に添えて配り、作るのをやめたら捨てる。勧めも止める', async () => {
    const feedId = await seedFeed(env.DB, 'https://digest.example.com/feed');
    const entryId = await seedEntry(env.DB, feedId);
    const noted = await seedEntry(env.DB, feedId);
    await env.DB.batch([
      env.DB.prepare('UPDATE entries SET digest = ? WHERE id = ?').bind(
        JSON.stringify(CARD),
        entryId,
      ),
      // 作らないと決めた印は配らない
      env.DB.prepare(`UPDATE entries SET digest = '' WHERE id = ?`).bind(noted),
      env.DB.prepare('UPDATE feeds SET digest_suggested = 1 WHERE id = ?').bind(feedId),
    ]);

    const on = await apiSend('PATCH', `/api/feeds/${feedId}`, { digest: true });
    expect(((await on.json()) as FeedResponse).feed).toMatchObject({
      digest: true,
      digestSuggested: false,
    });
    const before = await apiJson<BootstrapResponse>('/api/bootstrap');
    expect(before.entries.find((e) => e.id === entryId)?.digest).toEqual(CARD);
    expect(before.entries.find((e) => e.id === noted)?.digest).toBeUndefined();

    await apiSend('PATCH', `/api/feeds/${feedId}`, { digest: false });
    const after = await apiJson<BootstrapResponse>('/api/bootstrap');
    expect(after.entries.find((e) => e.id === entryId)?.digest).toBeUndefined();
    const rows = await getEntryRows(env.DB, feedId);
    expect(rows.map((row) => row.digest)).toEqual([null, null]);
    // カードの付いていた記事だけ、他の端末にも届け直す
    expect(rows.map((row) => row.body_updated_at !== null)).toEqual([true, false]);
  });

  it('全文が入ったら作り直し、全文取得を切って要約に戻ったときも作り直す', async () => {
    const feedId = await seedFeed(env.DB, 'https://digest-full.example.com/feed', {
      digest: 1,
      fullText: 1,
    });
    const entryId = await seedEntry(env.DB, feedId);
    const card = JSON.stringify(CARD);
    await env.DB.prepare('UPDATE entries SET digest = ? WHERE id = ?').bind(card, entryId).run();

    // 採らなかった印ではカードは残る
    await updateFullBodies(env.DB, [{ id: entryId, fullBody: '' }]);
    expect((await getEntryRows(env.DB, feedId))[0].digest).toBe(card);
    await updateFullBodies(env.DB, [{ id: entryId, fullBody: '<p>全文</p>' }]);
    expect((await getEntryRows(env.DB, feedId))[0].digest).toBeNull();

    await env.DB.prepare('UPDATE entries SET digest = ? WHERE id = ?').bind(card, entryId).run();
    await apiSend('PATCH', `/api/feeds/${feedId}`, { fullText: false });
    expect((await getEntryRows(env.DB, feedId))[0].digest).toBeNull();
  });

  it('真偽値以外は 400', async () => {
    const id = await seedFeed(env.DB, 'https://digest-bad.example.com/feed');
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { digest: 'yes' })).status).toBe(400);
  });
});

describe('PATCH /api/feeds/:id の view（issue #52）', () => {
  it('既定は entries。一覧モードを選ぶと、要約カードと共にしている勧めも止める', async () => {
    const feedId = await seedFeed(env.DB, 'https://view.example.com/feed');
    await env.DB.prepare('UPDATE feeds SET digest_suggested = 1 WHERE id = ?').bind(feedId).run();
    const before = await apiJson<BootstrapResponse>('/api/bootstrap');
    expect(before.feeds.find((feed) => feed.id === feedId)).toMatchObject({
      view: 'entries',
      digestSuggested: true,
    });

    const res = await apiSend('PATCH', `/api/feeds/${feedId}`, { view: 'list' });
    expect(((await res.json()) as FeedResponse).feed).toMatchObject({
      view: 'list',
      digest: false,
      digestSuggested: false,
    });
    expect((await getFeedRow(env.DB, feedId)).digest_suggested).toBe(2);
  });

  it('entries / list 以外は 400', async () => {
    const id = await seedFeed(env.DB, 'https://view-bad.example.com/feed');
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { view: 'grid' })).status).toBe(400);
  });
});

describe('PATCH /api/feeds/:id の transcribe（issue #46）', () => {
  it('入れ切りで勧めを止め、切っても済んだ要約は残す', async () => {
    const feedId = await seedFeed(env.DB, 'https://podcast.example.com/feed');
    const entryId = await seedEntry(env.DB, feedId, { audioUrl: 'https://cdn.example.com/1.mp3' });
    await seedTranscript(env.DB, entryId, 'done', { overview: '要約', sections: [] });
    await env.DB.prepare('UPDATE feeds SET transcribe_suggested = 1 WHERE id = ?')
      .bind(feedId)
      .run();

    const on = await apiSend('PATCH', `/api/feeds/${feedId}`, { transcribe: true });
    expect(((await on.json()) as FeedResponse).feed).toMatchObject({
      transcribe: true,
      transcribeSuggested: false,
    });

    await apiSend('PATCH', `/api/feeds/${feedId}`, { transcribe: false });
    const after = await apiJson<BootstrapResponse>('/api/bootstrap');
    expect(after.entries.find((e) => e.id === entryId)?.audio?.summary?.overview).toBe('要約');
    expect((await getFeedRow(env.DB, feedId)).transcribe_suggested).toBe(2);
  });

  it('入れ直すと、諦めていた文字起こしをやり直す', async () => {
    const feedId = await seedFeed(env.DB, 'https://podcast-retry.example.com/feed');
    const entryId = await seedEntry(env.DB, feedId, { audioUrl: 'https://cdn.example.com/2.mp3' });
    await seedTranscript(env.DB, entryId, 'failed');

    await apiSend('PATCH', `/api/feeds/${feedId}`, { transcribe: true });
    const after = await apiJson<BootstrapResponse>('/api/bootstrap');
    expect(after.entries.find((e) => e.id === entryId)?.audio?.transcript).toBe('running');
  });

  it('真偽値以外は 400', async () => {
    const id = await seedFeed(env.DB, 'https://podcast-bad.example.com/feed');
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { transcribe: 'yes' })).status).toBe(400);
  });
});

describe('DELETE /api/feeds/:id', () => {
  it('記事ごと消す', async () => {
    const id = await seedFeed(env.DB, 'https://gone.example.com/feed');
    stubFetch({ 'https://gone.example.com/feed': { body: FEED_XML, type: XML } });
    await apiSend('POST', `/api/feeds/${id}/fetch`);
    expect(await getEntryRows(env.DB, id)).toHaveLength(2);

    expect((await apiSend('DELETE', `/api/feeds/${id}`)).status).toBe(200);
    expect(await getEntryRows(env.DB, id)).toHaveLength(0);
    expect((await apiSend('DELETE', `/api/feeds/${id}`)).status).toBe(404);
  });
});

describe('POST /api/feeds/:id/fetch', () => {
  it('next_fetch_at を無視して取りに行き、増えた記事を返す', async () => {
    const id = await seedFeed(env.DB, 'https://manual.example.com/feed', {
      // 通常の cron ではまだ拾われない時刻
      nextFetchAt: 4_000_000_000,
    });
    stubFetch({ 'https://manual.example.com/feed': { body: FEED_XML, type: XML } });

    const response = await apiSend('POST', `/api/feeds/${id}/fetch`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as FetchFeedResponse;
    expect(body.entries.map((entry) => entry.title)).toEqual(['古い記事', '新しい記事']);
    expect(body.feed.unreadCount).toBe(2);

    // 2 回目は新着が無いので空。既にある記事を返さない
    const again = (await (
      await apiSend('POST', `/api/feeds/${id}/fetch`)
    ).json()) as FetchFeedResponse;
    expect(again.entries).toEqual([]);
  });

  it('存在しない id は 404', async () => {
    expect((await apiSend('POST', '/api/feeds/999999/fetch')).status).toBe(404);
  });
});

/**
 * 全文取得の設定（M7）。取得そのものは src/crawler/fulltext.test.ts で見ているので、
 * ここでは「設定を切ったときに元へ戻せること」だけを見る。
 */
describe('PATCH /api/feeds/:id の fullText', () => {
  it('切ると、取ってあった本文も捨ててフィードの配信内容に戻る', async () => {
    const id = await seedFeed(env.DB, 'https://full.example.com/feed', { fullText: 1 });
    const entryId = await seedEntry(env.DB, id, { body: '<p>要約</p>' });
    await env.DB.prepare('UPDATE entries SET full_body = ? WHERE id = ?')
      .bind('<p>記事ページから取った本文</p>', entryId)
      .run();

    const response = await apiSend('PATCH', `/api/feeds/${id}`, { fullText: false });
    expect(response.status).toBe(200);

    // 読み出しは COALESCE なので、捨てないと切っても差し替わったままになる。
    // 抽出が本文でないものを掴んでいたときの戻し道が要る
    expect((await getEntryRows(env.DB, id))[0].full_body).toBeNull();
  });

  it('切ると、全文が入っていた記事にだけ本文の変更時刻を刻む（他の端末へ届け直す）', async () => {
    const id = await seedFeed(env.DB, 'https://full.example.com/feed5', { fullText: 1 });
    const filled = await seedEntry(env.DB, id, { body: '<p>要約</p>' });
    const rejected = await seedEntry(env.DB, id, { body: '<p>要約</p>' });
    const untouched = await seedEntry(env.DB, id, { body: '<p>要約</p>' });
    await env.DB.batch([
      env.DB.prepare('UPDATE entries SET full_body = ? WHERE id = ?').bind('<p>全文</p>', filled),
      env.DB.prepare(`UPDATE entries SET full_body = '' WHERE id = ?`).bind(rejected),
    ]);

    await apiSend('PATCH', `/api/feeds/${id}`, { fullText: false });

    // 読み出しが変わるのは全文が入っていた記事だけ。'' の印と未取得は要約のまま
    const rows = new Map((await getEntryRows(env.DB, id)).map((row) => [row.id, row]));
    expect(rows.get(filled)?.body_updated_at).toBeGreaterThan(0);
    expect(rows.get(rejected)?.body_updated_at).toBeNull();
    expect(rows.get(untouched)?.body_updated_at).toBeNull();
  });

  it('切ると、本文の位置も忘れる（入れ直しがやり直しになる）', async () => {
    const id = await seedFeed(env.DB, 'https://full.example.com/feed4', {
      fullText: 1,
      fullTextSelector: 'article.wrong',
    });

    await apiSend('PATCH', `/api/feeds/${id}`, { fullText: false });

    // 覚えたままだと、入れ直しても同じセレクタをそのまま使う
    const row = await getFeedRow(env.DB, id);
    expect(row.full_text_selector).toBeNull();
    expect(row.full_text_source).toBeNull();
  });

  it('ユーザが決めたら、次のクロールで勧めが復活しない', async () => {
    const id = await seedFeed(env.DB, 'https://full.example.com/feed2');
    await apiSend('PATCH', `/api/feeds/${id}`, { fullText: false });

    // クロールが「要約しか配信していない」と判定しても、断った後なので勧め直さない
    await markFullTextSuggested(env.DB, id);

    const feed = await selectFeedById(env.DB, id);
    expect(feed?.fullTextSuggested).toBe(false);
  });

  it('真偽値以外は 400', async () => {
    const id = await seedFeed(env.DB, 'https://full.example.com/feed3');
    expect((await apiSend('PATCH', `/api/feeds/${id}`, { fullText: 'yes' })).status).toBe(400);
  });
});
