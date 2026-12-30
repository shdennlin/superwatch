import { expect, test } from '@playwright/test';

/** Each page keeps where it was scrolled when another tab is shown and it comes back. */

test('All Wall: the page scroll comes back after visiting another tab', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 500 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.card[data-checkout]').first()).toBeVisible();
  const max = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  expect(max).toBeGreaterThan(300);
  await page.mouse.move(450, 300);
  await page.evaluate(() => window.scrollTo({ top: 300 }));
  await page.waitForTimeout(300);
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect(page.locator('.overview')).toBeVisible();
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.card[data-checkout]').first()).toBeAttached();
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(300);
});

test('a repository page: its table scroll comes back after visiting another tab', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 300 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const table = page.locator('.repository.full .history');
  await expect(table.locator('.commit').first()).toBeVisible();
  const max = await table.evaluate((n) => n.scrollHeight - n.clientHeight);
  const top = Math.min(120, max);
  expect(top).toBeGreaterThan(20);
  await table.evaluate((n, t) => { n.scrollTop = t; }, top);
  await page.waitForTimeout(300);
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('tab', { name: 'services/m04' }).click();
  await expect(table.locator('.commit').first()).toBeAttached();
  await expect.poll(() => table.evaluate((n) => Math.round(n.scrollTop))).toBe(top);
});

// ---- inner scroll areas: the table's horizontal position and the panels' lists -------

const openM04 = async (page: import('@playwright/test').Page, width: number, height: number) => {
  await page.setViewportSize({ width, height });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(page.locator('.repository.full .history .commit').first()).toBeVisible();
};
const switchAway = async (page: import('@playwright/test').Page) => {
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('tab', { name: 'services/m04' }).click();
};
const rerender = (page: import('@playwright/test').Page) =>
  page.evaluate(() => window.__send({ version: 1, type: 'trust', trusted: true }));
/** Scroll `selector` to `top`/`left` (as far as it goes) and return where it ended. */
const scrollTo = (page: import('@playwright/test').Page, selector: string, top: number, left = 0) =>
  page.locator(selector).evaluate((n, [t, l]) => {
    n.scrollTop = t; n.scrollLeft = l; n.dispatchEvent(new Event('scroll'));
    return { top: Math.round(n.scrollTop), left: Math.round(n.scrollLeft) };
  }, [top, left] as const);
const at = (page: import('@playwright/test').Page, selector: string) =>
  page.locator(selector).evaluate((n) => ({ top: Math.round(n.scrollTop), left: Math.round(n.scrollLeft) }));

test('1: the table\'s horizontal position comes back after visiting another tab', async ({ page }) => {
  await openM04(page, 420, 400);
  const was = await scrollTo(page, '.repository.full .history', 0, 150);
  expect(was.left).toBeGreaterThan(20);
  await switchAway(page);
  await expect.poll(() => at(page, '.repository.full .history')).toEqual(was);
});

for (const [name, selector] of [['commit message side', '.commit-panel .meta'], ['changed files', '.commit-panel .files']] as const) {
  test(`2: the selected commit's ${name} keeps its scroll across a redraw and a tab switch`, async ({ page }) => {
    // The panel is a fixed height: a narrow window wraps its text past it.
    await openM04(page, 500, 900);
    await page.getByRole('button', { name: /feature 2/ }).click();
    await expect(page.locator('.commit-panel .files')).toContainText('tokens.rs');
    const was = await scrollTo(page, selector, 400);
    expect(was.top).toBeGreaterThan(10);
    await rerender(page);
    await expect.poll(() => at(page, selector)).toEqual(was);
    await switchAway(page);
    await expect(page.locator('.commit-panel .files')).toContainText('tokens.rs');
    await expect.poll(() => at(page, selector)).toEqual(was);
  });
}

test('3: the Uncommitted Changes list keeps its scroll across a redraw and a tab switch', async ({ page }) => {
  await openM04(page, 1100, 600);
  await page.getByRole('button', { name: /^Uncommitted Changes/ }).click();
  const panel = page.locator('.working-panel');
  await expect(panel).toContainText('tokens.rs');
  // A checkout with many changed files (more than the panel shows).
  await page.evaluate(() => window.__send({ version: 1, type: 'workingChanges', entry: {
    repoId: 'services/m04', checkoutId: 'services/m04#main', generation: 3, state: 'ready', error: null,
    changes: { version: 1, generation: 3, repoId: 'services/m04', checkoutId: 'services/m04#main', head: null, workdir: 'services/m04',
      files: Array.from({ length: 40 }, (_, i) => ({ path: `src/file${i}.rs`, change: 'modified', entry: 'file', staged: false, unstaged: true })),
      truncated: false } } }));
  await expect(panel).toContainText('file39.rs');
  const scroller = '.working-panel'; // the whole panel scrolls
  const was = await scrollTo(page, scroller, 400);
  expect(was.top).toBeGreaterThan(10);
  await rerender(page);
  await expect.poll(() => at(page, scroller)).toEqual(was);
  await switchAway(page);
  await expect(panel).toContainText('file39.rs');
  await expect.poll(() => at(page, scroller)).toEqual(was);
});

test('a panel now showing another commit starts at the top', async ({ page }) => {
  await openM04(page, 500, 900);
  await page.getByRole('button', { name: /feature 2/ }).click();
  await expect(page.locator('.commit-panel .files')).toContainText('tokens.rs');
  expect((await scrollTo(page, '.commit-panel .meta', 400)).top).toBeGreaterThan(10);
  await page.getByRole('button', { name: /feature 1/ }).click();
  await expect(page.locator('.commit-panel')).toHaveAttribute('data-scroll-key', /0{30}/);
  await expect(page.locator('.commit-panel')).not.toHaveAttribute('data-scroll-key', '000000000000000000000000000000000000012d');
  expect((await at(page, '.commit-panel .meta')).top).toBe(0);
});
