import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // A synthetic daemon must not inspect the developer's installed CLI on startup.
    env: { HM_AGY_SIGNATURE_PREWARM: '0' },
    // Exercise the native ESM cache and file URLs used by the desktop daemon.
    server: { deps: { external: [/\.[cm]?js\?revision=[a-f0-9]{64}$/] } },
    fileParallelism: false,
    maxWorkers: 2,
    // Integration cases start plugin processes and real shells on Windows.
    testTimeout: 60_000,
  },
});
