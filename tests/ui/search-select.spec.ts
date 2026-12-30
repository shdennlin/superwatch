import { expect, test, type Locator, type Page } from '@playwright/test';

/** Going back into a search box selects what it holds, so typing replaces it. */
const selection = (input: Locator) => input.evaluate((n: HTMLInputElement) => n.value.slice(n.selectionStart ?? 0, n.selectionEnd ?? 0));
const leave = (page: Page) => page.locator('body').click({ position: { x: 1, y: 1 } });
const pageSearch = (page: Page) => page.getByRole('searchbox', { name: 'Search repositories and branches' });

test('the page search selects its text when entered by click, Cmd/Ctrl+F, or Cmd/Ctrl+F again', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const search = pageSearch(page);
  await search.fill('m04');
  await leave(page);
  await search.click();
  expect(await selection(search)).toBe('m04');
  // A second click places the caret, for editing.
  await search.click({ position: { x: 5, y: 5 } });
  expect(await selection(search)).toBe('');
  await page.keyboard.press('ControlOrMeta+f');
  expect(await selection(search)).toBe('m04');
  await leave(page);
  await page.keyboard.press('ControlOrMeta+f');
  await page.keyboard.type('m05');
  await expect(search).toHaveValue('m05');
});

test('Find commits selects its text when entered again, and typing is never replaced by a re-render', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await leave(page);
  await page.keyboard.press('f');
  const find = page.getByRole('searchbox', { name: 'Find commits' });
  await expect(find).toBeFocused();
  // Every keystroke re-renders the page: the characters must still add up.
  await page.keyboard.type('feature');
  await expect(find).toHaveValue('feature');
  await page.keyboard.press('ControlOrMeta+f');
  expect(await selection(find)).toBe('feature');
  await leave(page);
  await page.keyboard.press('f');
  await expect(find).toBeFocused();
  expect(await selection(find)).toBe('feature');
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await expect(find).toBeFocused();
  expect(await selection(find)).toBe('feature');
});
