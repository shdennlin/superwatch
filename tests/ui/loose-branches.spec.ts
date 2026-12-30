import { expect, test } from '@playwright/test';

/** Branches no worktree holds: in their feature's heading, else one line under the table. */
test('unfinished branches are counted until asked for; merged ones are only counted', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories&loose=1');
  const table = page.getByRole('table', { name: 'Repositories' });
  const rows = () => table.locator('tr:visible').count();
  const before = await rows();
  await expect(table.locator('.merged-count')).toHaveText('1 merged branch left to delete');
  await expect(table.getByText('spike')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show 2 branches without a worktree', exact: true }).click();
  await expect(table.getByRole('button', { name: 'Open services/m01 at branch spike' })).toBeVisible();
  expect(await rows()).toBe(before + 1);
});

test('a branch named like a feature is offered in that heading', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories&loose=1&workspaces=1');
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('feature');
  const heading = page.locator('tbody[data-section="feature:eval"] .section-row');
  await heading.getByRole('button', { name: 'Show +1 branch without a worktree' }).click();
  await expect(page.getByRole('button', { name: 'Open services/m01 at branch feat/eval' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show 1 branch without a worktree', exact: true })).toBeVisible();
});

test('opening the list brings it into view, and a branch goes to its newest commit', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 320 });
  await page.goto('/harness.html?fixture=twelve-repositories&loose=1');
  await page.getByRole('button', { name: 'Show 2 branches without a worktree', exact: true }).click();
  const pill = page.getByRole('button', { name: 'Open services/m01 at branch spike' });
  await expect(pill).toBeInViewport();
  await pill.click();
  await expect(page.getByRole('tab', { name: 'services/m01' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: 'Selected commit' })).toBeVisible();
});

test('the button, its list and the top level names line up', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories&loose=1');
  await page.getByRole('button', { name: 'Show 2 branches without a worktree', exact: true }).click();
  const left = async (selector: string) => (await page.locator(selector).first().boundingBox())!.x;
  const textStart = (selector: string) => page.locator(selector).first().evaluate((n) =>
    n.getBoundingClientRect().left + parseFloat(getComputedStyle(n).paddingLeft));
  const toggle = await left('.overview td.fold > .fold-toggle');
  expect(Math.abs(await left('.loose-panel') - toggle)).toBeLessThan(1);
  const name = await left('.overview th.depth-0 .path');
  expect(Math.abs(await textStart('.overview td.fold > .fold-toggle') - name)).toBeLessThan(1.5);
  expect(Math.abs(await left('.loose-where') - name)).toBeLessThan(1.5);
});
