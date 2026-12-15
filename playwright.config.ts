import { defineConfig, devices } from '@playwright/test';

/**
 * E2E はキーバインドの確認が目的なので、API はテスト側でモックする（Worker と D1 の
 * 振る舞いは Vitest 側で見ている）。
 *
 * 開発サーバも preview も、vite の中で Worker が動く（@cloudflare/vite-plugin）。
 * RATATOSKR_E2E で Workers AI のリモート接続を止める。繋ぎに行くだけで Cloudflare の
 * ログインが要り、CI では起動できない（vite.config.ts）。webServer は
 * この process.env を引き継ぐ
 */
process.env.RATATOSKR_E2E ??= '1';
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // **CI でもやり直さない。** ここを不安定にしていた 1 件は実装の側の不具合だった
  // （u で未読に戻した記事が、本体を後から受け取ってもリストに載らない）。やり直すと
  // 同じ種類の再発が緑に埋もれる。別の要因で落ちるようになったら、その原因ごと直す
  retries: 0,
  // 1 つの dev サーバを全ワーカーで共有しているので、並列度を上げても速くならず、
  // 起動待ち（IndexedDB の読み出し + bootstrap）が詰まって落ちる。CPU 数任せにしない。
  //
  // **本数が増えたら下げる。** issue #7 で 5 本足したところ 4 では 3 回に 1 回ほど
  // 起動待ちで落ちるようになった（落ちる先は毎回違う）。3 なら安定する。
  // GitHub のランナーは 2 コアなので、そこでは 1 段下げる
  workers: process.env.CI ? 2 : 3,
  reporter: 'list',
  use: {
    // retries が 0 なので on-first-retry では何も残らない。落ちた回のトレースを残す
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: /pwa\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:5173' },
    },
    {
      /**
       * Service Worker は本番ビルドにだけ登録される（web/src/main.ts）。開発サーバでは
       * 動かないので、組み上げた dist を preview で配って当てる。
       * オフライン起動と画像の控えは、ここでしか壊れに気付けない
       */
      name: 'pwa',
      testMatch: /pwa\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:4173' },
    },
  ],
  webServer: [
    {
      // cf dev ではなく vite を直接起動する。cf dev は vite を別のプロセスグループで起動するので、
      // テストが終わっても vite が残り、Playwright が終了しない（kan/fushihara.net#69）
      command: 'npm run dev',
      url: 'http://localhost:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      // 組み直してから配る。古い dist に当てると、直したはずの Service Worker が
      // 試されないまま緑になる
      command: 'npm run build && npm run preview -- --port 4173 --strictPort',
      url: 'http://localhost:4173',
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
