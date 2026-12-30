import { expect, test } from '@playwright/test';

// A real workspace after reload: many repositories, each with a long history, arriving
// from the host while the wall is still loading. Switching tabs must not wait for them.
test('while the wall loads after a reload, clicking Overview takes effect at once', async ({ page }) => {
  await page.goto('/harness.html?fixture=large&hostQueue=1');
  const tab = (name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });
  await tab('All Wall').click();
  const clicked = Date.now();
  await tab('Overview').click();
  await expect(tab('Overview')).toHaveAttribute('aria-selected', 'true', { timeout: 20000 });
  // Measured ~400 ms (down from ~3000 ms): the histories of a reload now come as one batch,
  // so the click waits for one wall render (~190 ms), not for every history to be rendered.
  expect(Date.now() - clicked).toBeLessThan(600);
});

test('an outline shows the rows and branches, bars for the rest, and judges nothing', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&partial=1');
  const table = page.getByRole('table', { name: 'Repositories' });
  await expect(table).toHaveAttribute('aria-busy', 'true');
  await expect(table.getByRole('button', { name: 'Open services/m04', exact: true })).toBeVisible();
  await expect(table.locator('.cleanup').first()).toBeHidden();
  const status = table.locator('td[data-column="status"]').first();
  expect(await status.evaluate((n) => getComputedStyle(n, '::after').animationName)).toBe('sw-shimmer');
});

test('while loading, nothing on any page says a field is unavailable', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&partial=1');
  await expect(page.locator('.overview.partial')).toBeVisible();
  // (A history that really failed still says so.)
  const says = () => page.locator('main').evaluate((n) => (n as HTMLElement).innerText.replace(/History unavailable:.*/g, '').match(/unavailable|status \?|base \?|branch unknown/gi));
  expect(await says()).toBeNull();
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.card').first()).toBeVisible();
  expect(await says()).toBeNull();
});
