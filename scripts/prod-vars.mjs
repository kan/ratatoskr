import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/**
 * 本番に渡す「アカウント固有の値」を集める（cloudflare.config.ts から呼ぶ）。
 *
 * **このリポジトリは公開なので、cloudflare.config.ts にアカウント固有の値を書かない。**
 * 値は環境変数と .prod.vars（git 管理外）から取る。環境変数が優先（CI や一時的な差し替えのため）。
 *
 * Node の API を使うので、cloudflare.config.ts から切り離してある。あちらは Worker の tsconfig
 * （Node の型を持たない）が Env の型を作るために読む（.cloudflare/types/index.d.ts）。
 */

const LOCAL_VARS = '.prod.vars';

/** .prod.vars（dotenv 形式）を読む。無ければ空 */
function readLocalVars() {
  let text;
  try {
    text = readFileSync(LOCAL_VARS, 'utf8');
  } catch {
    return {};
  }
  return parseEnv(text);
}

/**
 * @param {{ fromFile: boolean }} options fromFile が false なら .prod.vars を読まない
 *   （ボタン経由のビルド。値はビルドの環境変数にしか無い）
 * @returns {(name: string) => string | undefined}
 */
export function prodVars({ fromFile }) {
  const local = fromFile ? readLocalVars() : {};
  return (name) => process.env[name] ?? local[name];
}
