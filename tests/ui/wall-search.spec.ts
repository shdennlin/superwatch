import { expect, test, type Page } from '@playwright/test';

const cards = (page: Page) => page.getByRole('article', { name: /^Repository / });
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });
const search = (page: Page) => page.getByRole('searchbox', { name: 'Search repositories and branches' });
const status = (page: Page) => page.locator('.page-search span[aria-live]');
/** Repository names of the highlighted cards. */
const highlighted = (page: Page) => page.locator('article.card.search-hit')
  .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label')));

async function openWall(page: Page, query = '') {
  await page.goto(`/harness.html?fixture=twelve-repositories${query}`);
  await tab(page, 'All Wall').click();
  await expect(cards(page)).toHaveCount(14);
}

test('typing highlights the matching card, keeps every card, and keeps the box focused', async ({ page }) => {
  await openWall(page);
  await search(page).click();
  await search(page).pressSequentially('feature');
  await expect(search(page)).toBeFocused();
  // services/m01's tip is "Merge pull request #82 from example/feature", so it matches too.
  await expect.poll(() => highlighted(page)).toEqual(['Repository services/m01', 'Repository services/m04']);
  await expect(cards(page)).toHaveCount(14);
  await expect(status(page)).toHaveText('2 matches');
});

test('a matching card has a visible outline, and no thick bar stacked on it', async ({ page }) => {
  await openWall(page);
  await search(page).fill('feature');
  const hit = page.getByRole('article', { name: 'Repository services/m04' });
  await expect.poll(() => hit.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
  await expect.poll(() => hit.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
  await expect.poll(() => page.getByRole('article', { name: 'Repository services/m06' })
    .evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
});

test('a grouped wall keeps every section and highlights only the matching card', async ({ page }) => {
  await openWall(page, '&groups=1');
  await page.getByLabel('Group by').selectOption('groups');
  await expect(page.getByLabel('Group by')).toHaveValue('groups');
  const sections = page.locator('section.wall-group');
  const before = await sections.count();
  await search(page).fill('feature');
  await expect.poll(() => highlighted(page)).not.toEqual([]);
  expect(await sections.count()).toBe(before);
  expect(new Set(await highlighted(page))).toEqual(new Set(['Repository services/m01', 'Repository services/m04']));
});

test('a card keeps its branch as search text, so the match survives a hidden Branch column', async ({ page }) => {
  await openWall(page);
  await expect(page.getByRole('article', { name: 'Repository services/m04' })).toHaveAttribute('data-search', /feature/);
});

test('Escape clears the box and the highlight', async ({ page }) => {
  await openWall(page);
  await search(page).fill('zzzz');
  await expect(status(page)).toHaveText('No matches');
  await search(page).press('Escape');
  await expect(search(page)).not.toBeFocused();
  await expect(search(page)).toHaveValue('');
  await expect(status(page)).toHaveText('');
  await expect(page.locator('article.card.search-hit')).toHaveCount(0);
});

test('Ctrl/Cmd+F on the All Wall focuses the search box', async ({ page }) => {
  await openWall(page);
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('ControlOrMeta+f');
  await expect(search(page)).toBeFocused();
});

test('a pull request subject highlights the card of its repository', async ({ page }) => {
  await openWall(page);
  await search(page).fill('lexer');
  await expect.poll(() => highlighted(page)).toEqual(['Repository services/m04']);
});

test('a pointer subject highlights the card of the repository that records it', async ({ page }) => {
  await openWall(page);
  await search(page).fill('parser');
  await expect.poll(() => highlighted(page)).toEqual(['Repository services/m01']);
});

test('a matching commit line in a card graph is highlighted, and its card is marked', async ({ page }) => {
  await openWall(page);
  await search(page).fill('side work');
  await expect(page.locator('.card-graph .commit.search-hit')).toHaveText(/side work/);
  await expect(page.locator('.card-graph .commit.search-hit')).toHaveCount(1);
  await expect.poll(() => highlighted(page)).toEqual(['Repository services/m04']);
});

test('Enter and Shift+Enter step through the matching cards, wrapping at the ends', async ({ page }) => {
  await openWall(page);
  await search(page).fill('feature');
  await search(page).press('Enter');
  await expect(page.locator('article.card.search-current')).toHaveAttribute('aria-label', 'Repository services/m01');
  await expect(status(page)).toHaveText('1 of 2 matches');
  await search(page).press('Enter');
  await expect(page.locator('article.card.search-current')).toHaveAttribute('aria-label', 'Repository services/m04');
  await search(page).press('Enter');
  await expect(page.locator('article.card.search-current')).toHaveAttribute('aria-label', 'Repository services/m01');
  await search(page).press('Shift+Enter');
  await expect(page.locator('article.card.search-current')).toHaveAttribute('aria-label', 'Repository services/m04');
  await expect(search(page)).toBeFocused();
});

test('card graphs use narrower lanes than the page graph', async ({ page }) => {
  await openWall(page);
  const width = await page.getByRole('article', { name: 'Repository services/m04' })
    .locator('.history').evaluate((el) => parseFloat(getComputedStyle(el).getPropertyValue('--graph-w')));
  expect(width).toBeLessThanOrEqual(24);
});

test('a commit is found by hash or author, also on a row the card has not painted', async ({ page }) => {
  // 3000 commits per card: only the rows near each card's top are painted.
  await page.goto('/harness.html?fixture=twelve-repositories&headRow=0&rows=3000');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  await expect(card.locator('.commit').first()).toBeVisible();
  await expect(card.getByText('deep 2500', { exact: true })).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search repositories and branches' }).fill('deep 2500');
  await expect(card.locator('.commit.search-hit')).toHaveText(/deep 2500/);
  await expect(card.locator('.commit.search-hit')).toBeInViewport();
  const oid = (await card.locator('.commit.search-hit').getAttribute('data-oid'))!;
  await page.getByRole('searchbox', { name: 'Search repositories and branches' }).fill(oid);
  await expect(card.locator('.commit.search-hit')).toHaveText(/deep 2500/);
});
