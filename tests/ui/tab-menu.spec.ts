import { expect, test, type Page } from '@playwright/test';

/** The tab's right-click menu is VS Code's own (webview/context in package.json), so the page
 * is checked for what it hands VS Code, and the host's action is applied directly. */
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const menuContext = async (page: Page, name: string) => JSON.parse(
  (await tab(page, name).locator('xpath=..').getAttribute('data-vscode-context')) ?? 'null');

async function openThree(page: Page): Promise<void> {
  await page.goto('/harness.html?fixture=twelve-repositories');
  for (const path of ['services/m01', 'services/m02', 'services/m03']) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
    await expect(tab(page, path)).toHaveAttribute('aria-selected', 'true');
  }
}

test('each tab says what its right-click menu may offer', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  expect(await menuContext(page, 'Overview')).toEqual(
    { webviewSection: 'tab', pageId: 'overview', swClosable: false, swOthers: false, swAny: false });

  await openThree(page);
  expect(await menuContext(page, 'services/m02')).toEqual(
    { webviewSection: 'tab', pageId: 'detail:services/m02#main', swClosable: true, swOthers: true, swAny: true });
  expect(await menuContext(page, 'Overview')).toEqual(
    { webviewSection: 'tab', pageId: 'overview', swClosable: false, swOthers: true, swAny: true });
});

test('Close Others leaves only that repository tab, which then has no others to close', async ({ page }) => {
  await openThree(page);
  await page.evaluate(() => (window as unknown as { __apply(action: unknown): void })
    .__apply({ type: 'closeOthers', pageId: 'detail:services/m02#main' }));
  await expect(page.getByRole('button', { name: /^Close services\// })).toHaveCount(1);
  await expect(tab(page, 'services/m02')).toHaveAttribute('aria-selected', 'true');
  expect((await menuContext(page, 'services/m02')).swOthers).toBe(false);
});

test('Close All leaves Overview and All Wall, and the pinned repository tabs', async ({ page }) => {
  await openThree(page);
  const apply = (action: unknown) => page.evaluate((a) => (window as unknown as { __apply(action: unknown): void }).__apply(a), action);
  await apply({ type: 'pin', pageId: 'detail:services/m01#main', pinned: true });
  await apply({ type: 'closeAll' });
  await expect(page.getByRole('tab')).toHaveText([/Overview/, /All Wall/, /services\/m01/]);
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true');
});

test('Overview and All Wall stay in sight when the tabs scroll', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 600 });
  await openThree(page);
  const list = page.getByRole('tablist', { name: 'Pages' });
  await list.evaluate((n) => { n.scrollLeft = n.scrollWidth; n.dispatchEvent(new Event('scroll')); });
  expect(await list.evaluate((n) => n.scrollLeft)).toBeGreaterThan(0);
  const edge = (await list.boundingBox())!;
  const [first, second] = [(await tab(page, 'Overview').boundingBox())!, (await tab(page, 'All Wall').boundingBox())!];
  expect(Math.abs(first.x - edge.x)).toBeLessThan(3);
  expect(second.x).toBeGreaterThanOrEqual(first.x + first.width - 1);
  // They are on top: a click reaches them, not the tab scrolled beneath.
  await tab(page, 'All Wall').click();
  await expect(tab(page, 'All Wall')).toHaveAttribute('aria-selected', 'true');
});
