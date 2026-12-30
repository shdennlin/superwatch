import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string, query = '') {
  await page.goto(`/harness.html?fixture=twelve-repositories${query}`);
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('tab', { name: path === '.' ? 'Root' : path, exact: true })).toHaveAttribute('aria-selected', 'true');
}
const graph = (page: Page) => page.getByRole('group', { name: 'Commit graph' });

test('a merge graph keeps the side-parent edge and aligns rows with nodes', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const svg = graph(page).locator('svg.lanes');
  await expect(svg).toBeVisible();
  await expect(svg.locator('[data-node]')).toHaveCount(6);
  const merge = '000000000000000000000000000000000000012c';
  const side = '0000000000000000000000000000000000000136';
  await expect(svg.locator(`[data-edge][data-child="${merge}"]`)).toHaveCount(2);
  await expect(svg.locator(`[data-edge][data-child="${merge}"][data-parent="${side}"]`)).toHaveCount(1);
  // Text rows share the graph's row height: each row centre matches its node centre.
  const rows = graph(page).getByRole('button', { name: /^[0-9a-f]{7} / });
  await expect(rows).toHaveCount(6);
  for (let i = 0; i < 6; i++) {
    const node = await svg.locator('[data-node]').nth(i).boundingBox();
    const row = await rows.nth(i).boundingBox();
    expect(Math.abs((node!.y + node!.height / 2) - (row!.y + row!.height / 2))).toBeLessThan(3);
  }
});

test('the checkout is a hollow node and the bold current branch; the pointer a small diamond', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const svg = graph(page).locator('svg.lanes');
  await expect(svg.locator('[data-marker~="checkout"] circle.checkout')).toHaveCount(1);
  // No "checkout" word: the branch label carries it (on a branch, no HEAD tag either).
  await expect(graph(page).getByText('checkout', { exact: true })).toHaveCount(0);
  await expect(graph(page).locator('.marker.head')).toHaveCount(0);
  const current = graph(page).locator('.ref.current .ref-name');
  await expect(current).toHaveText('feature');
  expect(await current.evaluate((n) => getComputedStyle(n).fontWeight)).toBe('800');
  await expect(graph(page).getByRole('button', { name: /Merge side .* \(checked out\)$/ })).toBeVisible();
  await page.getByRole('radio', { name: 'Pointer' }).check();
  await expect(svg.locator('[data-marker~="pointer"] polygon')).toHaveCount(1);
  const pointer = graph(page).getByRole('img', { name: 'recorded pointer' });
  await expect(pointer).toHaveAttribute('title', /^Recorded pointer/);
  await expect(graph(page).getByText('pointer', { exact: true })).toHaveCount(0);
});

test('a detached HEAD gets a small HEAD tag instead', async ({ page }) => {
  await openRepo(page, 'services/m06');
  const head = graph(page).locator('.marker.head');
  await expect(head).toHaveText('HEAD');
  await expect(head).toHaveAttribute('title', 'HEAD (detached)');
});

test('unknown parents are dashed continuations, with a boundary notice, not commit nodes', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const svg = graph(page).locator('svg.lanes');
  await expect(svg.locator('[data-edge].boundary')).toHaveCount(1);
  await expect(svg.locator('[data-node]')).toHaveCount(6);
  await expect(page.getByRole('note')).toContainText('scan limit');
});

test('refs and subjects are text in their rows; hostile subjects do not execute', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const first = graph(page).getByRole('button', { name: /^0000000 / }).first();
  // The local branch and its remote-tracking ref share one label; tags have their own.
  const feature = graph(page).locator('.ref.branch', { hasText: 'feature' });
  await expect(feature.locator('.ref-name')).toHaveText('feature');
  await expect(feature.locator('.ref-remote')).toHaveText('origin');
  await expect(feature).toHaveAttribute('title', 'branch feature (also origin/feature)');
  await expect(graph(page).locator('.ref.remote')).toHaveText('origin/develop');
  await expect(graph(page).locator('.ref.tag')).toHaveAttribute('title', 'tag v1.0');
  await expect(graph(page)).toContainText('Merge side <script>window.__xss2=1</script>');
  expect(await page.evaluate(() => (window as unknown as { __xss2?: number }).__xss2)).toBeUndefined();
  await expect(first).toBeVisible();
});

test('pointer mode shows radius rows around the exact pointer row', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.getByRole('radio', { name: 'Pointer' }).check();
  // Radius 5: five rows above, the pointer row, five rows below.
  await expect(graph(page).locator('svg.lanes [data-node]')).toHaveCount(11);
  await expect(graph(page).getByRole('button', { name: /linear 15/ })).toBeVisible();
  await expect(graph(page).getByRole('button', { name: /linear 9$/ })).toHaveCount(0);
});
