import type { D1Migration } from '@cloudflare/vitest-plugin';

// vitest.config.ts が渡すテスト専用のバインディング。
// 本番の Env（cf workers types が作る .cloudflare/types/index.d.ts）には存在しない
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
