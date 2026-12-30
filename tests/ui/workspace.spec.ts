import { expect, test, type Page } from '@playwright/test';

/** Group by Feature: a branch and a `.worktrees/` folder are one piece of work, which says
 * whether it can be removed. Untouched clones are one line until opened. */
const open = async (page: Page) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories&workspaces=1');
};
const clone = (page: Page) => page.getByRole('button', { name: 'Open services/m03 clone in eval', exact: true });

test('a folder\'s checkouts and a branch\'s are one feature, with its verdict', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('combobox', { name: 'Group by' }).locator('option')).not.toContainText(['Workspace']);
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('feature');
  const eval_ = page.locator('tbody[data-section="feature:eval"]');
  await expect(eval_.locator('.section-row')).toContainText('2 repos · 1 uncommitted');
  await expect(eval_.getByRole('button', { name: 'Open services/m02 clone in eval', exact: true })).toBeVisible();
  // The fold sits in the heading: heading and the one changed checkout are the only rows.
  await expect(eval_.locator('tr:visible')).toHaveCount(2);
  // The lone worktree `wt` counts as a feature without a group of its own.
  await expect(page.locator('.tally')).toHaveText('2 features · 1 can be removed');
});

test('untouched clones fold into one line that opens them, in the tree too', async ({ page }) => {
  await open(page);
  for (const mode of ['tree', 'feature']) {
    await page.getByRole('combobox', { name: 'Group by' }).selectOption(mode);
    await expect(clone(page)).toBeHidden();
    await page.getByRole('button', { name: 'Show 1 untouched clone, can remove', exact: true }).click();
    await expect(clone(page)).toBeVisible();
    await page.getByRole('button', { name: 'Hide 1 untouched clone, can remove', exact: true }).click();
    await expect(clone(page)).toBeHidden();
  }
});

test('a narrowed Repository column shortens the tag and keeps its border inside', async ({ page }) => {
  await open(page);
  await page.getByRole('combobox', { name: 'Group by' }).selectOption('tree');
  await page.getByRole('separator', { name: 'Resize Repository column' }).focus();
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(500); // the width is saved and the table redrawn
  const row = page.getByRole('button', { name: 'Open services/m02 clone in eval', exact: true });
  const [tag, cell] = await Promise.all([row.locator('.linked-tag').boundingBox(), row.locator('xpath=..').boundingBox()]);
  expect(tag!.x + tag!.width).toBeLessThanOrEqual(cell!.x + cell!.width + 0.5);
  await expect(row.locator('.linked-label')).toBeVisible();
  await expect(row.locator('.linked-label')).toHaveText('eval');
  // A row without a tag keeps its link clear of its name.
  const name = await page.getByRole('button', { name: 'Open services/m01', exact: true }).boundingBox();
  const link = await page.locator('tr', { has: page.getByRole('button', { name: 'Open services/m01', exact: true }) }).locator('.host-link').boundingBox();
  expect(link!.x).toBeGreaterThanOrEqual(name!.x + name!.width - 0.5);
});
