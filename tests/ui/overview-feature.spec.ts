import { expect, test, type Page } from '@playwright/test';

const overview = (page: Page) => page.getByRole('table', { name: 'Repositories' });
const badges = (page: Page) => overview(page).locator('.feature-badge');
const rowOf = (page: Page, path: string) => overview(page).locator(`tr:has(th[data-path="${path}"])`);

test('a branch checked out in several repositories gets an "N repos" badge', async ({ page }) => {
  await page.goto('/harness.html?fixture=shared-feature');
  // m03 and m02's worktree are on feat/shared, m05 on fix/shared: one feature; m08's feat/solo and every develop have no badge.
  await expect(badges(page)).toHaveCount(3);
  await expect(badges(page).first()).toHaveText('3 repos');
  await expect(overview(page).locator('tr[data-feature="shared"]')).toHaveCount(3);
  await expect(overview(page).locator('tr[data-feature="solo"]')).toHaveCount(0);
  // The branch pill keeps its group colour (orange); the badge carries the feature colour, with a dot.
  const pill = rowOf(page, 'services/m03').locator('.pill');
  await expect(pill).toHaveClass(/kind-other/);
  const badge = rowOf(page, 'services/m03').locator('.feature-badge');
  await expect.poll(() => badge.evaluate((el) => getComputedStyle(el, '::before').width)).toBe('7px');
  // No bar on the row's left edge.
  await expect(rowOf(page, 'services/m03').locator('th.repo')).not.toHaveClass(/has-feature/);
});

test('clicking the badge highlights the feature and fades the other rows; clicking again or Esc clears it', async ({ page }) => {
  await page.goto('/harness.html?fixture=shared-feature');
  await badges(page).first().click();
  await expect(overview(page)).toHaveClass(/feature-focus/);
  await expect(overview(page).locator('tr.feature-on')).toHaveCount(3);
  await expect(rowOf(page, 'tools/m09')).toHaveCSS('opacity', '0.35');
  await expect(rowOf(page, 'services/m03')).toHaveCSS('opacity', '1');
  await expect(badges(page).first()).toHaveAttribute('aria-pressed', 'true');
  await badges(page).first().click();
  await expect(overview(page)).not.toHaveClass(/feature-focus/);
  await badges(page).first().click();
  await expect(overview(page)).toHaveClass(/feature-focus/);
  await page.keyboard.press('Escape');
  await expect(overview(page)).not.toHaveClass(/feature-focus/);
});

test('a search match stays visible while a feature is highlighted', async ({ page }) => {
  await page.goto('/harness.html?fixture=shared-feature');
  await page.getByRole('searchbox', { name: 'Search repositories and branches' }).fill('m09');
  await badges(page).first().click();
  await expect(rowOf(page, 'tools/m09')).toHaveCSS('opacity', '1');
});

test('the twelve-repository fixture has no shared feature, so no badge', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(badges(page)).toHaveCount(0);
});

test('a checkout row names its checkout for the right-click compare menu', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const context = async (path: string) => JSON.parse((await rowOf(page, path).getAttribute('data-vscode-context')) ?? 'null');
  expect(await context('services/m03')).toEqual({ webviewSection: 'checkout', repoId: 'services/m03', checkoutId: 'services/m03#main' });
  expect(await context('services/m04')).toEqual({ webviewSection: 'checkout', repoId: 'services/m04', checkoutId: 'services/m04#main' });
});
