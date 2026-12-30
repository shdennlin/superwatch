import { expect, test, type Page } from '@playwright/test';

/** Overview, Group by: Feature. Its checkouts are described at `ticketFeatures` in fixtures.ts. */

const table = (page: Page) => page.getByRole('table', { name: 'Repositories' });
const sections = (page: Page) => table(page).locator('tbody.section').evaluateAll((all) => all.map((n) => (n as HTMLElement).dataset.section));
const rows = (page: Page, key: string) => table(page).locator(`tbody[data-section="${key}"] tr:not(.section-row)`);
const names = (page: Page, key: string) => rows(page, key).locator('th[scope="row"] .path').allTextContents();
const head = (page: Page, key: string) => table(page).locator(`tbody[data-section="${key}"] .section-head`);
const open = async (page: Page, query = 'github=ready&tickets=acme-%5Cd%2B') => {
  await page.goto(`/harness.html?fixture=tickets&${query}`);
  await page.getByLabel('Group by').selectOption('feature');
  await expect(page.getByLabel('Group by')).toHaveValue('feature');
};

test('checkouts of one ticket stand together across repositories, then shared branches, done and other', async ({ page }) => {
  await open(page);
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'setGroupBy').at(-1)))
    .toEqual({ type: 'setGroupBy', pageId: 'overview', groupBy: 'feature' });
  await expect.poll(() => sections(page)).toEqual(['feature:acme-240', 'feature:acme-210', 'feature:eval', 'feature-done', 'feature-other']);
  // The detached worktree is there by its folder name; the merged one moved to Probably done.
  expect(await names(page, 'feature:acme-240')).toEqual(['services/m01 · worktree m01-acme-240', 'services/m02 · worktree m02-acme-240']);
  await expect(head(page, 'feature:acme-240')).toContainText('ACME-240 · 2');
  await expect(head(page, 'feature:acme-240')).toContainText('2 repos · 1 probably done');
  expect(await names(page, 'feature:acme-210')).toEqual(['superproject (root) · worktree super-acme-210', 'services/m04 · worktree m04-acme-210']);
  // m01 has feat/eval and m03 test/eval: one feature, each row with its own full branch name.
  await expect(head(page, 'feature:eval')).toContainText('eval · 2');
  await expect(rows(page, 'feature:eval').locator('.pill')).toHaveText(['feat/eval', 'test/eval']);
  // The sections replace the "N repos" badges.
  await expect(table(page).locator('.feature-badge')).toHaveCount(0);
});

test('Other looks like the tree: its order and indents, worktrees under their repository', async ({ page }) => {
  await page.goto('/harness.html?fixture=tickets&github=ready&tickets=acme-%5Cd%2B');
  // What the tree shows, without the rows that belong to a feature or are done.
  const shape = (locator: ReturnType<typeof table>) => locator.evaluateAll((all) => all.map((tr) => {
    const th = tr.querySelector('th')!;
    return [th.querySelector('.path')!.textContent, th.className.match(/depth-\d/)![0], th.classList.contains('worktree'), !!th.querySelector('.twig')];
  }));
  const tree = await shape(table(page).locator('tbody tr'));
  await page.getByLabel('Group by').selectOption('feature');
  await expect(rows(page, 'feature-other').first()).toBeVisible();
  const elsewhere = /acme-2[14]0$|-eval$/;
  expect(await shape(rows(page, 'feature-other'))).toEqual(tree.filter(([name]) => !elsewhere.test(name as string)));
  expect((await names(page, 'feature-other')).slice(0, 2)).toEqual(['superproject (root)', 'worktree super-acme-230']);
});

test('a worktree under Other whose repository row is elsewhere names its repository', async ({ page }) => {
  // m02's own checkout joins ACME-240; its worktree `wt` stays behind.
  await open(page, 'github=ready&tickets=acme-%5Cd%2B&mainTicket=1');
  await expect(rows(page, 'feature:acme-240')).toHaveCount(3);
  expect(await names(page, 'feature-other')).toContain('services/m02 · worktree wt');
});

test('Probably done starts open, and stays closed through a refresh once closed', async ({ page }) => {
  await open(page);
  await expect(rows(page, 'feature-done')).toBeVisible();
  expect(await names(page, 'feature-done')).toEqual(['services/m03 · worktree m03-acme-240']);
  await page.getByRole('button', { name: 'Hide Probably done' }).click();
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await expect(page.getByRole('button', { name: 'Show Probably done' })).toHaveAttribute('aria-expanded', 'false');
});

test('without GitHub nothing is called done', async ({ page }) => {
  await open(page, 'tickets=acme-%5Cd%2B');
  await expect.poll(() => sections(page)).toEqual(['feature:acme-240', 'feature:acme-210', 'feature:eval', 'feature-other']);
  await expect(rows(page, 'feature:acme-240')).toHaveCount(3);
});

test('the default pattern takes any prefix; an invalid one says so and falls back to it', async ({ page }) => {
  await open(page, 'github=ready');
  await expect.poll(() => sections(page)).toContain('feature:adr-101');
  await expect(page.getByText('superwatch.ticketPattern is not usable')).toHaveCount(0);
  await open(page, 'github=ready&tickets=(');
  await expect.poll(() => sections(page)).toContain('feature:adr-101');
  await expect(page.getByText('superwatch.ticketPattern is not usable')).toHaveAttribute('title', /not a valid regular expression/);
});

test('a row of a feature opens its checkout; the walls do not offer the grouping', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Open services/m02 worktree m02-acme-240' }).click();
  await expect(page.getByRole('tab', { selected: true })).toContainText('m02-acme-240');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.getByLabel('Group by').locator('option')).toHaveText(['Tree', 'Groups']);
});

test('Hide worktrees hides the worktree rows of every section, and each section says how many', async ({ page }) => {
  await open(page);
  const worktrees = table(page).locator('tbody.section tr[data-kind="worktree"]');
  await expect(worktrees.first()).toBeVisible();
  await page.getByRole('switch', { name: 'Show worktree rows' }).click();
  await expect(worktrees.filter({ visible: true })).toHaveCount(0);
  // ACME-240 is made of worktrees only: its heading stays, and says where the rows went.
  await expect(head(page, 'feature:acme-240')).toContainText('2 worktrees hidden');
  await expect(rows(page, 'feature-other').filter({ visible: true }).first()).toBeVisible();
  // Nor does the open Probably done show its own.
  await expect(rows(page, 'feature-done').filter({ visible: true })).toHaveCount(0);
  await page.getByRole('switch', { name: 'Show worktree rows' }).click();
  await expect(rows(page, 'feature:acme-240').filter({ visible: true })).toHaveCount(2);
  await expect(head(page, 'feature:acme-240')).not.toContainText('hidden');
});

