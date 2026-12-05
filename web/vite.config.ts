import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';

/**
 * 画面と Worker を 1 つの Vite でビルドし、開発時も 1 つのサーバで動かす
 * （@cloudflare/vite-plugin。Worker は vite の中の workerd で動き、/api も同じポートで答える）。
 *
 * ビルドの出力は dist/client/（画面。Static Assets として上げる）と dist/worker/
 * （Worker と、wrangler deploy に渡す wrangler.json）。
 */

const underRoji = Boolean(process.env.ROJI_URL && process.env.PORT);
/** Playwright の下か（playwright.config.ts が立てる） */
const e2e = process.env.RATATOSKR_E2E === '1';

/** repo のルートからの絶対パス。configPath は vite の root ではなく、起動したディレクトリから引かれる */
const fromRepoRoot = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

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
        if (req.url?.startsWith('/api/')) req.headers.host = 'localhost';
        next();
      });
    },
  };
}

function worker(command: 'build' | 'serve', mode: string, isPreview: boolean) {
  loadRepoRootEnv(mode);
  return cloudflare({
    // **デプロイのビルドは、アカウント固有の値を差し込んだ設定から組む**
    // （scripts/deploy-config.mjs が書き出す。package.json の deploy）。vite-plugin は
    // ビルドの時点で設定を読み、出力の wrangler.json に焼き込むので、デプロイの時に
    // 差し替えることはできない
    configPath: fromRepoRoot(mode === 'deploy' ? 'wrangler.deploy.json' : 'wrangler.jsonc'),
    // Worker の出力先を dist/worker に固定する。既定は Worker の名前から決まり、
    // ボタンで名前を変えてクローンすると、wrangler deploy に渡すパス（package.json）とずれる
    viteEnvironment: { name: 'worker' },
    // Access の検証を飛ばすバイパスは開発サーバにだけ渡す。この関数はビルドでも
    // 呼ばれるので、serve のときに限る（ビルドに混ざると wrangler.json の vars に残る）。
    // wrangler.jsonc の vars に載せないのも、デプロイに含めないため
    config:
      command === 'serve'
        ? (config) => ({ vars: { ...config.vars, ACCESS_DEV_BYPASS: 'true' } })
        : undefined,
    // ローカルの D1 を npm run db:migrate（wrangler.jsonc のある repo のルートで動く）と
    // 同じ場所に置く。既定は vite の root（web/）の下で、マイグレーションの当たっていない
    // 空の D1 を開いてしまう
    // E2E では保存しない（メモリ上の空の D1）。fixtures がモックしていない /api が
    // 開発者の手元の D1 に書き込むのを避ける
    persistState: e2e ? false : { path: fromRepoRoot('.wrangler/state') },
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

/** repo のルートの .env（Access の Service Token。.env.example）を読み込む */
function loadRepoRootEnv(mode: string) {
  // vite-plugin は vite の root（web/）の .env しか読まない。wrangler の CLI はルートで
  // 動いていたのでルートの .env を読んでいた。置き場所を変えずに同じ値を渡す。
  // 既に環境変数にある値は loadEnv がそちらを優先する
  Object.assign(process.env, loadEnv(mode, fromRepoRoot(''), 'CLOUDFLARE_'));
}

export default defineConfig(({ command, mode, isPreview = false }) => ({
  plugins: [
    vue(),
    tailwindcss(),
    // vitest の web のプロジェクト（vitest.config.ts）はこの設定を引き継ぐが、素の Node で
    // ストアを試すだけなので Worker は要らない。Worker のテストは @cloudflare/vitest-plugin が動かす
    ...(process.env.VITEST ? [] : [apiHostToLocalhost(), worker(command, mode, isPreview)]),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@shared': fileURLToPath(new URL('../shared', import.meta.url)),
    },
  },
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
  },
}));
