import { expect, test, type Page } from '@playwright/test';

const posted = (page: Page, type: string) => page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });
const overview = (page: Page) => page.getByRole('table', { name: 'Repositories' });
const hostLinks = (scope: ReturnType<Page['locator']>) => scope.getByRole('button', { name: /^Open .+ on github\.com$/ });

test('overview: a repository with a hosted remote has a link that opens it on the host', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'Overview').click();
  await overview(page).locator('th[data-path="services/m04"]').locator('..')
    .getByRole('button', { name: 'Open services/m04 on github.com', exact: true }).click();
  expect((await posted(page, 'openRepositoryOnHost')).at(-1)).toEqual({
    type: 'openRepositoryOnHost', repoId: 'services/m04', checkoutId: 'services/m04#main',
  });
});

test('overview: worktree rows get no host link (they share the repository’s remote)', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'Overview').click();
  const worktreeRow = overview(page).locator('tr', { hasText: 'worktree wt' });
  await expect(worktreeRow).toHaveCount(1);
  await expect(hostLinks(worktreeRow)).toHaveCount(0);
});

test('wall: a card with a hosted remote has the link beside Open, and it opens the repository on the host', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  await card.getByRole('button', { name: 'Open services/m04 on github.com', exact: true }).click();
  expect((await posted(page, 'openRepositoryOnHost')).at(-1)).toEqual({
    type: 'openRepositoryOnHost', repoId: 'services/m04', checkoutId: 'services/m04#main',
  });
});
