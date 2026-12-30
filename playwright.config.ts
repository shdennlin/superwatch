import { defineConfig } from '@playwright/test';

// Uses the locally installed Google Chrome; no Playwright browser download.
export default defineConfig({
  testDir: 'tests/ui',
  testMatch: '*.spec.ts',
  outputDir: '.test-out/ui-results',
  use: { baseURL: 'http://127.0.0.1:4173', channel: 'chrome', headless: true },
  webServer: {
    command: 'node tests/ui/server.mjs',
    url: 'http://127.0.0.1:4173/harness.html',
    reuseExistingServer: false,
  },
});
