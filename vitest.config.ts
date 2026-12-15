import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

// Worker のユニットテストは実際の workerd 上で走らせる。
// バインディングは cloudflare.config.ts から取り（mode は test。vars は空、D1 はローカル用）、
// D1 は miniflare がテスト用にメモリ上へ作るので、ローカル・本番の D1 は汚さない。
//
// web 側のストアは workerd に載せる意味がないので、素の Node で別プロジェクトとして
// 走らせる。エイリアス（@ / @shared）は vite.config.ts の定義を引き継ぐ。

// スキーマは Worker 自身の手順で当てる（src/test/setup.ts）。ここで CLI と同じ読み方をした
// migrations/ を渡すのは、Worker の埋め込みと食い違わないかを見るため（src/db/migrate.test.ts）
const migrations = await readD1Migrations('./migrations');

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            config: './cloudflare.config.ts',
            // Workers AI（M7 の全文取得）は必ずリモートに繋ぎに行くバインディングで、
            // 有効にしたままだとテストが Cloudflare への接続を張り、認証が要るうえに
            // 終了時にプロセスが残る。テストは AI を差し替えて呼ぶ（choose.test.ts）ので、
            // ここでは繋がせない
            remoteBindings: false,
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: migrations,
                // 認証のバイパスはテストでも明示的に立てる（開発サーバと同じく、
                // cloudflare.config.ts には載せない）
                ACCESS_DEV_BYPASS: 'true',
              },
            },
          }),
        ],
        test: {
          name: 'worker',
          include: ['src/**/*.test.ts'],
          setupFiles: ['./src/test/setup.ts'],
        },
      },
      {
        extends: './vite.config.ts',
        test: {
          name: 'web',
          include: ['web/src/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
});
