// The Worker's tests run inside Cloudflare's own local runtime (workerd), never a
// stand-in for it. The test configuration has no container: building the box's
// image needs Docker and belongs to the live run, so these tests cover the front
// door, the outbound swap and the keep-alive decision.
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.jsonc' },
      miniflare: {
        bindings: {
          PAIRING_TOKEN: 'test-pairing-token',
          DEEPSEEK_API_KEY: 'real-key',
          GH_TOKEN: 'gh-real',
          UNRELATED_SETTING: 'not-a-swap-secret',
        },
      },
    }),
  ],
  test: { testTimeout: 60_000, hookTimeout: 60_000 },
});
