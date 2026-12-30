import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string) {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
}
// The top row is commit 300 of this fixture: authored 1_763_317_970, committed 1_763_318_000.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shown = (seconds: number) => {
  const d = new Date(seconds * 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
const posted = (page: Page, type: string) =>
  page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('the Date header cycles author, commit and age dates, and each row says which time it shows', async ({ page }) => {
  await page.clock.install({ time: (1_763_300_000 + 7 * 3600) * 1000 });
  await openRepo(page, 'services/m04');
  const head = page.getByRole('button', { name: /^Date column/ });
  await expect(head).toHaveText('Date · author');
  const first = page.getByRole('group', { name: 'Commit graph' }).locator('button.commit').first().locator('.cell.date');
  await expect(first).toHaveText(shown(1_763_317_970));
  expect(await first.getAttribute('title')).toMatch(/^Committed .+\nAuthored .+$/s);

  await head.click();
  expect((await posted(page, 'setDateMode')).at(-1)).toMatchObject({ type: 'setDateMode', dateMode: 'commit' });
  await expect(head).toHaveText('Date · commit');
  await expect(first).toHaveText(shown(1_763_318_000));

  await head.click();
  await expect(head).toHaveText('Date · age');
  await expect(first).toHaveText(/^(now|\d+(m|h|d|w|mo|y))$/);
  expect(await first.getAttribute('title')).toMatch(/^Committed .+\nAuthored .+$/s);

  await head.click();
  await expect(head).toHaveText('Date · author');
});

test('age dates move on with the clock, like the wall', async ({ page }) => {
  // The top row is commit 300 of this fixture, committed at 1_763_318_000.
  await page.clock.install({ time: (1_763_318_000 + 5) * 1000 });
  await openRepo(page, 'services/m04');
  await page.getByRole('button', { name: /^Date column/ }).click();
  await page.getByRole('button', { name: /^Date column/ }).click();
  const first = page.getByRole('group', { name: 'Commit graph' }).locator('button.commit').first().locator('.cell.date');
  await expect(first).toHaveText('now');
  await page.clock.runFor(2 * 3600 * 1000);
  await expect(first).toHaveText('2h');
});
