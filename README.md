# Ratatoskr

[![CI](https://github.com/kan/ratatoskr/actions/workflows/ci.yml/badge.svg)](https://github.com/kan/ratatoskr/actions/workflows/ci.yml)
[![last commit](https://img.shields.io/github/last-commit/kan/ratatoskr)](https://github.com/kan/ratatoskr/commits/main)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare%20Workers-F38020?logo=cloudflareworkers&logoColor=white)](https://developers.cloudflare.com/workers/)
[![license](https://img.shields.io/github/license/kan/ratatoskr)](LICENSE)

個人用のセルフホスト型 RSS リーダー。Cloudflare Workers + D1 の上で動き、PC とスマートフォンから同じ購読状態を共有する。

目標は一つだけで、**livedoor Reader / Fastladder の「流れるように読める」操作感を Web で再現すること**。キーを押してから次の記事が出るまでの遅延がゼロであることを、機能の豊富さや見た目より優先する。

名前は、北欧神話でユグドラシルを往き来してメッセージを運ぶリスに由来する。

## 現在の状態

MVP（M0〜M9）は完了していて、購読の追加からスマホでのオフライン読みまで一通り動く。
以降は使っていて気付いたところを issue 単位で直している。実装順と、各マイルストーンで
決めたことは [docs/ROADMAP.md](docs/ROADMAP.md) を参照。

## できること

- **キーボードだけで読み切る。** `j` / `k` で記事、`s` / `a` でフィード、`Space` で
  スクロールと次の記事、`Shift+S` でそのフィードを全部既読。`?` で一覧が出る
  （定義は `web/src/lib/keymap.ts` の 1 箇所にあり、ヘルプはそこから作られる）
- **既読が端末をまたいで揃う。** PC で読んだ続きをスマホで開ける。`u` を押せば
  その 1 件だけ未読に戻せて、それも端末をまたぐ
- **購読の管理。** 追加・解除、レート（読む順）、フォルダでの絞り込み、OPML の入出力。
  いま見ているサイトの RSS は、ブックマークレットから登録できる
- **ピン。** 後で読む記事に `p` を立て、`z` で一覧、`o` でまとめてタブに開く。
  サーバに持つので、スマホで立てて PC で開ける
- **要約しか配信していないフィードの全文取得。** 本文がページのどこにあるかを
  Workers AI に 1 フィードにつき 1 回だけ判定させ、以降はその選択子で引く
- **RSS を出さないサイトも読む。** 購読の追加でフィードが見つからなければ、ページから
  記事の一覧を推定して候補に出す。推定は購読するときの 1 回だけで、以降は保存した取得定義で読む
- **メールマガジンをフィードとして読む**（任意。下の「メールマガジンを受け取る」）。
  送信者ごとにフィードができ、トラッキングピクセルは落として入れる
- **取り込んだ記事を MCP で読む**（任意。下の「記事を MCP で読む」）。新着の一覧、検索、
  全文の取得だけの読み取り専用
- **先読み。** 次の記事も、その画像も、送る前に手元へ来ている（仕組みは下の「設計の中核」）
- **スマホと PWA。** ホーム画面に追加でき、圏外でも起動して読める。
  読んだ分とピンは、繋がった時点でまとめて送られる
- **放っておいても壊れない。** 5 分毎の取得、保持期間を過ぎた記事の掃除（サーバと手元の両方）、
  取得が止まったフィードの警告、新着が来たことのタブアイコンでの通知

## 設計の中核

- **既読はウォーターマーク方式**。記事ごとの既読フラグを持たず、フィードごとに「既読済みの最大 entry id」を 1 つ持つ。更新は常に `MAX` なので単調増加し、複数端末の衝突解決が `Math.max` だけで済む
- **起動時に記事本文を全件先落とし**する。想定規模（50〜150 フィード）なら手元に置けるので、記事送りがネットワークを待たない
- **書き込みは outbox 経由**。既読・ピン・レート変更はローカルに即時反映し、送信は非同期・冪等

詳細は [docs/DESIGN.md](docs/DESIGN.md)、操作系は [docs/UX.md](docs/UX.md)、API は [docs/API.md](docs/API.md) に書いてある。

## 技術スタック

Cloudflare Workers (Static Assets) / D1 / Cron Triggers / Workers AI / Vue 3 + TypeScript / Vite / Pinia / Tailwind CSS v4 / IndexedDB / Service Worker / Cloudflare Access

## 開発

```bash
npm install
npx cf auth login                # Workers AI はリモートに繋ぐので、開発サーバにもログインが要る
cp .env.sample .env              # Workers AI の接続に要る（下記。デプロイ後だけ）
npm run dev:roji                 # roji がある環境。無ければ npm run dev
```

Access の検証は、開発サーバでは localhost 宛の要求に限って飛ばす（`vite.config.ts` が開発サーバにだけ
`ACCESS_DEV_BYPASS` を渡す）。手元に置く Access の値は無い。

ローカルの D1 は `.cloudflare/state/` に作られる。スキーマは、最初の `/api` の要求を受けたときに
Worker が当てる（`src/db/migrate.ts`）。マイグレーションのコマンドは無い。

**cf へ移る前（2026 年 12 月まで）のローカルの D1 は `.wrangler/state/` に残っている。**
引き継ぐ手順は次のとおり。

1. 開発サーバを一度起動し、`/api` を 1 回開いてから止める（新しい D1 のファイルができる）
2. `.wrangler/state/v3/d1/miniflare-D1DatabaseObject/` の中の `<hash>.sqlite`
   （`metadata.sqlite` ではない方）を、`.cloudflare/state/v3/d1/miniflare-D1DatabaseObject/` の
   `<hash>.sqlite` へ上書きで写す
3. 写した先と同じ名前の `-shm` と `-wal` があれば消す

[roji](https://github.com/kan/roji) がある環境では `npm run dev:roji` で起動し、
`https://ratatoskr.<roji のドメイン>` を開く（起動時に出る `roji: https://... -> localhost:<ポート>`
の行か `roji routes` で確かめる）。roji が空いているポートを選ぶので、他の
Workers のプロジェクトの開発サーバと同時に動かせる。

roji が無い環境では `npm run dev` を使い、http://localhost:5173 を開く（埋まっていれば vite が
次のポートへ逃げる）。どちらでも Worker は vite の中で動き（`@cloudflare/vite-plugin`）、
画面と `/api` を同じポートで返す。本番と同じく同一オリジンになる。

### ローカル開発にも Access の資格情報が要る

**一度デプロイして Access を掛けた後は、`npm run dev` にも Service Token が要る。**

```
✘ [ERROR] Failed to start the remote proxy session. Error reloading remote server:
  The domain "ratatoskr.<subdomain>.workers.dev" is behind Cloudflare Access, but no
  Access Service Token credentials were found and the current environment is non-interactive.
```

Workers AI（`env.AI`）はローカル実行されず必ずリモートに繋ぐが、その接続先が
**デプロイ済みの workers.dev ホスト名**で、そこに Access を掛けてあるため、
開発サーバが自分の Worker の入口で止められる。`cf auth login` では
通れない（あれは Cloudflare API の認可。Access は HTTP の関門なので別経路）。

1. Zero Trust → **Access → Service Auth → Service Tokens → Create Service Token**。
   名前は `ratatoskr-dev` など。**Client Secret はこの一度しか表示されない**
2. `cp .env.sample .env` して、出た値を `CLOUDFLARE_ACCESS_CLIENT_ID` と
   `CLOUDFLARE_ACCESS_CLIENT_SECRET` に入れる（`.env` は git 管理外。
   Worker に渡る変数ではなく、開発サーバ自身が使う）
3. `ratatoskr` の Access アプリに、**Action = Service Auth**、
   Include = Service Token → 1. で作ったトークンのポリシーを足す

**このトークンは本番の `/api/*` にも到達できる**（Worker 側は JWT の `aud` しか見ないので、
人間のログインと区別しない）。手元から出さないこと。

| コマンド                   | 内容                                                        |
| -------------------------- | ----------------------------------------------------------- |
| `npm run dev:roji`         | 開発サーバ（roji 経由）                                     |
| `npm run dev`              | 開発サーバ（roji なし）                                     |
| `npm run build`            | 画面と Worker を `.cloudflare/output` に出力                |
| `npm run preview`          | ビルドした出力を手元で配る（Service Worker の確認用）       |
| `npm run test`             | Vitest（workerd 上で実行）                                  |
| `npm run test:e2e`         | Playwright（キーバインドの確認）                            |
| `npm run typecheck`        | `cf workers types`（Env の型を作る） + `tsc` + `vue-tsc`    |
| `npm run lint`             | ESLint + Prettier                                           |
| `npm run db:console "SQL"` | ローカル D1 に SQL を投げる（開発サーバを一度起動してから） |

### CI とセキュリティ

`main` への push と、あらゆる PR（Dependabot のものを含む）で、`.github/workflows/ci.yml` が上の
`lint` / `typecheck` / `test` / `test:e2e` を回す。**Cloudflare の資格情報は要らない**
（理由は `vitest.config.ts` と `playwright.config.ts` のコメント）。

依存の更新は Dependabot が週 1 で PR にする（`.github/dependabot.yml`）。minor と patch は
1 本にまとめ、TypeScript の major だけは除外している（vue-tsc が TS 7 に未対応）。

脆弱性の報告先と、何を脆弱性として扱うかは [SECURITY.md](SECURITY.md) を参照。

## デプロイ

セルフホストなので、Cloudflare のアカウント 1 つに自分用の 1 台を立てる。所要は初回で 15 分ほど。

道は 2 つある。**どちらで入れても、最後に Cloudflare Access を自分で掛ける**ことになる。
入口を塞がなければ誰でも中身を読めるし、Access の AUD はアプリを作るまで決まらないので、
そこだけはボタンにも肩代わりできない。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kan/ratatoskr)

### ボタンで入れる

押すと Cloudflare が次を代わりにやる。

- このリポジトリを自分の GitHub アカウントへクローンする
- `npx cf build` と `npx cf deploy --prebuilt` を設定画面に埋め、そのまま実行する
  （`package.json` の `build` や `deploy` は使わない）
- 初回のデプロイで D1（`<Worker 名>-db`。Worker 名が `ratatoskr` なら `ratatoskr-db`）を作る。
  以降のビルドは同じ D1 を使う

スキーマは、Worker が最初の要求か 5 分毎の cron で自分で当てる（`src/db/migrate.ts`）。
ボタンはデプロイの前にマイグレーションを挟めないので、この形にしてある。

**Access の値はこの時点では埋められない。** `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` は
アプリを作ってから決まる値なので、空のまま上がる（その間 `/api/*` は全て 401 を返し、
画面は開くが記事は出ない）。デプロイが終わったら下の「Access を掛ける」に進む。

**入れる先は Worker の設定ではなく、ビルドの設定。** ビルドのたびに `cloudflare.config.ts` が
ビルドの環境変数から値を読み直して渡す。Worker 側にだけ入れても、次のビルドで空に戻る。
**Settings → Build → Build Variables and Secrets** に 2 つを入れてから、もう一度ビルドを回す。

以降は自分のアカウントのクローンが正本になる。この本家を追いかけたければ、
そちらへ upstream として繋いで取り込む。

**cf へ移る前（2026 年 12 月まで）にボタンで入れた場合**は、upstream を取り込む前に
**Settings → Build** を次のように書き換える。取り込むと `wrangler.jsonc` が消え、そこに
書き戻されていた D1 の ID も消える。ID を渡し直さないと、次のビルドが空の D1 を新しく作る。

| 項目                        | 書き換え後                                                            |
| --------------------------- | --------------------------------------------------------------------- |
| Build command               | `npx cf build`                                                        |
| Deploy command              | `npx cf deploy --prebuilt`                                            |
| Build Variables and Secrets | `D1_DATABASE_ID` に、クローンの `wrangler.jsonc` にある `database_id` |

pnpm から npm へ移す前に入れた場合も、上の書き換えで足りる。

### 手元から入れる

作者はこちらで運用している。**アカウント固有の値を追跡させない**のがこの経路の要で、
D1 の ID も Access の値も git 管理外の `.prod.vars` にだけ置く。

#### 1. D1 を作る

```bash
npx cf auth login
npx cf d1 create --name ratatoskr
```

出力された ID を、git 管理外の `.prod.vars` に置く。**アカウント固有の値はこのファイルにだけ書く。**

```bash
cat > .prod.vars <<'EOF'
D1_DATABASE_ID=<cf d1 create の出力の ID>

# Access の値。この時点ではまだ分からないので空でよい（下の「Access を掛ける」で入れる）
ACCESS_TEAM_DOMAIN=
ACCESS_AUD=
EOF
```

`npm run deploy` は `cloudflare.config.ts` を `deploy` の mode で評価する。この mode だけが
`.prod.vars` を読み、D1 の ID と Access の 2 つを設定へ差し込む（開発サーバとテストには入らない）。

- アカウント固有の値を設定ファイルに書かないのは、公開リポジトリに残さないため
- Access の 2 つを secret ではなく vars に置いてあるのは、**デプロイのたびに必ず渡すから**。
  secret は「渡さなければ前の版から引き継ぐ」仕組みなので、Worker がまだ無い初回デプロイでは
  引き継ぎ元が無くて止まる。毎回渡すなら secret の利点（消えない）は得られず、初回が詰む欠点だけが残る
- おかげで、**Worker を作り直しても `.prod.vars` さえあれば 1 コマンドで元に戻る**
- **複数の PC からデプロイするなら、`.prod.vars` の中身をそろえる。** 任意の値（`EMAIL_ADDRESS` と
  `MCP_TOKEN_SHA256`）の行が無いとデプロイは止まらず、本番の値が空で上書きされる。
  そのときは警告が出る。使わない機能なら `EMAIL_ADDRESS=` のように空で置けば、警告は出ない

#### 2. 一度デプロイして URL を確定させる

```bash
npm run deploy   # 画面と Worker をビルド → 上げる
```

`npm run deploy` は `--no-provision` を付けて上げる。`.prod.vars` の ID を書き忘れたときに、
空の D1 を新しく作って向き先を変えないため（その場合は設定の評価で止まる）。

スキーマは、Worker が最初の要求か 5 分毎の cron で自分で当てる（`src/db/migrate.ts`）。
マイグレーションのコマンドは無い。当てた記録は wrangler と同じ `d1_migrations` に残る。

`https://ratatoskr.<subdomain>.workers.dev` が入口になる。この時点では **まだ誰でも開ける**が、
Access の値が空なので `/api/*` は全て 401 になり、記事は出ない。

### Cloudflare Access を掛ける（どちらの道でも要る）

Zero Trust ダッシュボード → **Access → Applications → Create new application → Self-hosted**。

| 項目                           | 値                                                             |
| ------------------------------ | -------------------------------------------------------------- |
| Application name               | `ratatoskr`                                                    |
| Destinations → Public hostname | `ratatoskr.<subdomain>.workers.dev`（デプロイで確定した入口）  |
| Identity providers             | Accept all available identity providers（または One-time PIN） |
| Policies                       | Action = Allow / Include = Emails → 自分のアドレス             |

**Workers & Pages の Worker → Access タブにある「Protect this Worker behind Access」は使わない。**
ホスト名ではなく Worker を宛先にするアプリが作られ、こちらの手元では PIN のメールが永久に届かない
状態になった（Destinations の preview が空のまま作られる）。ホスト名を宛先にした Self-hosted なら素直に通る。

作ったアプリの **Application Audience (AUD) Tag** と、Zero Trust のチームドメイン
（`<team>.cloudflareaccess.com`。ログイン画面の URL のホスト部分でも分かる）を Worker に入れる。

- 手元から入れたなら `.prod.vars` に書いて、もう一度 `npm run deploy`

  ```
  ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
  ACCESS_AUD=<AUD Tag>
  ```

- ボタンで入れたなら **Settings → Build → Build Variables and Secrets** に同じ名前の 2 つを
  置いて、もう一度ビルドを回す（Worker の設定に直接入れても、次のビルドで空に戻る）

Worker は `Cf-Access-Jwt-Assertion` の JWT を、このチームドメインが配る公開鍵で検証し、
`aud` が一致するものだけ通す（`src/lib/auth.ts`）。
**`ACCESS_AUD` を間違えると全ての API が 401 になる**ので、入れた後に画面を開いて記事が出ることを確かめる。

### 自分のドメインで開く（任意。手元からのデプロイのみ）

Cloudflare に置いてあるドメインのサブドメインを入口にするなら、`.prod.vars` にホスト名を足す。

```
CUSTOM_DOMAIN=rss.example.com
```

`npm run deploy` がこのホスト名を Custom Domain にし（DNS と証明書は Cloudflare が用意する）、
**workers.dev とプレビュー URL を閉じる**。Access は入口のホスト名ごとに掛けるので、
入口を 2 つ開けておくと、Access を掛け忘れた側が素通しになりうるため。

workers.dev から移すときは次の順にする。逆にすると、新しいホスト名が Access 無しで開く時間ができる。

1. Access のアプリの Destinations に新しいホスト名を足す（AUD は変わらないので `.prod.vars` の
   Access の値はそのまま）
2. `.prod.vars` に `CUSTOM_DOMAIN` を書いて `npm run deploy`
3. 新しいホスト名で開いて記事が出ることを確かめたら、Destinations から workers.dev のホスト名を外す

入口のオリジンが変わるので、**ブックマークレットは画面から作り直す**（古いものは workers.dev を指している）。
スマートフォンのホーム画面に置いた分も置き直す。購読や既読はサーバにあるので引き継がれる。

### メールマガジンを受け取る（任意）

Cloudflare Email Routing で受けたメールを、Worker が送信者ごとのフィードに入れる。
Cloudflare に置いてあるドメインが要る。

1. Cloudflare のダッシュボードで、そのドメインの Email Routing を有効にする
2. Routing rules で受け取り用のアドレス（例: `rss@example.com`）を作り、
   Action を「Send to a Worker」にして `ratatoskr` を選ぶ
3. `.prod.vars` に同じアドレスを書いて `npm run deploy`（ボタン経由ならビルドの環境変数に置く）

   ```
   EMAIL_ADDRESS=rss@example.com
   ```

4. Gmail などで、購読しているメールマガジンをこのアドレスへ転送する
   （Gmail なら転送先の確認メールも記事として届くので、その本文のリンクで確かめる）

**このアドレス以外に届いたメールは断る。** `EMAIL_ADDRESS` が空（既定）なら全て断る。
要らない送信者のフィードは購読管理画面で「停止」にする。解除すると次のメールで作り直される。

### 記事を MCP で読む（任意）

取り込んだ記事を、MCP のクライアント（Claude のカスタムコネクタなど）から読めるようにする。
接続先の URL は `https://<入口のホスト名>/mcp`（Streamable HTTP）。**読み取り専用**で、既読やピンは変えない。

| ツール                 | すること                                                                     |
| ---------------------- | ---------------------------------------------------------------------------- |
| `list_feeds`           | フィードの一覧と、最後に取得した時刻・エラー                                 |
| `list_recent_articles` | 取り込んだ時刻が期間内の記事。`next_cursor` を辿れば漏れなく拾える           |
| `search_articles`      | タイトルか本文に語を含む記事（部分一致、空白区切りは AND）                   |
| `get_article`          | 全文を Markdown で。本文中のリンクの一覧も返す。`article_id` か URL で引ける |

既読で保持期間（30 日）を過ぎた記事は消えているので、どのツールでも引けない。

**認証は Access ではなく Bearer トークンで行う**（コネクタは Access のログインを通れないため）。

1. トークンを作り、その SHA-256 を `.prod.vars` に書いて `npm run deploy`
   （ボタン経由ならビルドの環境変数に置く）。**平文のトークンは Worker に置かない**

   ```bash
   token=$(openssl rand -hex 32)
   echo "$token"                          # コネクタに渡す。どこかに控えておく
   printf %s "$token" | sha256sum         # 64 文字の 16 進を下の値にする
   ```

   ```
   MCP_TOKEN_SHA256=<sha256sum の出力の 16 進>
   ```

2. Zero Trust ダッシュボードで、`/mcp` だけ Access を外すアプリを足す。
   **Access → Applications → Create new application → Self-hosted**

   | 項目                           | 値                                                   |
   | ------------------------------ | ---------------------------------------------------- |
   | Application name               | `ratatoskr-mcp`                                      |
   | Destinations → Public hostname | 上の「Access を掛ける」と同じホスト名、Path に `mcp` |
   | Policies                       | Action = **Bypass** / Include = Everyone             |

   パスを指定したアプリは、ホスト名全体のアプリより優先される。`/mcp` 以外（画面と `/api`）は
   今までどおり Access の後ろに残る

3. コネクタに URL と、ヘッダ `Authorization: Bearer <トークン>` を設定する

`MCP_TOKEN_SHA256` が空（既定）なら `/mcp` は全て 401 を返す。トークンを替えるときは、
新しいトークンで 1 からやり直す（古いトークンはその時点で通らなくなる）。
開発サーバでは `/api` と同じく認証を飛ばすので、`http://localhost:<ポート>/mcp` をそのまま叩ける。

### 動いていることを確かめる

```bash
# Access が掛かっていれば、ログイン画面へのリダイレクトか 403 が返る。
# 200 で {"ok":true} が読めるなら、まだ誰でも中身に触れる状態
curl -sS -o /dev/null -w '%{http_code}\n' https://<ホスト名>/api/health

npx cf observability tail --worker ratatoskr   # cron の実行ログ（crawl / purge）を眺める
```

`/api/health` はアプリ側では認証を通していない（Access の設定を壊したときに切り分けられるように）。
外から触れないのは Access が前段で止めているからで、**そこが外れていれば素通しになる**ので、上の確認は必ず行う。
そのうえでブラウザで開き、Access のログインを通した先で記事が読めることまで見る。

購読は画面の「購読管理」から追加するか、他のリーダーから書き出した OPML を取り込む。
記事が入るのは次の定期取得（5 分毎の cron）だが、追加した分はその場で 1 回取りに行く。

### 定期実行

`cloudflare.config.ts` の `triggers` に 2 つ登録してある。デプロイと同時に有効になる
（デプロイの出力の `schedule:` の行で確かめられる）。

| cron          | 仕事                                        |
| ------------- | ------------------------------------------- |
| `*/5 * * * *` | フィードの取得（1 回 20 フィードまで）      |
| `23 17 * * *` | 保持期間を過ぎた既読記事の削除（02:23 JST） |

無料プランは **1 アカウントあたり cron 5 個まで**なので、他の Worker と合わせて足りなければ
デプロイの最後で「Cron schedules」だけが失敗する（Worker 本体は上がっている）。

### 消してしまったときの戻し方

Worker を消すと、それに紐づく設定も一緒に消える。D1 は別のリソースなので残る。
`.prod.vars` さえ手元にあれば、次の 1 つで完全に戻せる。

```bash
npm run deploy   # Worker・cron・Access の値がまとめて復旧する
```

Access のアプリケーションは Worker とは別に残るので、作り直す必要はない
（ただし作り直した場合は AUD が変わるので `.prod.vars` を更新する）。

## バックアップ

**失うと取り返しがつかないのは「購読リスト・既読位置・ピン」の 3 つだけ**で、記事本文はフィードから入り直す。
この前提で、次の 3 段を用意する。

| 手段                               | 守れる範囲                                          | 復旧の粒度       |
| ---------------------------------- | --------------------------------------------------- | ---------------- |
| D1 Time Travel                     | 直近 30 日（Workers 無料プランは 7 日）の任意の時点 | データベース全体 |
| `wrangler d1 export` の SQL ダンプ | 取った時点                                          | データベース全体 |

下のコマンドの `<ID>` は `.prod.vars` の `D1_DATABASE_ID`（cf の D1 のコマンドは ID しか受け付けない）。
| OPML の書き出し | 購読リストのみ | 購読の URL・名前・フォルダ |

### 事故ってから 30 日以内なら Time Travel

D1 は自動で履歴を持っている。バックアップを取っていなくても、時点を指定して戻せる。

```bash
npx cf d1 time-travel get-bookmark <ID>                        # いまのブックマーク
npx cf d1 time-travel restore <ID> --timestamp <ISO8601> --dry-run  # 戻す先を確かめる
npx cf d1 time-travel restore <ID> --timestamp <ISO8601>
```

**restore は上書き**なので、戻す前に下のダンプを取っておく（戻した後に「やっぱり戻す前が良かった」が効かなくなる）。

### 手元に置く定期ダンプ

```bash
npx wrangler d1 export ratatoskr --remote --output "backup-$(date +%Y%m%d).sql"
```

cf 1.1 には D1 を SQL に書き出すコマンドが無いので、ここだけ wrangler を `npx` で呼ぶ
（依存には入れていない。ログインは cf とは別に `npx wrangler login` が要る）。
データベース名で指すので、ボタンで入れた場合は `<Worker 名>-db` にする。

30 日を超えて遡りたいとき（うっかり大量の購読を解除した、など）はこれしかない。月 1 回も取れば足りる。
`--no-data` を付ければスキーマだけ、`--no-schema` なら中身だけ取れる。

### 購読リストだけの控え

画面の購読管理から **OPML を書き出す**（`GET /api/opml`）。
リーダーを乗り換えるときも、まっさらな環境に入れ直すときもこれが起点になる。既読位置とピンは含まれない。

## ライセンス

MIT License（[LICENSE](LICENSE)）。
