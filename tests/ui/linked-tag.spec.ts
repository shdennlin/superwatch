import { expect, test } from '@playwright/test';

/** A linked worktree is a tag after the repository name; an independent clone says so. */
test('a clone row is tagged as a clone, under the Hide worktrees toggle like a worktree', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&clone=1');
  const open = page.getByRole('button', { name: 'Open services/m02 clone in eval', exact: true });
  await expect(open.locator('.linked-tag.clone')).toContainText('eval');
  await expect(page.getByRole('button', { name: 'Open services/m02 worktree wt', exact: true }).locator('.linked-tag:not(.clone)'))
    .toContainText('wt');
  await page.getByRole('button', { name: 'Hide worktrees of services/m02' }).click();
  await expect(open).toBeHidden();
});
