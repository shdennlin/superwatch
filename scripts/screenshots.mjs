// Screenshots for the README from the UI harness and its made-up data (`?fixture=demo`).
// Run: node scripts/build-webview.mjs --harness && node scripts/screenshots.mjs
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'docs', 'images');
await mkdir(out, { recursive: true });
const server = spawn(process.execPath, [join(root, 'tests/ui/server.mjs')], { stdio: 'ignore' });
const browser = await chromium.launch({ channel: 'chrome' });
try {
  await new Promise((resolve) => setTimeout(resolve, 800));
  const page = await browser.newPage({ viewport: { width: 1440, height: 820 }, deviceScaleFactor: 2 });
  await page.goto('http://127.0.0.1:4173/harness.html?fixture=demo');
  await page.getByRole('table', { name: 'Repositories' }).waitFor();
  const shot = async (name) => {
    await page.mouse.move(1439, 819);
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(out, `${name}.png`) });
  };
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('feature');
  // The table is shorter than the window: no empty space below it.
  await page.setViewportSize({ width: 1440, height: 640 });
  await shot('overview-feature');
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await page.locator('.card .commit').first().waitFor();
  await shot('all-wall');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Open web worktree checkout-redesign', exact: true }).click();
  await page.locator('.repository.full button.commit').nth(1).click();
  await shot('repository');
} finally {
  await browser.close();
  server.kill();
}
console.log(`screenshots: ${out}`);
