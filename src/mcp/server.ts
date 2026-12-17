/**
 * 記事を読み取る MCP サーバ（issue #59）。Streamable HTTP の POST だけを受ける。
 *
 * **状態を持たない。** セッション（Mcp-Session-Id）も、サーバから送る SSE の流れも作らない。
 * ツールは読み取り専用で、1 回の要求に 1 回の応答を JSON で返せば足りる。公式の SDK を
 * 使わないのは、この範囲なら依存を増やすほどの量にならないため（issue #59 で決めた）。
 *
 * **認証は Cloudflare Access ではなく Bearer トークン。** 接続する側（Muse のカスタム
 * コネクタ）が Access の JWT を持てないため。Access の側で /mcp のパスを Bypass にし、
 * ここでトークンを確かめる（README「MCP」）。
 */

import { ensureMigrated } from '../db/migrate';
import { isDevBypass } from '../lib/auth';
import { errorMessage, json } from '../lib/errors';
import { sha256Hex } from '../lib/hash';
import { asObject, asString } from '../lib/json';
import { findTool, ToolInputError, toolDefinitions } from './tools';

export const MCP_PATH = '/mcp';

/**
 * 応じるプロトコルの版。新しい順。initialize で求められた版がこの中にあればそれを、
 * 無ければ先頭を返す（決まりでは、合わないと判断するのはクライアントの側）
 */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const SERVER_INFO = { name: 'ratatoskr', title: 'Ratatoskr', version: '1.0.0' };

const INSTRUCTIONS =
  'Ratatoskr（個人用 RSS リーダー）が取り込んだ記事を読む。週次の確認は list_recent_articles を' +
  'next_cursor が null になるまで辿り、全文は get_article で読む。出典には source_url を示す。' +
  '既読で 30 日を過ぎた記事は消えている。';

const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

/** Env のうち MCP が使う分。テストから最小の値を渡せるように切り出している */
export interface McpEnv {
  DB: D1Database;
  /** Bearer トークンの SHA-256（16 進）。空なら MCP は閉じている（全て 401） */
  MCP_TOKEN_SHA256: string;
  ACCESS_DEV_BYPASS?: string;
}

type JsonRpcId = string | number;

export async function handleMcp(request: Request, env: McpEnv): Promise<Response> {
  if (request.method !== 'POST') {
    // GET（サーバからの SSE）と DELETE（セッションの終了）は持たない。決まりどおり 405 を返す
    return new Response(null, { status: 405, headers: { allow: 'POST' } });
  }

  // DNS リバインディングを防ぐため、ブラウザから別のオリジンで来た要求を断る（MCP の決まり）。
  // サーバ間で呼ぶコネクタは Origin を付けない
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(request.url).origin) {
    return new Response(null, { status: 403 });
  }

  if (!(await authorized(request, env))) {
    return new Response(null, {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="ratatoskr"' },
    });
  }

  const version = request.headers.get('mcp-protocol-version');
  if (version !== null && !PROTOCOL_VERSIONS.includes(version)) {
    return rpcError(
      null,
      JSON_RPC_ERRORS.invalidRequest,
      `未対応のプロトコルの版: ${version}`,
      400,
    );
  }

  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return rpcError(null, JSON_RPC_ERRORS.parse, 'JSON として読めない', 400);
  }

  const object = asObject(message);
  if (object === null || object.jsonrpc !== '2.0') {
    // 配列（バッチ）も受けない。2025-06-18 の版で決まりから外れた
    return rpcError(null, JSON_RPC_ERRORS.invalidRequest, 'JSON-RPC 2.0 の要求ではない', 400);
  }

  const id = object.id;
  const method = asString(object.method);
  // 通知（id の無い要求）とクライアントからの応答は、受け取ったことだけを返す
  if (id === undefined || method === null) return new Response(null, { status: 202 });
  if (typeof id !== 'string' && typeof id !== 'number') {
    return rpcError(null, JSON_RPC_ERRORS.invalidRequest, 'id は文字列か数で指定する', 400);
  }

  try {
    return await dispatch(env, id, method, asObject(object.params) ?? {});
  } catch (err) {
    console.error('mcp の処理で想定外のエラー', method, errorMessage(err));
    return rpcError(id, JSON_RPC_ERRORS.internal, 'サーバ内部エラー');
  }
}

async function dispatch(
  env: McpEnv,
  id: JsonRpcId,
  method: string,
  params: Record<string, unknown>,
): Promise<Response> {
  switch (method) {
    case 'initialize': {
      const requested = asString(params.protocolVersion);
      const protocolVersion =
        requested !== null && PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: toolDefinitions() });
    case 'tools/call':
      return callTool(env, id, params);
    default:
      return rpcError(id, JSON_RPC_ERRORS.methodNotFound, `未対応のメソッド: ${method}`);
  }
}

async function callTool(
  env: McpEnv,
  id: JsonRpcId,
  params: Record<string, unknown>,
): Promise<Response> {
  const name = asString(params.name) ?? '';
  const handler = findTool(name);
  if (handler === null) {
    return rpcError(id, JSON_RPC_ERRORS.invalidParams, `未知のツール: ${name}`);
  }
  // arguments の省略は、引数無しとして扱う
  const args = params.arguments === undefined ? {} : asObject(params.arguments);
  if (args === null) {
    return rpcError(id, JSON_RPC_ERRORS.invalidParams, 'arguments はオブジェクトで指定する');
  }

  // スキーマを先にそろえる（src/db/migrate.ts）。/api と同じく、認証を通った要求でだけ当てる
  await ensureMigrated(env.DB);
  try {
    const result = await handler(env.DB, args);
    // 結果は JSON の文字列として text で返す。structuredContent は付けない。outputSchema を
    // 宣言していないので付けても検証には使われず、全文（最大 20 万字）が応答に 2 回載るだけになる
    return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
  } catch (err) {
    // 引数の誤りはツールの失敗として返す。呼ぶ側の LLM が読んで直せるようにする（MCP の決まり）
    if (err instanceof ToolInputError) {
      return rpcResult(id, { content: [{ type: 'text', text: err.message }], isError: true });
    }
    throw err;
  }
}

/**
 * Bearer トークンを確かめる。保存してあるのはトークンの SHA-256 だけで、送られてきた
 * トークンを同じくハッシュにして比べる（設定画面やビルドのログに平文を出さないため）。
 *
 * 開発サーバでは Access と同じバイパスを効かせる（localhost 宛の要求に限る。src/lib/auth.ts）
 */
async function authorized(request: Request, env: McpEnv): Promise<boolean> {
  if (isDevBypass(request, env)) return true;

  const expected = env.MCP_TOKEN_SHA256.trim().toLowerCase();
  if (expected === '') return false;
  if (!/^[0-9a-f]{64}$/u.test(expected)) {
    console.error('MCP_TOKEN_SHA256 が SHA-256 の 16 進（64 文字）になっていない');
    return false;
  }

  const header = request.headers.get('authorization') ?? '';
  const matched = /^Bearer\s+(\S+)\s*$/iu.exec(header);
  if (matched === null) return false;

  // 16 進の文字列どうしをバイト列にして比べる。どちらも 64 文字なので長さは必ずそろう
  const encoder = new TextEncoder();
  return crypto.subtle.timingSafeEqual(
    encoder.encode(await sha256Hex(matched[1])),
    encoder.encode(expected),
  );
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return json({ jsonrpc: '2.0', id, result });
}

function rpcError(id: JsonRpcId | null, code: number, message: string, status = 200): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status);
}
