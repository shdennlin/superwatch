import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string) {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('tab', { name: path, exact: true })).toHaveAttribute('aria-selected', 'true');
}
const graph = (page: Page) => page.getByRole('group', { name: 'Commit graph' });
const rows = (page: Page) => graph(page).locator('button.commit');
const trigger = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true });
const option = (page: Page, name: string) => page.getByRole('option', { name, exact: true });
const search = (page: Page, label: string) => page.getByRole('searchbox', { name: `Search ${label}` });
// Options of one picker only (the repository picker is a native select with options too).
const listOf = (page: Page, label: string) => page.getByRole('listbox', { name: label });

test('authors: search, pick several at once, and the rest are dimmed', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await expect(trigger(page, 'Authors')).toHaveText('All');
  await trigger(page, 'Authors').click();
  await search(page, 'Authors').fill('grace');
  await expect(listOf(page, 'Authors').getByRole('option')).toHaveCount(1);
  await option(page, 'Grace Hopper').click();
  await expect(trigger(page, 'Authors')).toHaveText('Grace Hopper');
  await expect(graph(page).locator('button.commit.dimmed')).toHaveCount(3);
  // The panel stays open for more picks: its search text is kept too.
  await expect(search(page, 'Authors')).toHaveValue('grace');
  await search(page, 'Authors').fill('');
  await option(page, 'Ada Lovelace').click();
  await expect(trigger(page, 'Authors')).toHaveText('2 selected');
  // Two authors are highlighted: fewer rows are dimmed than with one.
  expect(await graph(page).locator('button.commit.dimmed').count()).toBeLessThan(3);
});

test('branches: several can be shown together, each one’s history joined', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await trigger(page, 'Branches').click();
  await option(page, 'origin/develop').click();
  await expect(rows(page)).toHaveCount(2);
  await option(page, 'feature').click();
  await expect(trigger(page, 'Branches')).toHaveText('2 selected');
  // The feature branch's history joins the develop history it shares.
  await expect(rows(page).filter({ hasText: /feature 2/ })).toHaveCount(1);
  await expect(rows(page).filter({ hasText: /base/ })).toHaveCount(1);
  expect(await rows(page).count()).toBeGreaterThan(2);
});

test('a long list is searched; Escape closes it back to its button; Clear shows everything', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await trigger(page, 'Branches').click();
  await search(page, 'Branches').fill('develop');
  await expect(listOf(page, 'Branches').getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Branches' })).toBeHidden();
  await expect(trigger(page, 'Branches')).toBeFocused();
  await trigger(page, 'Branches').click();
  await option(page, 'origin/develop').click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(trigger(page, 'Branches')).toHaveText('Show All');
  await expect(rows(page)).toHaveCount(6);
});

test('the keyboard picks an option with Enter, like a click', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await trigger(page, 'Authors').click();
  await search(page, 'Authors').fill('linus');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(trigger(page, 'Authors')).toHaveText(/Linus/);
});

test('the picker text is as large as the page text, not smaller', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await trigger(page, 'Branches').click();
  await expect(listOf(page, 'Branches')).toBeVisible();
  const sizes = await page.evaluate(() => {
    const size = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).fontSize);
    return { page: size('body'), trigger: size('button.multi-trigger'), option: size('.multi-option'), clear: size('.multi-clear') };
  });
  expect(sizes.trigger).toBe(sizes.page);
  expect(sizes.option).toBe(sizes.page);
  expect(sizes.clear).toBe(sizes.page);
});

test('the toolbar text (repository picker and the filter labels) is as large as the page text', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const sizes = await page.evaluate(() => {
    const size = (sel: string) => parseFloat(getComputedStyle(document.querySelector(sel)!).fontSize);
    return {
      page: size('body'),
      repo: size('.toolbar select.dropdown'),
      label: size('.toolbar .tool > label'),
      remote: size('.toolbar .tool.check > label'),
    };
  });
  expect(sizes.repo).toBe(sizes.page);
  expect(sizes.label).toBe(sizes.page);
  expect(sizes.remote).toBe(sizes.page);
});

test('branches: exclude hides the commits the selected branches reach; include shows them again', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await trigger(page, 'Branches').click();
  await option(page, 'origin/develop').click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByRole('radio', { name: 'Exclude', exact: true }).click();
  await expect(trigger(page, 'Branches')).toHaveText('Exclude: origin/develop');
  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page).filter({ hasText: /base/ })).toHaveCount(0);
  await page.getByRole('radio', { name: 'Include', exact: true }).click();
  await expect(trigger(page, 'Branches')).toHaveText('origin/develop');
  await expect(rows(page)).toHaveCount(2);
});
