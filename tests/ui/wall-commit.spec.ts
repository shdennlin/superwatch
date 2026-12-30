import { expect, test } from '@playwright/test';

/** A wall card's graph shows short hashes, and a row opens that commit; typing in the
 * Overview search goes to the first match. */
test('a row of a card shows its hash and opens the repository page on that commit', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const row = page.getByRole('article', { name: 'Repository services/m04' }).locator('div.commit').nth(2);
  const oid = (await row.getAttribute('data-oid'))!;
  await expect(row.locator('.cell.hash')).toHaveText(oid.slice(0, 7));
  await row.click();
  await expect(page.getByRole('tab', { name: 'services/m04' })).toHaveAttribute('aria-selected', 'true');
  const chosen = page.locator(`.repository.full button.commit[data-oid="${oid}"]`);
  await expect(chosen).toHaveAttribute('aria-pressed', 'true');
  await expect(chosen).toBeInViewport();
  await expect(page.getByRole('region', { name: 'Selected commit' })).toBeVisible();
});

test('typing in the Overview search scrolls to the first match, and only typing does', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 260 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  const match = page.locator('tr.search-hit').first();
  await page.getByRole('searchbox', { name: 'Search repositories and branches' }).fill('m11');
  await expect(match).toBeInViewport();
  await page.evaluate(() => window.scrollTo({ top: 0 }));
  await page.evaluate(() => window.__send({ version: 1, type: 'trust', trusted: true }));
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});
