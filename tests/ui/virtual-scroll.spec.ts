import { expect, test, type Page } from '@playwright/test';

/** A long commit graph only builds the rows near the view; everything that goes to a row
 * still works when that row is not built yet. */

const table = (page: Page) => page.locator('.repository.full .history');
const rows = (page: Page) => table(page).locator('button.commit');
const row = (page: Page, i: number) => table(page).getByRole('button', { name: new RegExp(`^\\w+ deep ${i}\\b`) });
const inView = (page: Page, i: number) => expect(row(page, i)).toBeInViewport();
/** Finds the table and scrolls it in one step inside the page: a redraw between the two
 * would leave the scroll on a table that is no longer shown. */
const scrollRows = (page: Page, i: number) => page.evaluate((at) => {
  const n = document.querySelector('.repository.full .history')!;
  n.scrollTop = at * parseFloat(getComputedStyle(n).getPropertyValue('--row'));
}, i);

/** 3000 commits; `headRow` is where the linked worktree's HEAD is. */
async function open(page: Page, headRow = 2000, name = 'services/m02') {
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.goto(`/harness.html?fixture=twelve-repositories&headRow=${headRow}&rows=3000`);
  await page.getByRole('button', { name: `Open ${name}`, exact: true }).click();
  await expect(rows(page).first()).toBeVisible();
}

test('only the rows near the view are built, and the table scrolls through all of them', async ({ page }) => {
  await open(page);
  expect(await rows(page).count()).toBeLessThan(200);
  const [height, row24] = await table(page).evaluate((n) => [n.scrollHeight, parseFloat(getComputedStyle(n).getPropertyValue('--row'))]);
  expect(height).toBeGreaterThan(3000 * row24);
  await scrollRows(page, 1500);
  await inView(page, 1505);
  await expect(table(page).locator('svg.lanes [data-node]').first()).toBeAttached();
  await scrollRows(page, 1_000_000); // past the end: the browser stops at the bottom
  await inView(page, 2999);
  await expect(row(page, 2999).locator('..')).toHaveAttribute('aria-posinset', '3000');
  await expect(row(page, 2999).locator('..')).toHaveAttribute('aria-setsize', /^3[02]00$/); // 3200 once the end has loaded more
  expect(await rows(page).count()).toBeLessThan(200);
  await scrollRows(page, 0);
  await inView(page, 0);
});

test('lanes stay under their rows after a long scroll', async ({ page }) => {
  await open(page);
  await scrollRows(page, 1500);
  await inView(page, 1505);
  const at = await row(page, 1505).boundingBox();
  const oid = await row(page, 1505).getAttribute('data-oid');
  const node = await table(page).locator(`svg.lanes [data-node="${oid}"] circle`).boundingBox();
  expect(Math.abs((node!.y + node!.height / 2) - (at!.y + at!.height / 2))).toBeLessThan(2);
});

test('arrow keys walk past the built rows; G and g go to the ends', async ({ page }) => {
  await open(page);
  await row(page, 0).focus();
  for (let i = 0; i < 150; i += 1) await page.keyboard.press('ArrowDown');
  await expect(row(page, 150)).toBeFocused();
  await inView(page, 150);
  await page.keyboard.press('G');
  await expect(row(page, 2999)).toBeFocused();
  await expect(row(page, 2999)).toHaveAttribute('aria-pressed', 'true');
  await inView(page, 2999);
  await page.keyboard.press('k');
  await expect(row(page, 2998)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('g');
  await expect(row(page, 0)).toBeFocused();
  await inView(page, 0);
});

test('find steps to a match far outside the view', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Find commits' }).click();
  await page.getByRole('searchbox', { name: 'Find commits' }).fill('deep 2500');
  await page.getByRole('searchbox', { name: 'Find commits' }).press('Enter');
  await inView(page, 2500);
  await expect(row(page, 2500)).toHaveClass(/match/);
});

test('opening a worktree lands on its HEAD far down the graph, and H goes back to it', async ({ page }) => {
  await open(page, 2000, 'services/m02 worktree wt');
  await inView(page, 2000);
  await expect(row(page, 2000)).toBeFocused();
  await expect(row(page, 2000)).toHaveClass(/landed/);
  await scrollRows(page, 0);
  await inView(page, 0);
  await page.getByRole('button', { name: 'Scroll to the checkout commit' }).click();
  await inView(page, 2000);
  await expect(row(page, 2000)).toBeFocused();
});

test('a focused row and an open panel survive being scrolled away and back', async ({ page }) => {
  await open(page);
  await row(page, 3).click();
  await expect(table(page).locator('.commit-panel')).toBeVisible();
  await scrollRows(page, 1520); // past the open panel
  await inView(page, 1510);
  await scrollRows(page, 0);
  await expect(row(page, 3)).toBeFocused();
  await expect(row(page, 3)).toHaveAttribute('aria-pressed', 'true');
  await expect(table(page).locator('.commit-panel')).toBeVisible();
});

test('a redraw keeps the scroll, the focus and the selection deep in the graph', async ({ page }) => {
  await open(page);
  await scrollRows(page, 1500);
  await row(page, 1505).click();
  const top = await table(page).evaluate((n) => n.scrollTop);
  await page.evaluate(() => window.__send({ version: 1, type: 'trust', trusted: true }));
  await expect.poll(() => table(page).evaluate((n) => n.scrollTop)).toBe(top);
  await expect(row(page, 1505)).toBeFocused();
  await expect(row(page, 1505)).toHaveAttribute('aria-pressed', 'true');
});
