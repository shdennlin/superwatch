import { expect, test, type Locator } from '@playwright/test';

/** Every way into a diff wears the same icon, the one VS Code users know: a file with ±. */
const ICON = 'M4 1.5h5.5l3 3v10H4zM6 8h4M8 6v4M6 12h4';
const icon = (scope: Locator) => scope.locator('svg path').first();

test('the Overview, a Wall card and the repository page use the icon of the graph rows', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(icon(page.locator('button.base-diff').first())).toHaveAttribute('d', ICON);

  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const card = page.getByRole('article', { name: 'Repository services/m04' }).locator('button.compare-branch');
  await expect(icon(card)).toHaveAttribute('d', ICON);
  await expect(card).toHaveText('');

  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const summary = page.getByRole('button', { name: /^Compare \S+ with origin\// });
  await expect(icon(summary)).toHaveAttribute('d', ICON);
  await expect(summary).toContainText('Compare with origin/');
  await expect(icon(page.locator('.open-changes').first())).toHaveAttribute('d', ICON);
});
