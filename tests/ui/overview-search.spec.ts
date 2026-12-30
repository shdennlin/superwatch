import { expect, test, type Page } from '@playwright/test';

const overview = (page: Page) => page.getByRole('table', { name: 'Repositories' });
const search = (page: Page) => page.getByRole('searchbox', { name: 'Search repositories and branches' });
const status = (page: Page) => page.locator('.page-search span[aria-live]');
/** Repository paths of the highlighted rows, in table order. */
const highlighted = (page: Page) => overview(page).locator('tr.search-hit th[data-path]')
  .evaluateAll((cells) => cells.map((c) => c.getAttribute('data-path')));

test('typing highlights the matching rows, keeps every row, and keeps the box focused', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(overview(page).locator('tbody tr[data-kind="repository"]')).toHaveCount(14);
  await search(page).click();
  await search(page).pressSequentially('feature');
  await expect(search(page)).toBeFocused();
  await expect.poll(() => highlighted(page)).toEqual(['services/m04']);
  // The match is visibly marked by a tinted row, with no bar on its left edge.
  const hit = overview(page).locator('tr.search-hit th[data-path="services/m04"]');
  await expect.poll(() => hit.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
  await expect.poll(() => hit.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  await expect(overview(page).locator('tbody tr[data-kind="repository"]:visible')).toHaveCount(14);
  await expect(status(page)).toHaveText('1 match');
});

test('a worktree match highlights the worktree row, not its repository', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await search(page).fill('wt');
  await expect(overview(page).locator('tr.search-hit[data-kind="worktree"]')).toHaveCount(1);
  await expect(overview(page).locator('tr.search-hit[data-kind="repository"]')).toHaveCount(0);
  await expect(overview(page).locator('tbody tr[data-kind="repository"]:visible')).toHaveCount(14);
  await expect(status(page)).toHaveText('1 match');
});

test('a collapsed worktree is not highlighted: it is not on screen', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('switch', { name: 'Show worktree rows' }).click();
  const worktree = overview(page).locator('tr[data-kind="worktree"]');
  await expect(worktree).toBeHidden();
  await search(page).fill('wt');
  await expect(status(page)).toHaveText('No matches');
  await page.getByRole('switch', { name: 'Show worktree rows' }).click();
  await expect(worktree).toBeVisible();
  await expect(overview(page).locator('tr.search-hit[data-kind="worktree"]')).toHaveCount(1);
});

test('no match says so; Escape clears the box and the highlights', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await search(page).fill('zzzz');
  await expect(status(page)).toHaveText('No matches');
  await expect(overview(page).locator('tr.search-hit')).toHaveCount(0);
  await expect(overview(page).locator('tbody tr[data-kind="repository"]:visible')).toHaveCount(14);
  await search(page).press('Escape');
  await expect(search(page)).not.toBeFocused();
  await expect(search(page)).toHaveValue('');
  await expect(status(page)).toHaveText('');
  await expect(overview(page).locator('tr.search-hit')).toHaveCount(0);
});

test('grouped: sections stay, and only the matching member is highlighted', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByLabel('Group by').selectOption('groups');
  await expect(page.getByLabel('Group by')).toHaveValue('groups');
  const sections = overview(page).locator('tbody[data-section]');
  const sectionsBefore = await sections.count();
  await search(page).fill('feature');
  await expect.poll(() => highlighted(page)).not.toEqual([]);
  expect(await sections.count()).toBe(sectionsBefore);
  expect(new Set(await highlighted(page))).toEqual(new Set(['services/m04']));
});

test('hovering a row highlights its cells', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const name = overview(page).locator('th[data-path="services/m06"]');
  await name.hover();
  await expect.poll(() => name.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  // A row that is not hovered has no background of its own.
  const other = overview(page).locator('th[data-path="services/m01"]');
  await expect.poll(() => other.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
});

test('Ctrl/Cmd+F on the Overview focuses the search box', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(overview(page)).toBeVisible();
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('ControlOrMeta+f');
  await expect(search(page)).toBeFocused();
});

test('commit subjects, pull requests and pointers are not searched on the Overview', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  for (const term of ['feature work 5', 'lexer', 'parser']) {
    await search(page).fill(term);
    await expect(status(page)).toHaveText('No matches');
    await expect.poll(() => highlighted(page)).toEqual([]);
  }
});

test('Enter marks the next matching row as current', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await search(page).fill('feature');
  await search(page).press('Enter');
  await expect(overview(page).locator('tr.search-hit.search-current th[data-path]')).toHaveAttribute('data-path', 'services/m04');
  await expect(status(page)).toHaveText('1 of 1 matches');
});
