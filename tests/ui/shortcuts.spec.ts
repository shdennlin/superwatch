import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string) {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('tab', { name: path, exact: true })).toHaveAttribute('aria-selected', 'true');
}
const trigger = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true });
const option = (page: Page, name: string) => page.getByRole('option', { name, exact: true });
const search = (page: Page, label: string) => page.getByRole('searchbox', { name: `Search ${label}` });

test('B opens the Branches picker with its search focused; Ctrl+N/P move through it and Enter picks', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('b');
  await expect(search(page, 'Branches')).toBeFocused();
  await page.keyboard.press('Control+n');
  await expect(option(page, 'feature')).toBeFocused();
  await page.keyboard.press('Control+n');
  await expect(option(page, 'origin/develop')).toBeFocused();
  await page.keyboard.press('Control+p');
  await expect(option(page, 'feature')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(trigger(page, 'Branches')).toHaveText('feature');
});

test('letters typed in the picker search are text, not toolbar shortcuts', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.keyboard.press('b');
  await expect(search(page, 'Branches')).toBeFocused();
  await page.keyboard.type('pr');
  await expect(search(page, 'Branches')).toHaveValue('pr');
});

test('the toolbar controls advertise their shortcuts', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await expect(page.getByRole('button', { name: 'Refresh now' })).toHaveAttribute('aria-keyshortcuts', 'r');
  await expect(page.getByRole('button', { name: 'Scroll to the recorded pointer' })).toHaveAttribute('aria-keyshortcuts', 'p');
  await expect(page.getByRole('button', { name: 'Scroll to the checkout commit' })).toHaveAttribute('aria-keyshortcuts', 'h');
});

const rows = (page: Page) => page.getByRole('group', { name: 'Commit graph' }).locator('button.commit');

test('j and k move through the commits and select the one reached; g and G go to the first and last', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('j');
  await expect(rows(page).nth(0)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('j');
  await expect(rows(page).nth(1)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('k');
  await expect(rows(page).nth(0)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Shift+G');
  await expect(rows(page).last()).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('g');
  await expect(rows(page).nth(0)).toHaveAttribute('aria-pressed', 'true');
});

test('? opens the shortcut list; Escape closes it', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Refresh now');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('f opens the find box with focus in it; Escape closes the Branches picker', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('f');
  await expect(page.getByRole('searchbox', { name: 'Find commits' })).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('b');
  await expect(trigger(page, 'Branches')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(trigger(page, 'Branches')).toHaveAttribute('aria-expanded', 'false');
});

test('q closes the current repository tab; Q closes every repository tab and keeps Overview', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  for (const path of ['services/m01', 'services/m02', 'services/m03']) {
    await page.getByRole('tab', { name: 'Overview', exact: true }).click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  }
  await page.getByRole('tab', { name: 'services/m02', exact: true }).click();
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('q');
  await expect(page.getByRole('tab', { name: 'services/m02', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'services/m01', exact: true })).toHaveCount(1);
  await page.keyboard.press('Q');
  await expect(page.getByRole('button', { name: /^Close services\//i })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toHaveCount(1);
});
