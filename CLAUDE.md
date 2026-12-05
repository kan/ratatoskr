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
| DB | Cloudflare D1 (SQLite) |
| 定期実行 | Cron Triggers |
| フロントエンド | Vue 3 (Composition API) + TypeScript |
| ビルド | Vite |
| 状態管理 | Pinia |
| スタイル | Tailwind CSS v4 |
| クライアント永続化 | IndexedDB (`idb`) |
| XML パース | `fast-xml-parser` |
| HTML サニタイズ | Workers 組み込みの `HTMLRewriter` |
| 認証 | Cloudflare Access (Zero Trust) |
| テスト | Vitest + `@cloudflare/vitest-plugin`、E2E は Playwright |
| パッケージマネージャ | npm（workspaces） |

## ディレクトリ構成

```
.
├── CLAUDE.md
├── docs/               # 設計ドキュメント(この下は人間が管理。勝手に書き換えない)
├── migrations/         # D1 マイグレーション。連番 + 説明的な名前
├── src/                # Worker 側
│   ├── index.ts        # エントリポイント。fetch と scheduled の両ハンドラ
│   ├── retention.ts    # 保持期間による記事削除（1 日 1 回の cron）
│   ├── api/            # API ハンドラ。1 エンドポイント 1 ファイル
│   ├── crawler/        # フィード取得・パース・サニタイズ・保存
│   ├── db/             # D1 クエリ。SQL はここに閉じ込める
│   └── lib/            # 認証、エラー、共通型
├── web/                # Vue アプリ
│   ├── src/
│   │   ├── components/
│   │   ├── stores/     # Pinia
│   │   ├── lib/        # api クライアント、IndexedDB、keymap、prefetch
│   │   └── main.ts
│   └── index.html
├── shared/             # Worker と web で共有する型定義
└── wrangler.jsonc
```

## 開発コマンド

```bash
npm install

npm run dev:roji           # roji 経由で開発サーバを起動（roji がある環境では必ずこちら）
npm run dev                # roji なしで開発サーバを起動
npm run build              # 画面と Worker を Vite でビルド（web/dist/client と web/dist/worker）
npm run deploy             # 本番デプロイ（migrations を当ててから上げる）

npm run db:migrate         # ローカル D1 にマイグレーション適用
npm run db:migrate:remote  # 本番 D1 に適用
npm run db:console         # ローカル D1 に SQL を投げる

npm run test               # Vitest (Worker + web のユニット)
npm run test:e2e           # Playwright
npm run typecheck          # vue-tsc + tsc --noEmit
npm run lint               # ESLint + Prettier
```

`npm run typecheck` と `npm run test` は**コミット前に必ず通す**こと。

**npm では `run` を省かない。** `npm deploy` や `npm build` は scripts を呼ばず、
未知のコマンドとして失敗する。`run` 無しで scripts に届くのは `npm test` などの一部だけ。

## 開発環境の注意点

M0 の実装で判明した、環境まわりの制約と手順。

### 初回セットアップ（クローン直後）

```bash
npm install        # esbuild / workerd の postinstall 許可は package.json の allowScripts にコミット済み
npm run db:migrate # .wrangler/ は未コミット。クローン直後のローカル D1 は空
cp .dev.vars.example .dev.vars   # Access の値を埋める（後述）
cp .env.example .env             # デプロイ後は Workers AI の接続にも要る（後述）
npm run dev:roji                 # roji が無い環境では npm run dev（後述）
```

`.dev.vars` は git 管理外なので、クローン直後は雛形から作る。ここに書いた値は
`wrangler.jsonc` の `vars` を上書きする。

Access の検証を飛ばす `ACCESS_DEV_BYPASS` を `vars` に載せていないのは、
デプロイに含めたくないため。**あれは `web/vite.config.ts` が vite-plugin の `config` で
開発サーバ（`command === 'serve'`）にだけ渡している。** 渡らないと `/api/*` が全て 401 になる。
ビルドでも渡すと、出力の `wrangler.json` の `vars` に残ってデプロイされる。バイパスは
**localhost 宛の要求にしか効かない**ので、デプロイ先に紛れ込んでも認証が
素通りすることはない（`src/lib/auth.ts`）。roji の URL で開いても効くのは、
`web/vite.config.ts` の `apiHostToLocalhost` が `/api` の要求のホスト名を `localhost` に
書き換えるから。**これを外すか `cloudflare()` より後ろに置くと、roji 経由の `/api` が全て 401 になる。**

**アカウント固有の値は追跡させない**（このリポジトリは公開）。`wrangler.jsonc` には
D1 の `database_id` も Access の値も書かない（`vars` には名前だけ置き、値は空）。
全て `.prod.vars`（git 管理外）に置き、`scripts/deploy-config.mjs` が値を差し込んだ
`wrangler.deploy.json` を組み立てて `npm run deploy` がそれでビルドする（後述）。手順は README の
「デプロイ」を参照。

Node は 24 系。パッケージマネージャは Node に付いてくる npm（workspaces で `web/` を含める）。

### 依存バージョンの制約

- **TypeScript は 5.9 に固定している。** vue-tsc 3.3.10 が TS 7 に未対応で、上げると
  `npm run typecheck` が `ERR_PACKAGE_PATH_NOT_EXPORTED` で落ちる。vue-tsc の対応後に上げる
- Worker のテストは `@cloudflare/vitest-plugin` の `cloudflareTest` プラグインで動かす。
  **旧名の `@cloudflare/vitest-pool-workers` を入れない**（0.23.0 で deprecated になり、
  依存を完全一致で固定したまま更新されない）。`defineWorkersConfig` は旧パッケージの古い API で、このパッケージには無い。
  `env` は `cloudflare:test` ではなく `cloudflare:workers` から import する
- `@cloudflare/vite-plugin`（1.x）は wrangler を完全一致の版で依存に持ち、peer でも
  `^` で求める。vite-plugin を上げたら、ルートの `wrangler` も peer の下限を満たす版へ上げる
  （今は 1 つの wrangler に揃っている。`npm ls wrangler` で確かめる）
- テストから Worker の `fetch` を直接呼ぶときは `Request` ではなく `IncomingRequest`
  別名が必要（`src/api/health.test.ts` のパターンに従う）

### ローカル実行の細かい点

- **roji が使える環境では、開発サーバを `npm run dev:roji` で起動する。その環境では
  `npm run dev`、`vite`、`wrangler dev` を直接実行して起動しない。** ポートを固定すると、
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
  `/api` を叩けばよい）。`wrangler dev` は使わない。**デバッガのポートは起動のたびに OS に
  空きを選ばせる**（`web/vite.config.ts` の `inspectorPort: 0`）。vite-plugin の既定は 9229 から
  順に探すので、同じ PC の他の vite-plugin と取り合いになって起動に失敗する
- **ローカルの D1 の保存先は repo のルートの `.wrangler/state`**（`persistState`）。vite-plugin の
  既定は vite の root（`web/`）の下で、`npm run db:migrate` の当たっていない空の D1 を開いてしまう
- 終了は `Ctrl+C`。vite も workerd も止まり、roji のルートも取り消される
- **ローカル D1 のファイル名は `database_id` から決まる。** `.wrangler/state/v3/d1/` に
  `<hash>.sqlite` として置かれ、この hash が id ごとに違う。つまり **`wrangler.jsonc` の
  `database_id` を変えたり外したりすると、その瞬間から空の別 DB を見に行く。**
  手元のデータは消えていないが、古い方のファイルに置き去りになる（`database_id` を
  元の値に戻した設定で `--local` を引けば読み出せる）。実際、アカウント固有の値を
  git 管理外にした際に `database_id` ごと外したので、全ての開発機で一度これが起きた
- **`--local` に `wrangler.deploy.json` を使わない。** あちらには本番の `database_id` が
  入っているので、また別の空 DB が開く。ローカル作業は常に既定の `wrangler.jsonc`。
  `wrangler.deploy.json` は `--remote` 用（`npm run db:migrate:remote` と `npm run deploy`）
- **本番のデータを手元に持ってくる**なら
  `wrangler d1 export DB --remote -c wrangler.deploy.json --no-schema` で抜き、
  `INSERT INTO "feeds"` / `"entries"` の行だけを流し込む（`d1_migrations` と
  `sqlite_sequence` はローカルの方が正しい）。`wrangler d1 execute --file` は本文の長い
  記事で `SQLITE_TOOBIG` になるので、`.wrangler/state/v3/d1/<hash>.sqlite` へ
  sqlite3 で直接書く方が速い。書き込み中の競合を避けるため `npm run dev` は止めておく
- `npm run db:console` は SQL を引数で渡す: `npm run db:console "SELECT * FROM feeds"`
- cron のローカル発火: `curl "http://localhost:<ポート>/cdn-cgi/local/scheduled"`。ポートは
  vite の画面のポート（roji の下では起動時の `roji: https://... -> localhost:<ポート>` の行）
- **Service Worker は本番ビルドにだけ登録する。** `npm run dev` では登録されない（Vite が
  モジュールを都度配るので、間にキャッシュを挟むと何が古いのか分からなくなる）。
  オフライン動作を手元で見るときは `npm run build && npm run preview -w web`。preview でも Worker が
  動き、`/api` は手元の D1 で答える。Workers AI には繋がない（`web/vite.config.ts`）
- **Workers AI（`env.AI`）は必ずリモートに繋ぎに行く。** 開発サーバでもローカル実行はされず、
  Cloudflare のアカウントに接続する（`wrangler login` 済みであること）。
  **接続先はデプロイ済みの workers.dev ホスト名なので、そこに Access を掛けた後は
  ローカル開発にも Access の Service Token が要る**（`.env` に置く。README「開発」）。
  無いと `npm run dev` が「Failed to start the remote proxy session」で止まる。テストでは
  `vitest.config.ts` の `remoteBindings: false` で無効にしてあるので、テストから実際に
  呼ぶことはできない（`src/crawler/choose.test.ts` のように差し替えて呼ぶ）。E2E の開発サーバは
  `playwright.config.ts` が渡す `RATATOSKR_E2E` で、preview は常に、同じく無効にしている
- **`wrangler.jsonc` にアカウント固有の値を書かない。** デプロイ時に
  `scripts/deploy-config.mjs` が `.prod.vars` から D1 の `database_id` と `vars` の中身を
  差し込んだ設定を書き出す（Access の 2 つ。名前は `wrangler.jsonc` の `vars` が正で、
  `Env` の型もそこから生成される。値が空なので `cf-typegen` には `--strict-vars=false` が要る）。
  **secret ではなく vars なのは、デプロイのたびに必ず渡す運用だから**（secret は渡さなければ
  前の版から引き継ぐ仕組みで、Worker がまだ無い初回デプロイは引き継ぎ元が無くて止まる）
- **デプロイの経路は 2 つある。** 手元（`.prod.vars`）と、README の Deploy to Cloudflare
  ボタン。両対応のための決めごと（設定の id を拾う・vars は空でも必ず渡す・
  マイグレーションを `deploy` に含める・D1 はバインディング名 `DB` で指す）は
  **`scripts/deploy-config.mjs` の冒頭コメントが正本**。触るときは先にあれを読む
- **デプロイは、ビルドが書き出した `web/dist/worker/wrangler.json` で行う。** vite-plugin は
  ビルドの時点で設定を読んで出力に焼き込むので、`npm run deploy` は先に `wrangler.deploy.json` を
  作り、`vite build --mode deploy`（`web` の `build:deploy`）でそこから組む。
  **`wrangler deploy` を `wrangler.jsonc` や `wrangler.deploy.json` で実行しない。** Vite の出力を
  使わず、wrangler が Worker をバンドルし直す。ルートで `-c` 無しに実行しても同じで、
  `web/.wrangler/deploy/config.json` の転送は、置き場所が `wrangler.jsonc` と違うので効かない
- **ボタン経由の経路は実際に押して確かめていない。** 別の Cloudflare アカウントが要るため。
  wrangler の実装と公式ドキュメントから組み立てた想定なので、初めて誰かが押したときは
  ビルドログを見ること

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

Claude Code が間違えやすい点です。

- **`DOMParser` は存在しない。** フィードのパースは `fast-xml-parser` を使うこと
- **Node.js の API は基本的に使えない。** `fs`、`path`、`Buffer` などを import しない（`nodejs_compat` フラグに依存する実装は避ける）
- **`HTMLRewriter` は HTML 専用。** RSS/Atom のパースには使わない。用途はサニタイズのみ
- **1 リクエストあたりのサブリクエスト数に上限がある。** クローラは 1 回の cron 実行で処理するフィード数を必ず上限付きで絞る（`docs/DESIGN.md` 参照）
- **`fetch` の待ち時間は CPU 時間に計上されない。** I/O 待ちが多いこと自体は問題にならない
- **D1 には長時間トランザクションがない。** 複数ステートメントは `batch()` にまとめる
- **Static Assets の SPA フォールバックは、ナビゲーション要求を Worker より先に横取りする。**
  `not_found_handling: "single-page-application"` は、アセットに一致しない要求のうち
  `Sec-Fetch-Mode: navigate` のものを `index.html` で返し、Worker を呼ばない。
  そのため `wrangler.jsonc` の `assets.run_worker_first` に `/api/*` を指定して、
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
  `sw.ts` は別ビルド（`web/vite.sw.config.ts`）で `dist/sw.js` に固定名で出す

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
- `/code-review` は指摘を `ReportFindings` ツールで返そうとするが、**この環境には無い**ので
  本文に並べて返ってくる。失敗ではないので、そのまま読めばよい
- 指摘は鵜呑みにしない。再現を実測で確かめてから直し、誤りだと判断したものは理由を添えて残す
- 対象はマイルストーン単位の実装。軽微な修正やドキュメントのみの変更では回さなくてよい

## 作業の進め方

- `docs/ROADMAP.md` のマイルストーン順に進める。先の機能を勝手に実装しない
- 設計ドキュメントと実装が食い違う場合、**ドキュメントを正とする**。実装を変えるか、人間に相談すること
- 判断に迷う設計上の選択肢が出てきたら、勝手に決めずに選択肢とトレードオフを提示する
