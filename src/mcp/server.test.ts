import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../lib/hash';
import { apiRaw } from '../test/request';
import { seedEntry, seedFeed } from '../test/seed';
import { handleMcp } from './server';

const TOKEN = 'test-token-0123456789';
// 本番相当のホスト名。localhost でなければ開発用のバイパスは効かない
const ORIGIN = 'https://reader.example.com';

interface RpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function mcpEnv() {
  return { DB: env.DB, MCP_TOKEN_SHA256: await sha256Hex(TOKEN), ACCESS_DEV_BYPASS: 'true' };
}

async function post(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return handleMcp(
    new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    await mcpEnv(),
  );
}

async function rpc(method: string, params: unknown = {}): Promise<RpcResponse> {
  const response = await post({ jsonrpc: '2.0', id: 1, method, params });
  expect(response.status).toBe(200);
  return (await response.json()) as RpcResponse;
}

/** ツールを呼び、text の JSON を読んで返す。isError なら本文の文字列を投げる */
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { result } = await rpc('tools/call', { name, arguments: args });
  if (result === undefined) throw new Error('result が無い');
  const text = (result.content as { text: string }[])[0].text;
  if (result.isError === true) throw new Error(text);
  return JSON.parse(text) as T;
}

describe('認証', () => {
  it('トークンが無ければ 401', async () => {
    const response = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: '' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('トークンが違えば 401', async () => {
    const response = await post(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { authorization: 'Bearer wrong' },
    );
    expect(response.status).toBe(401);
  });

  it('MCP_TOKEN_SHA256 が空なら、どのトークンでも 401（本番のホスト名ではバイパスも効かない）', async () => {
    const response = await apiRaw('POST', '/mcp', {
      origin: ORIGIN,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(response.status).toBe(401);
  });

  it('開発サーバ（localhost）ではバイパスが効く', async () => {
    const response = await apiRaw('POST', '/mcp', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(response.status).toBe(200);
  });

  it('別のオリジンのブラウザからの要求は断る', async () => {
    const response = await post(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { origin: 'https://evil.example.com' },
    );
    expect(response.status).toBe(403);
  });
});

describe('プロトコル', () => {
  it('initialize は求められた版で応じ、tools の能力を返す', async () => {
    const { result } = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    expect(result?.protocolVersion).toBe('2025-06-18');
    expect(result?.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it('知らない版を求められたら、応じられる最新の版を返す', async () => {
    const { result } = await rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(result?.protocolVersion).toBe('2025-11-25');
  });

  it('通知には 202 を返す', async () => {
    const response = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(response.status).toBe(202);
  });

  it('GET は 405', async () => {
    const response = await handleMcp(
      new Request(`${ORIGIN}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } }),
      await mcpEnv(),
    );
    expect(response.status).toBe(405);
  });

  it('tools/list は読み取り専用のツールだけを返す', async () => {
    const { result } = await rpc('tools/list');
    const tools = result?.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    expect(tools.map((tool) => tool.name)).toEqual([
      'list_feeds',
      'list_recent_articles',
      'search_articles',
      'get_article',
    ]);
    expect(tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);
  });

  it('未知のメソッドとツールは JSON-RPC のエラー', async () => {
    expect((await rpc('resources/list')).error?.code).toBe(-32601);
    expect((await rpc('tools/call', { name: 'mark_read' })).error?.code).toBe(-32602);
  });

  it('引数の誤りはツールの失敗（isError）として返す', async () => {
    const { result } = await rpc('tools/call', {
      name: 'list_recent_articles',
      arguments: { since: 'yesterday' },
    });
    expect(result?.isError).toBe(true);
  });
});

interface ArticleMeta {
  article_id: number;
  feed_id: number;
  feed_name: string;
  title: string;
  source_url: string | null;
  published_at: string | null;
  fetched_at: string;
  updated_at: string | null;
}

interface ArticleList {
  articles: (ArticleMeta & { snippet?: string })[];
  next_cursor: string | null;
}

const DAY = 86_400;
// 2026-12-01T00:00:00Z
const BASE = 1_796_083_200;

describe('list_recent_articles', () => {
  it('取り込んだ時刻で絞り、cursor で最後まで辿れる', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed', { title: 'ミリオン' });
    await seedEntry(env.DB, feedId, { storedAt: BASE - DAY, title: '範囲外' });
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await seedEntry(env.DB, feedId, { storedAt: BASE + i * 60, title: `記事 ${i}` }));
    }

    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: ArticleList = await call<ArticleList>('list_recent_articles', {
        since: '2026-12-01T00:00:00Z',
        limit: 2,
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.articles.map((article) => article.article_id));
      cursor = page.next_cursor;
    } while (cursor !== null);

    expect(seen).toEqual(ids);
  });

  it('メタデータを ISO 8601 で返す', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed', { title: 'ミリオン' });
    const id = await seedEntry(env.DB, feedId, {
      url: 'https://example.com/news/1',
      title: 'お知らせ',
      publishedAt: BASE - 3600,
      storedAt: BASE,
    });

    const page = await call<ArticleList>('list_recent_articles', { since: '2026-12-01' });
    expect(page.articles).toEqual([
      {
        article_id: id,
        feed_id: feedId,
        feed_name: 'ミリオン',
        title: 'お知らせ',
        source_url: 'https://example.com/news/1',
        published_at: '2026-11-30T23:00:00Z',
        fetched_at: '2026-12-01T00:00:00Z',
        updated_at: null,
      },
    ]);
  });

  it('until と feed_ids で絞る', async () => {
    const a = await seedFeed(env.DB, 'https://a.example.com/feed');
    const b = await seedFeed(env.DB, 'https://b.example.com/feed');
    const inA = await seedEntry(env.DB, a, { storedAt: BASE });
    await seedEntry(env.DB, b, { storedAt: BASE });
    await seedEntry(env.DB, a, { storedAt: BASE + DAY });

    const page = await call<ArticleList>('list_recent_articles', {
      since: '2026-12-01',
      until: '2026-12-02',
      feed_ids: [a],
    });
    expect(page.articles.map((article) => article.article_id)).toEqual([inA]);
  });
});

describe('search_articles', () => {
  it('タイトルと本文の両方に当て、全ての語を含む記事を新しい順に返す', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const inTitle = await seedEntry(env.DB, feedId, {
      title: '幕張公演 申込のお知らせ',
      body: '<p>詳細は後日</p>',
    });
    const inBody = await seedEntry(env.DB, feedId, {
      title: 'お知らせ',
      body: '<p>幕張公演の<strong>申込</strong>期間は 12/20 まで</p>',
    });
    await seedEntry(env.DB, feedId, { title: '幕張公演', body: '<p>グッズ</p>' });

    const page = await call<ArticleList>('search_articles', { query: '幕張公演 申込' });
    expect(page.articles.map((article) => article.article_id)).toEqual([inBody, inTitle]);
    expect(page.articles[0].snippet).toContain('**申込**期間は 12/20 まで');
  });

  it('% と _ を文字どおりに扱う', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    await seedEntry(env.DB, feedId, { title: '100 円' });
    const hit = await seedEntry(env.DB, feedId, { title: '100% 還元' });

    const page = await call<ArticleList>('search_articles', { query: '100%' });
    expect(page.articles.map((article) => article.article_id)).toEqual([hit]);
  });

  it('本文では実体参照になっている文字（& < >）も当たる', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const hit = await seedEntry(env.DB, feedId, {
      title: 'お知らせ',
      body: '<p>AT&amp;T と &lt;b&gt;</p>',
    });

    for (const query of ['AT&T', '<b>']) {
      const page = await call<ArticleList>('search_articles', { query });
      expect(page.articles.map((article) => article.article_id)).toEqual([hit]);
    }
  });

  it('語と feed_ids を上限まで渡しても、D1 のバインド数の上限に当たらない', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const hit = await seedEntry(env.DB, feedId, { title: 'a b c d e', storedAt: BASE });
    const feedIds = [feedId, ...Array.from({ length: 99 }, (_, i) => 1_000_000 + i)];

    const page = await call<ArticleList>('search_articles', {
      query: 'a b c d e',
      since: '2026-12-01',
      until: '2026-12-02',
      feed_ids: feedIds,
      cursor: '999999',
    });
    expect(page.articles.map((article) => article.article_id)).toEqual([hit]);

    const recent = await call<ArticleList>('list_recent_articles', {
      since: '2026-12-01',
      until: '2026-12-02',
      feed_ids: feedIds,
    });
    expect(recent.articles.map((article) => article.article_id)).toEqual([hit]);
  });

  it('cursor で古い方へ辿れる', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const ids = [];
    for (let i = 0; i < 3; i += 1)
      ids.push(await seedEntry(env.DB, feedId, { title: `検索 ${i}` }));

    const first = await call<ArticleList>('search_articles', { query: '検索', limit: 2 });
    expect(first.next_cursor).not.toBeNull();
    const second = await call<ArticleList>('search_articles', {
      query: '検索',
      limit: 2,
      cursor: first.next_cursor,
    });
    expect([...first.articles, ...second.articles].map((article) => article.article_id)).toEqual(
      ids.reverse(),
    );
    expect(second.next_cursor).toBeNull();
  });
});

interface Article extends ArticleMeta {
  content_hash: string;
  total_chars: number;
  offset: number;
  truncated: boolean;
  next_offset: number | null;
  body: string;
  links: { text: string; url: string }[];
}

describe('get_article', () => {
  it('id で引き、全文を Markdown とリンクの一覧で返す', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const body = '<p>申込は<a href="https://example.com/ticket">こちら</a></p>';
    const id = await seedEntry(env.DB, feedId, { body });

    const article = await call<Article>('get_article', { article_id: id });
    expect(article.body).toBe('申込は[こちら](https://example.com/ticket)');
    expect(article.links).toEqual([{ text: 'こちら', url: 'https://example.com/ticket' }]);
    expect(article.truncated).toBe(false);
    expect(article.content_hash).toBe(await sha256Hex(body));
  });

  it('全文取得した本文があればそちらを返す', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const id = await seedEntry(env.DB, feedId, { body: '<p>要約</p>' });
    await env.DB.prepare('UPDATE entries SET full_body = ?, body_updated_at = ? WHERE id = ?')
      .bind('<p>全文</p>', BASE, id)
      .run();

    const article = await call<Article>('get_article', { article_id: id });
    expect(article.body).toBe('全文');
    expect(article.updated_at).toBe('2026-12-01T00:00:00Z');
  });

  it('source_url で引く。末尾のスラッシュの違いは吸収する', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const id = await seedEntry(env.DB, feedId, { url: 'https://example.com/news/1/' });

    const article = await call<Article>('get_article', {
      source_url: 'https://example.com/news/1#top',
    });
    expect(article.article_id).toBe(id);
  });

  it('切り詰めたときは truncated と総文字数を返し、続きを offset で読める', async () => {
    const feedId = await seedFeed(env.DB, 'https://example.com/feed');
    const id = await seedEntry(env.DB, feedId, { body: `<p>${'あ'.repeat(1500)}</p>` });

    const first = await call<Article>('get_article', { article_id: id, max_chars: 1000 });
    expect(first).toMatchObject({ total_chars: 1500, truncated: true, next_offset: 1000 });
    expect([...first.body]).toHaveLength(1000);

    const rest = await call<Article>('get_article', {
      article_id: id,
      max_chars: 1000,
      offset: first.next_offset,
    });
    expect(rest).toMatchObject({ truncated: false, next_offset: null });
    expect([...rest.body]).toHaveLength(500);
  });

  it('見つからない記事と、引数の誤りは isError', async () => {
    await expect(call('get_article', { article_id: 999_999 })).rejects.toThrow('見つからない');
    await expect(call('get_article', {})).rejects.toThrow('どちらか一方');
    await expect(
      call('get_article', { article_id: 1, source_url: 'https://example.com/' }),
    ).rejects.toThrow('どちらか一方');
  });
});

describe('list_feeds', () => {
  it('フィードの一覧と取得の状態を返す', async () => {
    const id = await seedFeed(env.DB, 'https://example.com/feed', {
      title: 'シャニマス',
      siteUrl: 'https://example.com/',
    });
    const { feeds } = await call<{ feeds: unknown[] }>('list_feeds');
    expect(feeds).toEqual([
      {
        feed_id: id,
        name: 'シャニマス',
        feed_url: 'https://example.com/feed',
        site_url: 'https://example.com/',
        last_fetched_at: null,
        last_error: null,
        disabled: false,
      },
    ]);
  });
});
