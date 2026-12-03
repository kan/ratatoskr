import type {
  AiUsageResponse,
  ApiErrorBody,
  BootstrapResponse,
  CreateFeedRequest,
  CreateFeedResponse,
  EntriesResponse,
  FeedCandidatesResponse,
  FeedResponse,
  FetchFeedResponse,
  CreatePinRequest,
  OpmlImportResponse,
  PinResponse,
  ReadMark,
  ReadRequest,
  ReadingEvent,
  ReadingEventsRequest,
  ReadResponse,
  SyncResponse,
  TranscriptResponse,
  UpdateFeedRequest,
} from '@shared/types';

/**
 * 型付き API クライアント。
 *
 * 本番は Worker と同一オリジンなので常に相対パスで叩く（開発時は Vite の proxy が
 * wrangler dev に渡す）。認証は Cloudflare Access の cookie が自動で付くので、ここでは
 * 何もしない。
 */

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Access のセッションが切れたときに投げるエラーの code。
 *
 * サーバは 401 を返さない。**Access が横取りして、別オリジンのログイン画面への
 * リダイレクトを返す。** 既定の `redirect: 'follow'` だと飛び先が CORS で弾かれ、
 * `TypeError: Failed to fetch` になる。繋がらないのかログインが切れたのかを
 * 呼び出し側から見分けられないので、`redirect: 'manual'` で受け止める
 * （リダイレクトは追わずに `type: 'opaqueredirect'` として手元に返る）。
 */
export const SESSION_EXPIRED = 'session_expired';

let signedOutHandler: (() => void) | null = null;

/**
 * セッション切れに気付いたときの後始末を登録する。
 *
 * **判定はここ 1 箇所。** 定期同期だけでなく、既読の送信も購読の追加も同じ
 * リダイレクトに当たる。呼び出し側ごとに書くと、拾い漏れた経路だけが
 * 「黙って失敗し続ける」状態に戻る。
 */
export function onSessionExpired(handler: () => void): void {
  signedOutHandler = handler;
}

function checkSignedOut(response: Response): void {
  if (response.type !== 'opaqueredirect') return;
  signedOutHandler?.();
  throw new ApiError(SESSION_EXPIRED, 'ログインし直す必要がある', response.status);
}

type QueryParams = Record<string, string | number | boolean | undefined>;

async function get<T>(path: string, params: QueryParams = {}): Promise<T> {
  const query = new URLSearchParams();
  // 未指定のパラメータは送らない（サーバ側の既定値に任せる）
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const suffix = query.size > 0 ? `?${query}` : '';

  const response = await fetch(`/api${path}${suffix}`, {
    headers: { accept: 'application/json' },
    // Access の cookie を載せる
    credentials: 'same-origin',
    redirect: 'manual',
  });

  checkSignedOut(response);
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

async function toApiError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as ApiErrorBody;
    return new ApiError(body.error.code, body.error.message, response.status);
  } catch {
    // エラー応答が JSON とは限らない（Access のログイン画面など）
    return new ApiError('unexpected_response', `HTTP ${response.status}`, response.status);
  }
}

export type BootstrapParams = {
  feeds?: number;
  entriesPerFeed?: number;
};

export function getBootstrap(params: BootstrapParams = {}): Promise<BootstrapResponse> {
  return get<BootstrapResponse>('/bootstrap', params);
}

export type SyncParams = {
  /** 手元が持つ最大 entry id。これより新しい記事だけが返る */
  entryCursor: number;
  /** 前回同期した時刻（Unix 秒） */
  since: number;
};

/**
 * 複数端末間の差分同期（docs/API.md）。起動後の定期ポーリングと、
 * タブがフォアグラウンドに戻ったときに叩く
 */
export function getSync(params: SyncParams): Promise<SyncResponse> {
  return get<SyncResponse>('/sync', params);
}

export type EntriesParams = {
  sinceId?: number;
  feedId?: number;
  unreadOnly?: boolean;
  limit?: number;
};

export function getEntries(params: EntriesParams = {}): Promise<EntriesResponse> {
  return get<EntriesResponse>('/entries', params);
}

/**
 * Podcast のエピソードの文字起こし（issue #46）。全文は重いので記事には載っておらず、
 * 開いたときにだけ取る
 */
export function getTranscript(entryId: number): Promise<TranscriptResponse> {
  return get<TranscriptResponse>(`/entries/${entryId}/transcript`);
}

/** Workers AI の直近 7 日の使用量（issue #51）。購読管理画面が開いたときにだけ取る */
export function getAiUsage(): Promise<AiUsageResponse> {
  return get<AiUsageResponse>('/ai-usage');
}

/**
 * 書き込み。全て冪等なので、失敗したら同じものをそのまま再送してよい（DESIGN.md §6）。
 *
 * keepalive を付けると、タブが閉じられた後もブラウザが送信を続けてくれる。
 * outbox の吐き出しは離脱時に走ることがあるので既定で付ける。
 */
async function send<T>(
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  // FormData は境界文字列込みの Content-Type をブラウザに決めさせる。自分で付けない
  const isForm = body instanceof FormData;
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined || isForm ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    credentials: 'same-origin',
    redirect: 'manual',
    // 離脱時にも送り切るための keepalive。ただしボディは 64KB までなので、
    // OPML のような大きい本文には付けない
    keepalive: !isForm,
  });

  checkSignedOut(response);
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

/** 既読ウォーターマークをまとめて送る */
export function postRead(marks: ReadMark[]): Promise<ReadResponse> {
  const body: ReadRequest = { marks };
  return send<ReadResponse>('POST', '/read', body);
}

/** 読み方のデータをまとめて送る（issue #43） */
export function postEvents(events: ReadingEvent[]): Promise<{ accepted: number }> {
  const body: ReadingEventsRequest = { events };
  return send<{ accepted: number }>('POST', '/events', body);
}

/** 個別の記事を未読に戻す / 戻したものを既読にする */
export function sendEntryUnread(entryId: number, unread: boolean): Promise<ReadResponse> {
  const path = `/entries/${entryId}/unread`;
  return unread ? send<ReadResponse>('POST', path) : send<ReadResponse>('DELETE', path);
}

/**
 * ページ破棄の直前に既読を送る。fetch は破棄と競合して取り消されることがあるので、
 * ブラウザに送信を委ねられる sendBeacon を使う。
 *
 * 応答は読めない。届いたかどうかは分からないので、キューからは消さずに次回の起動で
 * 再送する（冪等なので二重に届いても害が無い）。
 */
export function beaconRead(marks: ReadMark[]): boolean {
  if (typeof navigator.sendBeacon !== 'function') return false;
  const body: ReadRequest = { marks };
  // Content-Type は Blob の type がそのまま載る
  const blob = new Blob([JSON.stringify(body)], { type: 'application/json' });
  return navigator.sendBeacon('/api/read', blob);
}

/**
 * 購読の追加。フィードの検出も初回クロールもサーバ側でしかできないので、
 * ここだけは応答を待つ（購読管理画面は普通のフォーム UI。docs/ROADMAP.md M5）。
 *
 * フィードが複数見つかった場合はサーバが 300 を返す。エラーではなく
 * 「どれにするか決まらなかった」なので、候補を添えて呼び出し側に返す。
 */
export type CreateFeedResult =
  | { kind: 'created'; body: CreateFeedResponse }
  | {
      kind: 'candidates';
      candidates: FeedCandidatesResponse['candidates'];
      /** 候補を見つけたページ。貼った URL と違うことがある（上の階層まで遡るため） */
      foundAt: string;
    };

export async function createFeed(params: CreateFeedRequest): Promise<CreateFeedResult> {
  const response = await fetch('/api/feeds', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(params),
    credentials: 'same-origin',
    redirect: 'manual',
  });

  checkSignedOut(response);
  if (response.status === 300) {
    const body = (await response.json()) as FeedCandidatesResponse;
    return { kind: 'candidates', candidates: body.candidates, foundAt: body.foundAt };
  }
  if (!response.ok) throw await toApiError(response);
  return { kind: 'created', body: (await response.json()) as CreateFeedResponse };
}

export function updateFeed(id: number, params: UpdateFeedRequest): Promise<FeedResponse> {
  return send<FeedResponse>('PATCH', `/feeds/${id}`, params);
}

export function deleteFeed(id: number): Promise<{ deleted: number }> {
  return send<{ deleted: number }>('DELETE', `/feeds/${id}`);
}

/** 手動更新（r キー）。next_fetch_at を無視して取りに行く */
export function refetchFeed(id: number): Promise<FetchFeedResponse> {
  return send<FetchFeedResponse>('POST', `/feeds/${id}/fetch`);
}

export function importOpml(file: File): Promise<OpmlImportResponse> {
  const form = new FormData();
  form.set('file', file);
  return send<OpmlImportResponse>('POST', '/opml', form);
}

/** ピンの追加。同じ URL への重複はサーバが吸収する（冪等） */
export function postPin(params: CreatePinRequest): Promise<PinResponse> {
  return send<PinResponse>('POST', '/pins', params);
}

/** ピンの削除。既に消えていてもサーバは成功を返す（再送で詰まらせないため） */
export function deletePin(id: number): Promise<{ deleted: number | null }> {
  return send<{ deleted: number | null }>('DELETE', `/pins/${id}`);
}
