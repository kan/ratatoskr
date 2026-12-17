import { fileURLToPath, URL } from 'node:url';
import { build, defineConfig, loadEnv, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { bindings } from 'cf/config';

/**
 * 画面と Worker を 1 つの Vite でビルドし、開発時も 1 つのサーバで動かす
 * （@cloudflare/vite-plugin。Worker は vite の中の workerd で動き、/api も同じポートで答える）。
 * Worker の設定は cloudflare.config.ts。
 *
 * **このファイルと index.html は repo のルートに置く。** vite-plugin 2.0 は Vite の root で
 * cloudflare.config.ts を探し、Deploy to Cloudflare のボタンは repo のルートの
 * cloudflare.config.ts を見て cf の repo と判断する（issue #62）。画面のソースは web/ のまま。
 *
 * ビルドの出力は .cloudflare/output/（cf deploy がそのまま上げる形）。
 */

const underRoji = Boolean(process.env.ROJI_URL && process.env.PORT);
/** Playwright の下か（playwright.config.ts が立てる） */
const e2e = process.env.RATATOSKR_E2E === '1';

/** repo のルートからの絶対パス */
const fromRoot = (path: string) => fileURLToPath(new URL(`./${path}`, import.meta.url));

const alias = {
  '@': fromRoot('web/src'),
  '@shared': fromRoot('shared'),
};

/**
 * 開発サーバで /api の要求のホスト名を localhost に書き換える。
 *
 * Access の検証を飛ばす開発用のバイパスは localhost 宛の要求にしか効かない
 * （src/lib/auth.ts。デプロイ先に紛れ込んでも素通しにしないため）。roji の URL
 * （ratatoskr.<ドメイン>）で開くと、そのホスト名のまま Worker に届いて /api が全て 401 になる。
 * **cloudflare() より前に置く。** ミドルウェアは登録順に通るので、後ろでは Worker に渡った後になる
 */
function apiHostToLocalhost(): Plugin {
  return {
    name: 'ratatoskr:api-host-to-localhost',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        // ポートは付けない。Worker はホスト名しか見ず、5173 が埋まって vite が逃げたときに
        // 設定のポートを書くと食い違う
        // MCP（/mcp）も同じバイパスを使う（src/mcp/server.ts）
        if (req.url?.startsWith('/api/') || req.url === '/mcp') req.headers.host = 'localhost';
        next();
      });
    },
  };
}

/**
 * Service Worker を画面のビルドの出力へ sw.js として組み込む。
 *
 * **画面のビルドの中で組む。** Deploy to Cloudflare のボタンは `cf build`（= vite build）しか
 * 実行しないので、別のコマンドに分けると、ボタンで入れたサイトには sw.js が無くなる。
 *
 * public/ に素の js を置く手もあるが、それだと型が付かず、先読みと共有している
 * キャッシュ名（web/src/lib/sw-policy.ts）も import できない。名前がずれると
 * 「先読みした画像がオフラインで出ない」という、誰も気付けない壊れ方をする。
 * 画面の入力に足す手も取れない。画面と共有する部品が別の chunk に切り出され、sw.js から
 * import されるが、iife の Service Worker は import できない。
 *
 * 出力名は固定する。Service Worker は登録した URL がそのままスコープになるので、
 * ハッシュを付けると差し替えのたびに別物として登録されてしまう。
 * 形式は iife。ES モジュールの Service Worker は登録側で type: 'module' が要り、
 * 対応していないブラウザが残っている。
 */
function serviceWorker(): Plugin {
  return {
    name: 'ratatoskr:service-worker',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'client',
    async writeBundle(options) {
      await build({
        configFile: false,
        logLevel: 'warn',
        resolve: { alias },
        build: {
          outDir: options.dir,
          // 画面の出力の後に足す。消すと画面の出力ごと消える
          emptyOutDir: false,
          rollupOptions: {
            input: fromRoot('web/src/sw.ts'),
            output: { entryFileNames: 'sw.js', format: 'iife' },
          },
        },
      });
    },
  };
}

function worker(command: 'build' | 'serve', isPreview: boolean) {
  return cloudflare({
    // Access の検証を飛ばすバイパスは開発サーバにだけ渡す。この関数はビルドでも
    // 呼ばれるので、serve のときに限る（ビルドに混ざるとデプロイされる）。
    // cloudflare.config.ts に載せないのも、デプロイに含めないため
    config:
      command === 'serve'
        ? (config) => ({
            ...config,
            worker: {
              ...config.worker,
              env: { ...config.worker.env, ACCESS_DEV_BYPASS: bindings.text('true') },
            },
          })
        : undefined,
    // E2E では保存しない（メモリ上の空の D1）。fixtures がモックしていない /api が
    // 開発者の手元の D1 に書き込むのを避ける。それ以外は既定の .cloudflare/state で、
    // cf d1 … --local と同じ D1 を見る（cloudflare.config.ts のダミーの ID）
    ...(e2e ? { persistState: false } : {}),
    // デバッガのポートは OS に選ばせる（0）。既定は 9229 から順に空きを探すので、同じ PC で
    // 動く他の vite-plugin（他のプロジェクトの開発サーバや vite preview）と 9229 の近辺で
    // 取り合いになり、確かめてから待ち受けるまでの間に取られて起動に失敗する
    inspectorPort: 0,
    // Workers AI は必ずリモートに繋ぎに行く。繋ぎに行くだけで Cloudflare のログインが要るので、
    // 要らない場面では繋がない。E2E は API をモックするので Worker は呼ばれず、CI には
    // ログインが無い（playwright.config.ts が立てる）。preview は Service Worker と
    // オフライン動作を見るためのもので、記事の取得や AI は要らない
    remoteBindings: !e2e && !isPreview,
  });
}

export default defineConfig(({ command, mode, isPreview = false }) => {
  // repo のルートの .env（Access の Service Token。.env.sample）を process.env へ読み込む。
  // Vite は .env を import.meta.env（VITE_ で始まるもの）にしか読まない。リモートの
  // binding へ繋ぐ処理は process.env を見るので、ここで渡す。
  // 既に環境変数にある値は loadEnv がそちらを優先する
  Object.assign(process.env, loadEnv(mode, fromRoot(''), 'CLOUDFLARE_'));
  return {
    // 静的ファイル（アイコンと manifest）。ビルドで画面の出力へ写され、Static Assets として上がる
    publicDir: 'web/public',
    plugins: [
      vue(),
      tailwindcss(),
      // vitest の web のプロジェクト（vitest.config.ts）はこの設定を引き継ぐが、素の Node で
      // ストアを試すだけなので Worker は要らない。Worker のテストは @cloudflare/vitest-plugin が動かす
      ...(process.env.VITEST
        ? []
        : [apiHostToLocalhost(), worker(command, isPreview), serviceWorker()]),
    ],
    resolve: { alias },
    server: {
      // roji run の下（npm run dev:roji）では roji が選んだ PORT で待つ。roji はそのポートへ
      // 転送するので、**動かれると繋がらない。** 使用中なら起動に失敗させる。
      // そうでなければ 5173 で、埋まっていれば vite が次へ逃げる
      port: underRoji ? Number(process.env.PORT) : 5173,
      strictPort: underRoji,
      // 全インタフェースで待つ。WSL2 の既定（NAT）では、Windows のブラウザが解決する
      // localhost (::1) と、vite の既定の待ち受け先 (127.0.0.1) が食い違って繋がらない。
      // 0.0.0.0 なら localhost 転送でも WSL の IP 直打ちでも届く
      host: true,
      // vite は *.localhost を自分で通すが、roji のドメインはそれ以外のこともある
      allowedHosts: underRoji && process.env.ROJI_HOST ? [process.env.ROJI_HOST] : undefined,
      fs: {
        // **.prod.vars（本番の D1 の ID と Access の値）を配らない。** Vite の root が repo のルート
        // なので、塞がないと `GET /.prod.vars` に中身を返す（host: true で LAN からも届く）。
        // 指定すると既定（.env 系、証明書、.git）を置き換えるので、それも並べる
        deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '.prod.vars', '.dev.vars'],
      },
    },
  };
});
