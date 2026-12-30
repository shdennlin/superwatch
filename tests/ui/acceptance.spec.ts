import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { LONG_PATH } from './fixtures';

const SHOTS = '.test-out/ui-results/screenshots';
mkdirSync(SHOTS, { recursive: true });
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });

/** WCAG relative-luminance contrast of two computed `rgb(...)` colours. */
function contrast(a: string, b: string): number {
  const lum = (rgb: string) => {
    const [r, g, bl] = (rgb.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function guard(page: Page) {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    if (!r.url().startsWith('http://127.0.0.1:4173/')) problems.push(`remote request: ${r.url()}`);
  });
  return problems;
}

for (const theme of ['light', 'dark', 'hc']) {
  test(`${theme} theme: readable text, visible focus, screenshots recorded`, async ({ page }) => {
    const problems = guard(page);
    await page.goto(`/harness.html?fixture=twelve-repositories&theme=${theme}`);
    await expect(page.getByRole('table', { name: 'Repositories' })).toBeVisible();
    const colours = await page.evaluate(() => {
      const body = getComputedStyle(document.body);
      const cell = getComputedStyle(document.querySelector('td[data-column="branch"]')!);
      return { fg: body.color, bg: body.backgroundColor, cell: cell.color };
    });
    expect(contrast(colours.fg, colours.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(colours.cell, colours.bg)).toBeGreaterThanOrEqual(4.5);
    await tab(page, 'Overview').focus();
    const outline = await tab(page, 'Overview').evaluate((n) => getComputedStyle(n).outlineStyle);
    expect(outline).not.toBe('none');
    await page.screenshot({ path: `${SHOTS}/overview-${theme}.png`, fullPage: true });
    await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/repository-${theme}.png`, fullPage: true });
    expect(problems).toEqual([]);
  });
}

test('a large editor font keeps graph rows aligned and unclipped', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&font=22');
  // Superwatch is 14px by default; superwatch.fontSize = null follows VS Code's (here 22px) UI font.
  await page.evaluate(() => window.__send({ version: 1, type: 'appearance', fontSize: null }));
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const svg = page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes');
  const rows = page.getByRole('group', { name: 'Commit graph' }).getByRole('button', { name: /^[0-9a-f]{7} / });
  await expect(rows).toHaveCount(6);
  for (let i = 0; i < 6; i++) {
    const node = (await svg.locator('[data-node]').nth(i).boundingBox())!;
    const row = (await rows.nth(i).boundingBox())!;
    expect(Math.abs((node.y + node.height / 2) - (row.y + row.height / 2))).toBeLessThan(3);
    expect(row.height).toBeGreaterThanOrEqual(22 * 1.4);
  }
  await page.screenshot({ path: `${SHOTS}/repository-large-font.png`, fullPage: true });
});

test('narrow and wide viewports scroll instead of dropping columns or cards', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  const table = page.getByRole('table', { name: 'Repositories' });
  await expect(table.getByRole('columnheader')).toHaveCount(8);
  await tab(page, 'All Wall').click();
  await expect(page.getByRole('article', { name: /^Repository / })).toHaveCount(14);
  const narrowColumns = await page.locator('.wall').evaluate((n) => getComputedStyle(n).gridTemplateColumns.split(' ').length);
  expect(narrowColumns).toBe(1);
  await page.screenshot({ path: `${SHOTS}/wall-narrow.png`, fullPage: true });
  await page.setViewportSize({ width: 1600, height: 900 });
  const wideColumns = await page.locator('.wall').evaluate((n) => getComputedStyle(n).gridTemplateColumns.split(' ').length);
  expect(wideColumns).toBeGreaterThanOrEqual(4);
  await page.screenshot({ path: `${SHOTS}/wall-wide.png`, fullPage: true });
});

test('many tabs stay reachable: the tablist scrolls the active tab into view and the picker lists all', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 800 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  const paths = ['services/m01', 'services/m02', 'services/m03', 'services/m04', 'services/m05', 'services/m06',
    'tools/m07', 'tools/m08', 'tools/m09', 'tools/m10', 'tools/m11', 'services/m03/script/tools'];
  for (const path of paths) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
    await expect(tab(page, path)).toHaveAttribute('aria-selected', 'true');
  }
  const list = page.getByRole('tablist', { name: 'Pages' });
  const active = await tab(page, 'services/m03/script/tools').boundingBox();
  const box = await list.boundingBox();
  expect(active!.x + active!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
  await expect(list.getByRole('tab')).toHaveCount(14);
  await page.screenshot({ path: `${SHOTS}/many-tabs.png` });
});

test('long Unicode names truncate visually but keep full accessible text', async ({ page }) => {
  const problems = guard(page);
  await page.goto('/harness.html?fixture=long-names');
  await expect(page.locator(`th[data-path="${LONG_PATH}"]`)).toContainText(LONG_PATH);
  await page.getByRole('button', { name: `Open ${LONG_PATH}`, exact: true }).click();
  const row = page.getByRole('group', { name: 'Commit graph' }).getByRole('button', { name: /修正/ });
  await expect(row).toBeVisible();
  const label = await row.getAttribute('aria-label');
  expect(label).toContain('<b>markup</b>');
  expect(label!.length).toBeGreaterThan(100);
  const fits = await page.locator('.repository').evaluate((n) => n.scrollWidth <= n.clientWidth + 1);
  expect(fits).toBe(true);
  await tab(page, 'All Wall').click();
  const card = page.getByRole('article', { name: `Repository ${LONG_PATH}` });
  expect(await card.evaluate((n) => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: `${SHOTS}/long-names.png`, fullPage: true });
  expect(problems).toEqual([]);
});

test('keyboard only: reach the mode control, switch to pointer and back', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(tab(page, 'services/m04')).toHaveAttribute('aria-selected', 'true');
  // The page moves the focus to the HEAD row once its history arrives; go on after that.
  await expect(page.locator('.repository.full button.commit:focus')).toBeVisible();
  const recent = page.getByRole('radio', { name: 'Recent' });
  await recent.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: 'Pointer' })).toBeChecked();
  await expect(page.getByLabel('Rows above and below the pointer')).toBeVisible();
  await page.getByRole('radio', { name: 'Pointer' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('radio', { name: 'Recent' })).toBeChecked();
});

test('the mode control keeps the focus through a redraw', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(page.locator('.repository.full button.commit:focus')).toBeVisible();
  await page.getByRole('radio', { name: 'Recent' }).focus();
  await page.evaluate(() => window.__send({ version: 1, type: 'trust', trusted: true }));
  await expect(page.getByRole('radio', { name: 'Recent' })).toBeFocused();
});

test('status is conveyed by text, not colour alone', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const table = page.getByRole('table', { name: 'Repositories' });
  for (const marker of ['✗ not on base', '? shallow', '⚠ unpushed', 'unavailable']) {
    await expect(table.getByText(marker).first()).toBeVisible();
  }
  // A bare ✓ is named in words.
  await expect(table.getByRole('img', { name: 'on base', exact: true }).first()).toBeVisible();
  // Status marks carry their words as accessible names.
  for (const words of ['clean', '3 staged, 15 modified, 4 untracked']) {
    await expect(table.getByRole('img', { name: words, exact: true }).first()).toBeVisible();
  }
});

test('an idle page sends nothing and needs no poll of its own', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  await expect(page.getByRole('article', { name: /^Repository / })).toHaveCount(14);
  const before = await page.evaluate(() => window.__posted.length);
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => window.__posted.length)).toBe(before);
});

test('the Overview indents nested modules and worktrees under their parents', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const padding = (selector: string) => page.locator(selector).first().evaluate((n) => parseFloat(getComputedStyle(n).paddingLeft));
  const root = await padding('th[data-path="."]');
  const child = await padding('th[data-path="services/m03"]');
  const nested = await padding('th[data-path="services/m03/script/tools"]');
  const worktree = await padding('tr[data-kind="worktree"] th');
  expect(child).toBeGreaterThan(root);
  expect(nested).toBeGreaterThan(child);
  expect(worktree).toBeGreaterThan(child);
});
