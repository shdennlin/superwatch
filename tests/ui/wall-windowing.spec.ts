import { expect, test } from '@playwright/test';

// A 300-commit repository on the wall: only the rows near the card's viewport are in the
// DOM, but the card still scrolls through all 300.
const card = (page: import('@playwright/test').Page, path: string) => page.getByRole('article', { name: `Repository ${path}` });

test('a wall card paints only the rows near its viewport, not all of its history', async ({ page }) => {
  await page.goto('/harness.html?fixture=large&hostQueue=1');
  await page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(card(page, 'services/L01').locator('.commit').first()).toBeVisible();
  const rows = await card(page, 'services/L01').locator('.commit').count();
  // Measured before: 300 rows per card (7200 on the wall). A window of a few dozen is enough.
  expect(rows).toBeLessThan(60);
  expect(rows).toBeGreaterThan(10);
});

test('scrolling a card paints the rows that come into view; its scroll extent stays the full history', async ({ page }) => {
  await page.goto('/harness.html?fixture=large&hostQueue=1');
  await page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name: 'All Wall', exact: true }).click();
  const graph = card(page, 'services/L01').locator('.card-graph > .history');
  const last = '00000000000000000000000000000000' + (1 * 1000 + 1).toString(16).padStart(8, '0');
  await expect(card(page, 'services/L01').locator('.commit').first()).toBeVisible();
  // Not painted until the card is scrolled to it.
  await expect(card(page, 'services/L01').locator(`.commit[data-oid="${last}"]`)).toHaveCount(0);
  const extent = await graph.evaluate((n) => n.scrollHeight);
  expect(extent).toBeGreaterThan(300 * 20);
  await graph.evaluate((n) => { n.scrollTop = n.scrollHeight; });
  await expect(card(page, 'services/L01').locator(`.commit[data-oid="${last}"]`)).toHaveCount(1);
  expect(await graph.evaluate((n) => n.scrollHeight)).toBe(extent);
});

test('after scrolling to the middle, each painted row sits level with its graph node', async ({ page }) => {
  await page.goto('/harness.html?fixture=large&hostQueue=1');
  await page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name: 'All Wall', exact: true }).click();
  const c = card(page, 'services/L01');
  await expect(c.locator('.commit').first()).toBeVisible();
  const graph = c.locator('.card-graph > .history');
  // Row 150 of the 300 (newest first): the seed is 1300 - 150, its oid the hex of that.
  await graph.evaluate((n) => { n.scrollTop = 150 * 24; });
  const oid = (1300 - 150).toString(16).padStart(40, '0');
  await expect(c.locator(`.commit[data-oid="${oid}"]`)).toHaveCount(1);
  const row = await c.locator(`.commit[data-oid="${oid}"]`).boundingBox();
  const node = await c.locator(`svg.lanes [data-node="${oid}"] circle`).first().boundingBox();
  expect(Math.abs((row!.y + row!.height / 2) - (node!.y + node!.height / 2))).toBeLessThan(3);
});
