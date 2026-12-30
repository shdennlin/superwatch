import { expect, test } from '@playwright/test';

// A real workspace after reload: many repositories, each with a long history. A click waits
// behind every redraw that is queued before it, so what keeps tab switching immediate is that
// the histories arrive as one batch and are drawn together. Counted, not timed: a time
// limit measures the machine.
test('loading the wall draws the histories together, not one redraw each', async ({ page }) => {
  await page.goto('/harness.html?fixture=large&hostQueue=1');
  const tab = (name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });
  await expect(tab('All Wall')).toBeVisible();
  await page.evaluate(() => {
    const counter = window as unknown as { __redraws: number };
    counter.__redraws = 0;
    new MutationObserver(() => { counter.__redraws += 1; }).observe(document.querySelector('main')!, { childList: true });
  });
  await tab('All Wall').click();
  const cards = page.locator('.card');
  await expect(cards.first().locator('.commit').first()).toBeVisible();
  await expect(cards.last().locator('.commit').first()).toBeAttached();
  expect(await cards.count()).toBeGreaterThan(8);
  // The page, then its histories; one spare. One redraw per history would be one per card.
  expect(await page.evaluate(() => (window as unknown as { __redraws: number }).__redraws)).toBeLessThanOrEqual(3);
  await tab('Overview').click();
  await expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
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
