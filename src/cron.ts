/**
 * cron の文字列。振り分け（src/index.ts の event.cron）はここを読む。**登録
 * （cloudflare.config.ts の triggers）と同じ文字列でなければならない。** 食い違うとその仕事が
 * 一度も走らず、しかも何も起きないので気付けない。ずれていないことは src/index.test.ts で
 * 見ている（設定からここを import できない理由は cloudflare.config.ts）
 *
 * **エントリポイント（src/index.ts）から export しない。** workerd はエントリの
 * named export を全て entrypoint（関数か ExportedHandler）として扱うので、
 * 文字列を置くと開発サーバ（とデプロイ先）の workerd が
 * 「Incorrect type for map entry 'RETENTION_CRON'」で起動しなくなる
 */

/**
 * 取得のクローラ。1 回の実行で処理するフィード数は必ず LIMIT で絞ること
 * （サブリクエスト上限。docs/DESIGN.md §5）
 */
export const CRAWL_CRON = '*/5 * * * *';

/**
 * 保持期間の掃除（M9）。1 日 1 回で足りるものを 5 分毎の実行に混ぜない。
 * 時刻は UTC なので 02:23 JST にあたる。取得が薄い時間帯に置く
 */
export const RETENTION_CRON = '23 17 * * *';
