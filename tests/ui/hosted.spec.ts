import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string) {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('tab', { name: path, exact: true })).toHaveAttribute('aria-selected', 'true');
}
const posted = (page: Page, type: string) => page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('a repository with a hosted remote has a button that opens it on the host', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.getByRole('button', { name: 'Open on github.com', exact: true }).click();
  expect((await posted(page, 'openRepositoryOnHost')).at(-1)).toEqual({
    type: 'openRepositoryOnHost', repoId: 'services/m04', checkoutId: 'services/m04#main',
  });
});
