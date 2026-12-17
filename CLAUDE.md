# CLAUDE.md

このファイルは Claude Code がこのリポジトリで作業するための指示書です。

## プロジェクト概要

**Ratatoskr** は個人用のセルフホスト型 RSS リーダーです。Cloudflare Workers 上で動作し、PC とスマートフォンの両方から利用します。

設計上の目標はただ一つ、**livedoor Reader / Fastladder の「流れるように読める」操作感を Web で再現すること**です。機能の豊富さや見た目の派手さではなく、**キーを押してから次の記事が出るまでの遅延がゼロであること**を最優先します。この判断基準は全ての実装判断に優先します。

詳細な設計根拠は `docs/DESIGN.md`、操作系の仕様は `docs/UX.md`、API 定義は `docs/API.md`、実装順は `docs/ROADMAP.md` を参照してください。**作業前に必ず該当するドキュメントを読んでください。**

## 技術スタック

| 領域 | 採用技術 |
| --- | --- |
| ランタイム | Cloudflare Workers (Static Assets 同梱) |
| Workers の管理 | `cf` CLI + `@cloudflare/vite-plugin` 2.x（設定は `cloudflare.config.ts`。wrangler は使わない） |
| DB | Cloudflare D1 (SQLite) |
| 定期実行 | Cron Triggers |
| フロントエンド | Vue 3 (Composition API) + TypeScript |
| ビルド | Vite |
| 状態管理 | Pinia |
| スタイル | Tailwind CSS v4 |
| クライアント永続化 | IndexedDB (`idb`) |
| XML パース | `fast-xml-parser` |
| HTML サニタイズ | Workers 組み込みの `HTMLRewriter` |
| 認証 | Cloudflare Access (Zero Trust)。MCP の入口（`/mcp`）だけは Bearer トークン |
| テスト | Vitest + `@cloudflare/vitest-plugin`、E2E は Playwright |
| パッケージマネージャ | npm（単一パッケージ。workspaces は使わない） |

## ディレクトリ構成

```
.
├── CLAUDE.md
├── cloudflare.config.ts # Worker の設定（cf と vite-plugin が読む）
├── vite.config.ts      # 画面と Worker を 1 つの Vite で組む
├── index.html          # 画面の入口（Vite の root がルートなのでここに置く）
├── docs/               # 設計ドキュメント(この下は人間が管理。勝手に書き換えない)
├── migrations/         # D1 マイグレーション。連番 + 説明的な名前。Worker に埋め込まれる
├── scripts/            # アイコンの生成、本番の値の読み込み（prod-vars.mjs）
├── src/                # Worker 側
│   ├── index.ts        # エントリポイント。fetch と scheduled と email のハンドラ
│   ├── retention.ts    # 保持期間による記事削除（1 日 1 回の cron）
│   ├── api/            # API ハンドラ。1 エンドポイント 1 ファイル
│   ├── crawler/        # フィード取得・パース・サニタイズ・保存
│   ├── db/             # D1 クエリ。SQL はここに閉じ込める（migrate.ts はスキーマの適用）
│   ├── mcp/            # 記事を読み取る MCP サーバ（/mcp。Access ではなく Bearer トークンで守る）
│   └── lib/            # 認証、エラー、共通型
├── web/                # Vue アプリ（package.json は持たない。依存はルートにまとめてある）
│   ├── src/
│   │   ├── components/
│   │   ├── stores/     # Pinia
│   │   ├── lib/        # api クライアント、IndexedDB、keymap、prefetch
│   │   └── main.ts
│   └── public/         # アイコンと manifest（Vite の publicDir）
└── shared/             # Worker と web で共有する型定義
```

## 開発コマンド

```bash
npm install

npm run dev:roji           # roji 経由で開発サーバを起動（roji がある環境では必ずこちら）
npm run dev                # roji なしで開発サーバを起動
npm run build              # 画面と Worker と sw.js を Vite でビルド（.cloudflare/output）
npm run preview            # ビルドした出力を手元で配る
npm run deploy             # 本番デプロイ（cf deploy --mode deploy --no-provision）

npm run db:console         # ローカル D1 に SQL を投げる（cf d1 raw）

npm run test               # Vitest (Worker + web のユニット)
npm run test:e2e           # Playwright
npm run typecheck          # cf workers types + tsc（Worker / E2E / sw）+ vue-tsc
npm run lint               # ESLint + Prettier
```

`npm run typecheck` と `npm run test` は**コミット前に必ず通す**こと。

**npm では `run` を省かない。** `npm deploy` や `npm build` は scripts を呼ばず、
未知のコマンドとして失敗する。`run` 無しで scripts に届くのは `npm test` などの一部だけ。

## 開発環境の注意点

環境まわりの制約と手順。

### 初回セットアップ（クローン直後）

```bash
npm install        # esbuild / workerd の postinstall 許可は package.json の allowScripts にコミット済み
npx cf auth login  # Workers AI はリモートに繋ぐので、開発サーバにもログインが要る（後述）
cp .env.sample .env              # デプロイ後は Workers AI の接続にも要る（後述）
npm run dev:roji                 # roji が無い環境では npm run dev（後述）
```

ローカルの D1 のスキーマは、`/api` の要求を最初に受けたとき（`/api/health` を除く）に Worker が当てる（後述）。
マイグレーションのコマンドは無い。

Access の検証を飛ばす `ACCESS_DEV_BYPASS` を `cloudflare.config.ts` に載せていないのは、
デプロイに含めたくないため。**あれは `vite.config.ts` が vite-plugin の `config` で
開発サーバ（`command === 'serve'`）にだけ渡している。** 渡らないと `/api/*` が全て 401 になる。
ビルドでも渡すと、出力の設定に残ってデプロイされる。バイパスは
**localhost 宛の要求にしか効かない**ので、デプロイ先に紛れ込んでも認証が
素通りすることはない（`src/lib/auth.ts`）。roji の URL で開いても効くのは、
`vite.config.ts` の `apiHostToLocalhost` が `/api` と `/mcp` の要求のホスト名を `localhost` に
書き換えるから（MCP の Bearer トークンの検証も同じバイパスで飛ばす）。**これを外すか `cloudflare()` より後ろに置くと、roji 経由の `/api` が全て 401 になる。**

**`.dev.vars` は使わない。** vite-plugin 2.x では `.dev.vars` が `bindings.text()` の値を
打ち消さない（kan/fushihara.net#69）。開発サーバの vars は `cloudflare.config.ts` の mode で決まる。

**アカウント固有の値は追跡させない**（このリポジトリは公開）。`cloudflare.config.ts` には
D1 の ID も Access の値も書かない。全て `.prod.vars`（git 管理外）に置き、`npm run deploy` の
`deploy` の mode でだけ読む（後述）。手順は README の「デプロイ」を参照。

Node は 24 系。パッケージマネージャは Node に付いてくる npm。**workspaces は使わない**
（単一パッケージ。`web/` は package.json を持たない）。cf はルートが workspace のルートだと
「run in the root of a workspace」で止まり、Deploy to Cloudflare のボタンはルートの
`cloudflare.config.ts` を見て cf の repo と判断するため（issue #62）。

### 依存バージョンの制約

- **TypeScript は 5.9 に固定している。** vue-tsc が TS 7 に未対応で、上げると
  `npm run typecheck` が `ERR_PACKAGE_PATH_NOT_EXPORTED` で落ちる（vue-tsc 3.3.10 で確かめた）。
  vue-tsc を上げたら、TS 7 で typecheck が通るかを確かめてから上げる
- Worker のテストは `@cloudflare/vitest-plugin` の `cloudflareTest` プラグインで動かす。
  **旧名の `@cloudflare/vitest-pool-workers` を入れない**（0.23.0 で deprecated になり、
  依存を完全一致で固定したまま更新されない）。`defineWorkersConfig` は旧パッケージの古い API で、このパッケージには無い。
  `env` は `cloudflare:test` ではなく `cloudflare:workers` から import する
- **wrangler を依存に戻さない。** `@cloudflare/vite-plugin` 2.x、`cf`、vitest-plugin の
  どれも wrangler に依存しない（`npm ls wrangler` が空）。**wrangler の設定ファイル
  （`wrangler.jsonc` など）も置かない。** あると、ボタンは cf の repo ではなく wrangler の repo として扱う。
  cf に無いコマンド（D1 の SQL への書き出し）は `npx wrangler` で一時的に呼ぶ
- テストから Worker の `fetch` を直接呼ぶときは `Request` ではなく `IncomingRequest`
  別名が必要（`src/api/health.test.ts` のパターンに従う）

### ローカル実行の細かい点

- **roji が使える環境では、開発サーバを `npm run dev:roji` で起動する。その環境では
  `npm run dev`、`vite`、`cf dev` を直接実行して起動しない。** ポートを固定すると、
  他の Workers のプロジェクトの開発サーバとぶつかる。`roji run` は空いているポートを選び、
  `https://ratatoskr.<roji のドメイン>` という決まった URL を付ける
  - roji が使えるかは、`command -v roji` が成功し、`roji health` が「正常」を返すことで
    確かめる。2026-10-27 に 1.5.1 で動作を確かめた
  - 開く URL は、起動時に出る `roji: https://... -> localhost:<ポート>` の行か `roji routes` で
    確かめる。roji のドメインは環境ごとに違うので、URL を決め打ちしない
  - roji が無い、または動いていない環境では `npm run dev`。画面は 5173 で、埋まっていれば
    vite が次のポートへ逃げる
- 開発サーバは **vite 1 つ**。Worker は `@cloudflare/vite-plugin` で vite の中の workerd で動き、
  画面と `/api` を同じポートで返す（本番と同じく同一オリジン。クライアントは常に相対パスで
  `/api` を叩けばよい）。**デバッガのポートは起動のたびに OS に
  空きを選ばせる**（`vite.config.ts` の `inspectorPort: 0`）。vite-plugin の既定は 9229 から
  順に探すので、同じ PC の他の vite-plugin と取り合いになって起動に失敗する
- **`vite.config.ts` と `index.html` は repo のルートに置く。** vite-plugin 2.x は
  `configPath` を持たず、Vite の root で `cloudflare.config.ts` を探す。root を `web/` にすると
  Worker がビルドされず、`cf build` も出力を見つけられない
  - **root がルートなので、開発サーバは repo の中のファイルをパスで返せる。** `.prod.vars` は
    `server.fs.deny` で塞いである（塞がないと `GET /.prod.vars` が本番の値を返す）。
    ルートに秘密の値を持つファイルを足したら、ここにも足す
- 終了は `Ctrl+C`。vite も workerd も止まり、roji のルートも取り消される
- **ローカルの D1 は `.cloudflare/state/` にあり、ファイル名は D1 の ID から決まる。**
  `cloudflare.config.ts` は開発とテストの mode でダミーの ID
  （`00000000-0000-4000-8000-000000000000`）を書き、開発サーバと `cf d1 raw <ID> --local` が
  同じ D1 を見るようにしてある。**この ID を変えると、それ以降は空の別 DB を見に行く**
  （古いファイルは残る）。cf へ移る前のデータは `.wrangler/state/` に残っている（README「開発」）
- **スキーマは Worker が自分で当てる**（`src/db/migrate.ts`。`migrations/*.sql` をビルドに埋め込み、
  isolate ごとに 1 回、認証を通った `/api` の要求・cron・メールの処理の前に未適用のものを当てる）。
  `/api/health` は通さない。D1 の疎通を返す口なので、当てるのに失敗しても素の 500 にしない。
  ボタンが `cf build` と `cf deploy --prebuilt` しか実行せず、`cf d1 migrations apply` は
  D1 の ID しか受け付けないため（issue #62）。記録は wrangler と同じ `d1_migrations`。
  **`CREATE TRIGGER` の `BEGIN … END` は文の分割が扱えない**（`splitSql`）。要るようになったら
  分割と `src/db/migrate.test.ts` の突き合わせを直す
- **本番のデータを手元に持ってくる**なら
  `npx wrangler d1 export ratatoskr --remote --no-schema` で抜き（cf には書き出しのコマンドが無い）、
  `INSERT INTO "feeds"` / `"entries"` の行だけを流し込む（`d1_migrations` と
  `sqlite_sequence` はローカルの方が正しい）。本文の長い記事は 1 文の上限に当たるので、
  `.cloudflare/state/v3/d1/miniflare-D1DatabaseObject/<hash>.sqlite` へ
  sqlite3 で直接書く方が速い。書き込み中の競合を避けるため開発サーバは止めておく
- `npm run db:console` は SQL を引数で渡す: `npm run db:console "SELECT * FROM feeds"`。
  `cf d1 query` は `--local` に対応していないので、`cf d1 raw` を使っている
- cron のローカル発火: `curl "http://localhost:<ポート>/cdn-cgi/local/scheduled?cron=<cron の文字列>"`。
  ポートは vite の画面のポート（roji の下では起動時の `roji: https://... -> localhost:<ポート>` の行）
- **Service Worker は本番ビルドにだけ登録する。** `npm run dev` では登録されない（Vite が
  モジュールを都度配るので、間にキャッシュを挟むと何が古いのか分からなくなる）。
  オフライン動作を手元で見るときは `npm run build && npm run preview`。preview でも Worker が
  動き、`/api` は手元の D1 で答える。Workers AI には繋がない（`vite.config.ts`）
- **Workers AI（`env.AI`）は必ずリモートに繋ぎに行く。** 開発サーバでもローカル実行はされず、
  Cloudflare のアカウントに接続する（`npx cf auth login` 済みであること）。
  **接続先はデプロイ済みの workers.dev ホスト名なので、そこに Access を掛けた後は
  ローカル開発にも Access の Service Token が要る**（`.env` に置く。README「開発」）。
  テストでは `vitest.config.ts` の `remoteBindings: false` で無効にしてあるので、テストから実際に
  呼ぶことはできない（`src/crawler/choose.test.ts` のように差し替えて呼ぶ）。E2E の開発サーバは
  `playwright.config.ts` が渡す `RATATOSKR_E2E` で、preview は常に、同じく無効にしている
- **`cloudflare.config.ts` は mode で値の出どころを分ける。** 表は冒頭のコメントが正本で、
  触るときは先にあれを読む。要点は次のとおり
  - `deploy`（`npm run deploy`）だけが `.prod.vars` を読む。開発サーバとテストに本番の値を入れない
  - `production` は Deploy to Cloudflare のボタンの形（ボタンは `--mode` を付けずに `cf build`
    を実行する）。D1 の ID を書かず、初回のデプロイで作らせる。vars はビルドの環境変数から読む
  - **secret ではなく vars なのは、デプロイのたびに必ず渡す運用だから**（secret は渡さなければ
    前の版から引き継ぐ仕組みで、Worker がまだ無い初回デプロイは引き継ぎ元が無くて止まる）
- **`cloudflare.config.ts` から `src/` のファイルを import しない。** 開発サーバの Worker が
  そのファイルを「Failed to load url」で読めなくなる。cron の文字列を `src/cron.ts` と
  二重に持っているのはこのため（食い違いは `src/index.test.ts` が見る）。Node の API を使う
  処理は `scripts/prod-vars.mjs` に分けてある（Worker の tsconfig が Env の型を作るために
  このファイルを読み、そちらには Node の型が無い）
- **`npm run deploy` は `--no-provision` を付ける。** 付けないと、`.prod.vars` の ID が
  読めなかったときに空の D1 を新しく作り、本番の向き先が変わる
- **Service Worker（`sw.js`）は `vite build` の中で組む**（`vite.config.ts` の `serviceWorker`）。
  ボタンは `cf build` しか実行しないので、別のコマンドに分けると sw.js が上がらない
- **ボタン経由の経路は、同じアカウントで Worker の名前を変えて押して確かめる**（2026-12-17 に
  確かめた。issue #62）。確かめ終えたら、作られた Worker、D1、GitHub のクローンを消す
  - **ボタンは `.env.example` を読み、そこの名前を必須の secret の欄として設定画面に出す**
    （文書には無い挙動）。開発サーバ用の値の雛形は `.env.sample` に置き、`.env.example` を作らない
  - **`production` の mode で D1 の binding に名前を渡さない。** 渡すと、ボタンはアカウントにある
    同じ名前の D1 に繋ぐ（同じアカウントで押したら本番の D1 に繋がった）。設定画面に D1 の欄は出ない

## 絶対に守るアーキテクチャ上の不変条件

以下は設計の根幹であり、破ると同期やパフォーマンスが静かに壊れます。変更したくなった場合は実装せず、まず人間に相談してください。

### 1. 既読はウォーターマーク方式である

- `feeds.read_seq` に「既読済みの最大 `entries.id`」を持つ。記事ごとの既読フラグは**作らない**
- 未読判定は `entries.id > feeds.read_seq`
- 既読化は `UPDATE feeds SET read_seq = MAX(read_seq, ?)` で行う。**必ず `MAX` を使う**。単調増加であることが複数端末同期の唯一の保証なので、`SET read_seq = ?` と書いた瞬間に巻き戻りが発生する
- 順序は `entries.id`（クロール時に採番される AUTOINCREMENT）で決まる。`published_at` は**順序に使わない**。後から古い日付の記事が流れてきても未読として残す必要があるため

### 2. カーソルはフィードリストが所有する

- 「いまどのフィードのどの記事を読んでいるか」の状態は `stores/feeds.ts` が単独で持つ
- リーダーコンポーネントは表示するだけで、自分でカーソルを動かさない。移動要求はイベントとして上に投げる
- 先読みのスケジューリングもカーソル所有者が行う。読む順序と先読み順序が一致していることが先読みが当たる前提条件

### 3. 書き込みは必ず outbox を経由する

- 既読・ピン・レート変更は、まずローカル（IndexedDB + Pinia）に即時反映し、送信キューに積む
- UI はサーバのレスポンスを**待たない**
- 送信は冪等でなければならない。重複送信・順序逆転が起きても結果が変わらないこと
- 送信済みフラグはリクエスト発行**前**に立てる（後に立てると、離脱→復帰で二重送信が起きる。LDRoid が実際に踏んだバグ）

### 4. サニタイズは取り込み時にサーバ側で行う

- `entries.body` には**サニタイズ済みの HTML のみ**を保存する
- 生のフィード HTML をそのまま DB に入れない
- クライアント側で `v-html` する前提なので、DB の中身が信頼できることが安全性の全て

## Workers 環境の制約

Workers は Node やブラウザと実行環境が違う。次の点を前提に書く。

- **`DOMParser` は存在しない。** フィードのパースは `fast-xml-parser` を使うこと
- **Node.js の API は基本的に使えない。** `fs`、`path`、`Buffer` などを import しない（`nodejs_compat` フラグに依存する実装は避ける）
- **`HTMLRewriter` は HTML 専用。** RSS/Atom のパースには使わない。用途はサニタイズのみ
- **1 リクエストあたりのサブリクエスト数に上限がある。** クローラは 1 回の cron 実行で処理するフィード数を必ず上限付きで絞る（`docs/DESIGN.md` 参照）
- **`fetch` の待ち時間は CPU 時間に計上されない。** I/O 待ちが多いこと自体は問題にならない
- **D1 には長時間トランザクションがない。** 複数ステートメントは `batch()` にまとめる
- **Static Assets の SPA フォールバックは、ナビゲーション要求を Worker より先に横取りする。**
  `notFoundHandling: "single-page-application"` は、アセットに一致しない要求のうち
  `Sec-Fetch-Mode: navigate` のものを `index.html` で返し、Worker を呼ばない。
  そのため `cloudflare.config.ts` の `assets.runWorkerFirst` に `/api/*` を指定して、
  API は必ず Worker に渡す。**外すと、リンクを踏んで開く API だけが静かに壊れる**
  （M5 の OPML 書き出しで実際に踏んだ。`<a href="/api/opml" download>` のクリックが
  ナビゲーション要求にあたり、OPML の代わりに画面の HTML がダウンロードされた）。
  `fetch` / XHR / `curl` では再現しないので、リンクや `window.open` で開く API を
  足したときは実際のブラウザで確かめること

## フロントエンドの制約

- **キーバインドは `web/src/lib/keymap.ts` に一元定義する。** 個別のコンポーネントに `keydown` ハンドラを散らさない。ヘルプ画面（`?`）はこの定義から自動生成する
- **記事本文の描画で仮想スクロールを入れない。** 1 記事ずつ表示する設計なので不要。複雑さだけが増える
- **アニメーションは入れない。** 記事送りにトランジションを付けると、それがそのまま体感遅延になる。`docs/UX.md` の意図に反する
- **画像は遅延読み込みしない。** 先読みウィンドウで事前に温めておくのが方針（`docs/DESIGN.md` の先読み節）。
  ただし **`<img>` が読むのは HTTP キャッシュで、Cache API ではない**（Cache API は Service Worker が
  リクエストを横取りして初めて効く）。`fetch` 1 回で両方温まるので、記事送りを速くしているのは前者、
  Cache API に書いた分は Service Worker（`web/src/sw.ts`）がオフラインで画像を出すために読む
- **Service Worker とページで共有する取り決めは `web/src/lib/sw-policy.ts` に置く。** キャッシュ名と
  要求の振り分けが両側に散ると、先読みの温め先と読み出し先がずれても誰も気付けない。
  `sw.ts` は画面のビルドの中の別ビルド（`vite.config.ts` の `serviceWorker`）で、画面の出力に
  `sw.js` の固定名で出す

## コーディング規約

- TypeScript は `strict: true`。`any` は使わない。外部データは型ガードで検証してから使う
- Worker と web で共有する型は `shared/` に置き、両方から import する
- SQL は `src/db/` の外に書かない。API ハンドラから直接 D1 を叩かない
- エラーは握りつぶさない。クローラの取得失敗は `feeds.last_error` に記録して次回に活かす
- 日付・時刻は全て **Unix 秒（整数）** で扱う。ミリ秒と混在させない
- コメントは「なぜそうしたか」を書く。「何をしているか」はコードから読めるので不要

## テスト方針

- **クローラのパース処理は必ずテストを書く。** 実際のフィード XML をフィクスチャとして `src/crawler/__fixtures__/` に置く。RSS 2.0 / Atom / RDF の 3 系統と、日付形式の異常系を最低限カバーする
- **既読ウォーターマークのロジックは必ずテストを書く。** 特に「巻き戻らないこと」「新着が既読にならないこと」
- UI のテストは E2E に寄せる。キーバインドが期待通りに動くことを Playwright で確認する
- カバレッジ目標は設けない。壊れたときに気付けるかどうかで判断する

## コミット

- コミットメッセージは日本語で、何をなぜ変えたかを書く
- 1 コミット 1 論点。マイグレーションと機能実装は分ける
- `docs/` 配下の変更は独立したコミットにする

### マイルストーンのコミット前に回すもの

`npm run typecheck` と `npm run test` を通したうえで、**`/code-review` → `/simplify` の順**で実行し、
指摘に対応してからコミットの承認を得る。**どちらも Claude が Skill として起動する**
（ユーザーにコマンドを打たせない）。

- 順序に意味がある。`/code-review` が正しさ（バグ・抜け）、`/simplify` が品質（重複・複雑さ・
  無駄・実装の深さ）を見る。壊れたコードを綺麗にしても仕方がないので、正しさが先
- `/code-review` の対象は未 push のコミット範囲（`origin/main..HEAD`）。未コミットの修正が
  あれば作業ツリーも含める
- `/code-review` は指摘を `ReportFindings` ツールで返そうとする。このツールが無い環境では
  本文に並べて返ってくる。失敗ではないので、そのまま読めばよい
- 指摘は鵜呑みにしない。再現を実測で確かめてから直し、誤りだと判断したものは理由を添えて残す
- 対象はマイルストーン単位の実装。軽微な修正やドキュメントのみの変更では回さなくてよい

## 作業の進め方

- `docs/ROADMAP.md` のマイルストーン順に進める。先の機能を勝手に実装しない
- 設計ドキュメントと実装が食い違う場合、**ドキュメントを正とする**。実装を変えるか、人間に相談すること
- 判断に迷う設計上の選択肢が出てきたら、勝手に決めずに選択肢とトレードオフを提示する
