import { bindings, defineConfig, triggers } from 'cf/config';
import { prodVars } from './scripts/prod-vars.mjs';

/**
 * Worker の設定（cf と @cloudflare/vite-plugin 2.0 が読む。issue #62）。
 *
 * **このリポジトリは公開なので、アカウント固有の値（D1 の ID、Access の値、入口のホスト名）を
 * ここに書かない。** mode で出どころを分ける。
 *
 * | mode | 使う場面 | D1 の ID | vars の値 |
 * |---|---|---|---|
 * | `deploy` | 手元からのデプロイ（`npm run deploy`） | `.prod.vars` か環境変数（必須） | 同じ所から（必須） |
 * | `production` | Deploy to Cloudflare のボタン、`npm run build` | ビルドの環境変数。無ければ名前も ID も書かない（初回のデプロイで `<Worker 名>-db` が作られる） | ビルドの環境変数（無ければ空） |
 * | それ以外 | 開発サーバ（`development`）、テスト（`test`） | ローカル用のダミー | 空 |
 *
 * - **ボタンは `--mode` を付けずに `cf build` を実行する**ので、`production` はボタンのための形にする。
 *   ボタンの文書は「binding にリソースの ID を書くと利用者のアカウントで失敗する」としている
 * - **`.prod.vars` を読むのは `deploy` だけ。** 開発サーバとテストに本番の値を入れない（#54）
 * - ローカルの D1 は ID から保存先のファイルが決まる。開発サーバと `cf d1 … --local` が同じ D1 を
 *   見るように、ダミーの ID を書く（UUID v4 の形でないと cf が断る。kan/game#23）
 * - マイグレーションは Worker が自分で当てる（src/db/migrate.ts）。`migrations_dir` に当たる
 *   設定は無く、要らない
 */

/**
 * ローカル用の D1 の ID。本物の D1 を指さない。package.json の db:console も同じ値を
 * 持つ（一致は src/index.test.ts で見ている）
 */
const LOCAL_DATABASE_ID = '00000000-0000-4000-8000-000000000000';

/**
 * 置かなくても止めない vars。使わなければ空のままで困らない機能の設定だけを入れる。
 * 後から足した機能のために、既存の .prod.vars の書き足しを強いないため
 * （EMAIL_ADDRESS はメールマガジンの取り込み。空ならメールを全て断る。issue #41。
 * MCP_TOKEN_SHA256 は記事を読み取る MCP サーバのトークン。空なら /mcp は全て 401。issue #59）
 */
const OPTIONAL_VARS = new Set(['EMAIL_ADDRESS', 'MCP_TOKEN_SHA256']);

export default defineConfig(({ mode }) => {
  const deploy = mode === 'deploy';
  const remote = deploy || mode === 'production';
  const valueOf = prodVars({ fromFile: deploy });

  /**
   * vars の値。**secret ではなく vars なのは、デプロイのたびに必ず渡す運用だから。** secret は
   * 「渡さなければ前の版から引き継ぐ」仕組みで、Worker がまだ無い初回デプロイでは引き継ぎ元が無く
   * 止まる。毎回渡すなら secret を選ぶ利点（消えない）は得られず、初回が詰む欠点だけが残る
   */
  const text = (name: string) => {
    if (!remote) return bindings.text('');
    const value = valueOf(name);
    // 手元からのデプロイで値が無いのは、たいてい .prod.vars の書き忘れ。そこで止める。
    // ボタン経由では値の置き場がビルドの設定しか無く、初回は当然まだ入っていないので進める
    if (deploy && value === undefined && !OPTIONAL_VARS.has(name)) {
      throw new Error(
        `${name} の値が .prod.vars にも環境変数にも無い。.prod.vars に「${name}=値」の行を足す。` +
          '値がまだ分からない段階なら「名前=」と空で置いてよい（空で上げると /api/* は全て 401 になる）',
      );
    }
    // 止めはしないが、黙って空で上げない。.prod.vars は git 管理外で PC ごとに中身がずれるので、
    // 別の PC で足した値をこのデプロイで消していることがある（MCP のトークンが消えて 401 になった）
    if (deploy && value === undefined) {
      console.warn(
        `警告: ${name} の行が .prod.vars にも環境変数にも無いので、空で上げる。` +
          '本番に値が入っていれば消える。使わないなら .prod.vars に' +
          `「${name}=」と空で置くと、この警告は出ない`,
      );
    }
    return bindings.text(value ?? '');
  };

  // production でも環境変数にあれば使う。cf へ移る前（2026 年 12 月まで）にボタンで入れた
  // クローンは、作った D1 の ID を wrangler.jsonc に持っていた。upstream を取り込むとそれが
  // 消えるので、ビルドの環境変数で同じ D1 を指し直せるようにする（README「ボタンで入れる」）
  const databaseId = remote ? valueOf('D1_DATABASE_ID') || undefined : LOCAL_DATABASE_ID;
  if (deploy && !databaseId) {
    throw new Error(
      'D1_DATABASE_ID が無い。.prod.vars に「D1_DATABASE_ID=<D1 の ID>」を置くか、環境変数で渡す' +
        '（アカウント固有の値なので git には入れない。README「デプロイ」を参照）',
    );
  }

  /**
   * 入口のホスト名（任意）。置くと Custom Domain にして workers.dev とプレビュー URL を閉じる。
   * Access は入口のホスト名に掛かるので、両方を開けたままにすると片方だけ素通しになりうる。
   * だから「どちらか一方」にしている。空文字は置いていないのと同じに扱う
   */
  const customDomain = remote ? valueOf('CUSTOM_DOMAIN') || undefined : undefined;
  if (customDomain !== undefined && !/^[a-z0-9.-]+$/i.test(customDomain)) {
    throw new Error(
      `CUSTOM_DOMAIN はホスト名だけを書く（https:// やパスは付けない）: ${customDomain}`,
    );
  }

  return {
    worker: {
      name: 'ratatoskr',
      compatibilityDate: '2026-08-15',
      entrypoint: './src/index.ts',
      observability: { enabled: true },
      ...(customDomain === undefined
        ? {}
        : { domains: [customDomain], workersDev: false, previewUrls: false }),
      // 静的アセットは Workers 側で配信する（Pages は使わない。docs/DESIGN.md §2）。
      // 中身は Vite の publicDir と画面のビルドの出力（vite.config.ts）
      assets: {
        // SPA なので、未知のパスは index.html にフォールバックする
        notFoundHandling: 'single-page-application',
        // /api/* は必ず Worker に渡す。single-page-application は「ナビゲーション要求
        // （Sec-Fetch-Mode: navigate）でアセットに一致しないもの」を Worker より先に
        // index.html へ倒す。これを指定しないと、リンクを踏んで開く経路（OPML の書き出し）
        // だけ API が index.html を返す。MCP の入口（/mcp）も同じ理由で必ず Worker に渡す
        runWorkerFirst: ['/api/*', '/mcp'],
      },
      // **src/cron.ts の CRAWL_CRON と RETENTION_CRON と同じ文字列にすること**（どちらの仕事かは
      // event.cron で振り分ける）。ずれていないことは src/index.test.ts で見ている。
      // src/cron.ts を import しないのは、開発サーバの Worker がそのファイルを読めなくなるため
      // （設定が読んだファイルを vite-plugin の Worker が「Failed to load url」で断る）
      triggers: [
        triggers.scheduled({ schedule: '*/5 * * * *' }),
        triggers.scheduled({ schedule: '23 17 * * *' }),
      ],
      env: {
        // Cloudflare Access の検証に使う 2 つと、メールマガジンを受け取る宛先
        ACCESS_TEAM_DOMAIN: text('ACCESS_TEAM_DOMAIN'),
        ACCESS_AUD: text('ACCESS_AUD'),
        EMAIL_ADDRESS: text('EMAIL_ADDRESS'),
        // 記事を読み取る MCP サーバの Bearer トークンの SHA-256（16 進）。平文は置かない
        // （ダッシュボードやビルドの設定に vars の値が見えるため。src/mcp/server.ts）
        MCP_TOKEN_SHA256: text('MCP_TOKEN_SHA256'),
        // **ID が無いとき（ボタンの初回）は名前も渡さない。** 名前を渡すと、cf はアカウントに
        // 同じ名前の D1 があればそれに繋ぐ（同じアカウントでボタンを押したら本番の D1 に
        // 繋がった。issue #62）。何も渡さなければ初回のデプロイで `<Worker 名>-db` が作られ、
        // 以降のビルドはこの Worker に繋がった D1 を使う
        DB:
          databaseId === undefined
            ? bindings.d1()
            : bindings.d1({ name: 'ratatoskr', id: databaseId }),
        // 全文取得のとき、記事ページのどこが本文かを 1 フィードにつき 1 回だけ判定させる
        // （M7。判定結果は feeds.full_text_selector に残し、以降の記事は呼ばずに引く）
        AI: bindings.ai({}),
        ASSETS: bindings.assets(),
      },
    },
  };
});
