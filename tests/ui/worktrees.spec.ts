import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string) {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('tab', { name: path, exact: true })).toHaveAttribute('aria-selected', 'true');
}
const graph = (page: Page) => page.getByRole('group', { name: 'Commit graph' });
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });
const card = (page: Page, path: string) => page.getByRole('article', { name: `Repository ${path}` });

test('a branch checked out in a linked worktree shows a readable badge; its details show at once on hover', async ({ page }) => {
  await openRepo(page, 'services/m02');
  const badge = graph(page).locator('.ref-worktree');
  await expect(badge).toHaveCount(1);
  // The graph's own checkout mark (a hollow node), not a boxed letter; the name lives in the popover.
  await expect(badge.locator('svg.wt-mark circle')).toHaveCount(1);
  // The word makes it readable at a glance; the node alone does not.
  await expect(badge.locator('.wt-word')).toHaveText('worktree');
  expect(await badge.evaluate((n) => getComputedStyle(n).borderLeftWidth)).toBe('0px');
  // No native tooltip (its delay is too slow): the popover is the tooltip.
  await expect(badge).not.toHaveAttribute('title', /.*/);
  await expect(graph(page).locator('.ref.branch > .ref-worktree')).toHaveCount(1);
  await badge.hover();
  const popover = badge.locator('.popover');
  // Shown at once: a short timeout, not the native tooltip's delay.
  await expect(popover).toBeVisible({ timeout: 300 });
  await expect(popover).toContainText('wt');
  await expect(popover).toContainText('/fixture/services/m02-wt');
});

test('the wall shows the same branch badge on its graph rows', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  const wallBadge = card(page, 'services/m02').locator('.ref-worktree');
  await expect(wallBadge).toHaveCount(1);
  await expect(wallBadge.locator('svg.wt-mark circle')).toHaveCount(1);
  await wallBadge.hover();
  await expect(wallBadge.locator('.popover')).toContainText('/fixture/services/m02-wt');
});

test('a long branch name is cut, never the worktree marker', async ({ page }) => {
  await openRepo(page, 'services/m02');
  const label = graph(page).locator('.ref.branch').filter({ has: page.locator('.ref-worktree') });
  // Worktree names share the repo prefix, so the branch name is what gets long.
  await label.locator('.ref-name').evaluate((n) => { n.textContent = 'feat/import-wizard-preview-parity-and-more-words'; });
  const word = label.locator('.wt-word');
  await expect(word).toBeVisible();
  const [w, r] = await Promise.all([word.boundingBox(), label.boundingBox()]);
  expect(w!.x + w!.width).toBeLessThanOrEqual(r!.x + r!.width + 0.5);
});

test('the main checkout and branches not checked out elsewhere carry no worktree badge', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await expect(graph(page).locator('.ref-worktree')).toHaveCount(0);
});

test('a card with linked worktrees shows their count; hover lists each with its branch and path', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  const counter = card(page, 'services/m02').locator('.worktree-count');
  await expect(counter.locator('.count')).toHaveText('1');
  await counter.hover();
  const popover = counter.locator('.popover');
  await expect(popover).toBeVisible({ timeout: 300 });
  await expect(popover).toContainText('wt');
  await expect(popover).toContainText('/fixture/services/m02-wt');
  // Repositories without linked worktrees show no count.
  await expect(counter.locator('.wt-word')).toHaveText('worktree');
  await expect(card(page, 'services/m04').locator('.worktree-count')).toHaveCount(0);
});
