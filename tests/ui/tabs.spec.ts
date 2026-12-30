import { expect, test, type Page } from '@playwright/test';

async function open(page: Page) {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(page.getByRole('tablist', { name: 'Pages' })).toBeVisible();
}
const tablist = (page: Page) => page.getByRole('tablist', { name: 'Pages' });
const tab = (page: Page, name: string) => tablist(page).getByRole('tab', { name, exact: true });
// Each tab is its shortcut number (aria-hidden) then its label, so the label is the last child.
const tabLabels = (page: Page) => tablist(page).getByRole('tab').evaluateAll((nodes) => nodes.map((n) => n.lastChild?.textContent ?? ''));

test('Overview is selected first and All Wall is always present', async ({ page }) => {
  await open(page);
  await expect(tablist(page).getByRole('tab')).toHaveCount(2);
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'All Wall')).toHaveAttribute('aria-selected', 'false');
  await expect(page.getByRole('tabpanel', { name: 'Overview' })).toBeVisible();
});

test('opening a repository adds one selected tab on demand', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(tab(page, 'services/m04')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'services/m04' })).toBeVisible();
  await tab(page, 'Overview').click();
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(tablist(page).getByRole('tab')).toHaveCount(3);
});

test('roving tabindex: arrows move focus, Enter selects', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Open services/m01', exact: true }).click();
  await tab(page, 'Overview').click();
  await expect(tab(page, 'Overview')).toHaveAttribute('tabindex', '0');
  await expect(tab(page, 'All Wall')).toHaveAttribute('tabindex', '-1');
  await tab(page, 'Overview').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'All Wall')).toBeFocused();
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('End');
  await expect(tab(page, 'services/m01')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Overview')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await expect(tab(page, 'services/m01')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'services/m01')).toBeFocused();
});

test('closing the active tab selects a neighbour and keeps focus in the tablist', async ({ page }) => {
  await open(page);
  for (const path of ['services/m01', 'services/m02', 'services/m03']) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  }
  await tab(page, 'services/m02').click();
  await page.getByRole('button', { name: 'Close services/m02' }).click();
  await expect(tab(page, 'services/m03')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'services/m03')).toBeFocused();
  await expect(page.getByRole('button', { name: 'Close Overview' })).toHaveCount(0);
});

test('reordering by keyboard keeps focus on the moved tab', async ({ page }) => {
  await open(page);
  for (const path of ['services/m01', 'services/m02']) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  }
  await tab(page, 'services/m02').focus();
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  // Auto-retrying: the order changes when the host's pagesChanged arrives.
  await expect.poll(() => tabLabels(page)).toEqual(['Overview', 'All Wall', 'services/m02', 'services/m01']);
  await expect(tab(page, 'services/m02')).toBeFocused();
  const reorder = await page.evaluate(() => window.__posted.filter((m) => m.type === 'reorderPage').at(-1));
  expect(reorder).toEqual({ type: 'reorderPage', pageId: 'detail:services/m02#main', index: 2 });
});

test('the tab row ends in small icon buttons: shortcuts, Go to page (VS Code list) and New page', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('combobox', { name: /Go to page/ })).toHaveCount(0);
  const goTo = page.getByRole('button', { name: 'Go to page…' });
  const add = page.getByRole('button', { name: 'New page' });
  await expect(goTo.locator('svg')).toBeVisible();
  await expect(add).toHaveText('+');
  for (const b of [goTo, add]) expect((await b.boundingBox())!.width).toBeLessThanOrEqual(26);
  const keys = page.getByRole('button', { name: 'Keyboard shortcuts', exact: true });
  await expect(keys.locator('svg')).toBeVisible();
  await keys.click();
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog.getByRole('heading', { name: 'Repository page' })).toBeVisible();
  // Actions with a button or a mark on screen show the same icon.
  await expect(dialog.locator('.help-row', { hasText: 'Scroll to the recorded pointer' }).locator('.help-icon svg')).toBeVisible();
  await expect(dialog.locator('.help-row', { hasText: 'Find commits' }).locator('.help-icon svg')).toBeVisible();
  // Icon and keycaps sit on the first line, also where the words wrap.
  const off = await dialog.locator('.help-row').evaluateAll((rows) => rows.map((row) => {
    const middle = (n: Element | null) => (n ? n.getBoundingClientRect().top + n.getBoundingClientRect().height / 2 : null);
    const key = middle(row.querySelector('kbd'))!;
    const icon = middle(row.querySelector('.help-icon'))!;
    return Math.abs(icon - key);
  }));
  expect(Math.max(...off)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button', { name: 'Close keyboard shortcuts' }).click();
  await expect(dialog).toHaveCount(0);
  await goTo.click();
  await expect.poll(() => page.evaluate(() => window.__posted.filter((m) => m.type === 'requestCommand')))
    .toEqual([{ type: 'requestCommand', command: 'goToPage' }]);
  await add.click();
  await expect.poll(() => page.evaluate(() => window.__posted.filter((m) => m.type === 'requestNewPage').length)).toBe(1);
  // The time sits just before them, without the word.
  const time = page.locator('.tabs .updated');
  await expect(time).toHaveText(/^\d{1,2}:\d{2}/);
  await expect(time).toHaveAttribute('aria-label', /^Updated /);
});

test('a native previous/next command selects through the same host reducer', async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.__hostNavigate(1));
  await expect(tab(page, 'All Wall')).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => window.__hostNavigate(1));
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true');
});

test('the tab row has no scrollbar over the labels: the wheel scrolls it and faded edges show more tabs', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 500 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  for (const p of ['services/m01', 'services/m02', 'services/m03', 'tools/m07', 'tools/m08', 'tools/m09', 'tools/m10']) {
    await page.getByRole('tab', { name: /Overview/ }).click();
    await page.getByRole('button', { name: `Open ${p}`, exact: true }).click();
  }
  await page.getByRole('tab', { name: /Overview/ }).click();
  const list = page.getByRole('tablist', { name: 'Pages' });
  // The row is rebuilt on each render: read it once it has settled.
  await expect.poll(() => list.evaluate((n) => getComputedStyle(n).scrollbarWidth)).toBe('none');
  await list.evaluate((n) => { n.scrollLeft = 0; n.dispatchEvent(new Event('scroll')); });
  await expect(list).toHaveClass(/more-right/);
  await expect(list).not.toHaveClass(/more-left/);
  await list.hover();
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => list.evaluate((n) => n.scrollLeft)).toBeGreaterThan(0);
  await expect(list).toHaveClass(/more-left/);
  await expect(list).not.toHaveClass(/more-right/);
});

test('the repository table and details panel use thin scrollbars that show on hover', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const table = page.getByRole('group', { name: 'Commit graph' });
  await expect(table.locator('svg.lanes')).toBeVisible();
  await page.mouse.move(0, 0);
  expect(await table.evaluate((n) => [getComputedStyle(n).scrollbarWidth, getComputedStyle(n).scrollbarColor]))
    .toEqual(['thin', 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)']);
  await table.hover();
  expect(await table.evaluate((n) => getComputedStyle(n).scrollbarColor)).not.toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)');
});

test('a page tab can be dragged onto another page tab to move there', async ({ page }) => {
  await open(page);
  for (const path of ['services/m01', 'services/m02', 'services/m03']) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  }
  await expect(tab(page, 'services/m03')).toHaveAttribute('draggable', 'true');
  // Leftwards: it takes the target's place, the target moves right.
  await tab(page, 'services/m03').dragTo(tab(page, 'services/m01'));
  await expect.poll(() => tabLabels(page)).toEqual(['Overview', 'All Wall', 'services/m03', 'services/m01', 'services/m02']);
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'reorderPage').at(-1)))
    .toEqual({ type: 'reorderPage', pageId: 'detail:services/m03#main', index: 2 });
  // Rightwards as well.
  await tab(page, 'services/m03').dragTo(tab(page, 'services/m02'));
  await expect.poll(() => tabLabels(page)).toEqual(['Overview', 'All Wall', 'services/m01', 'services/m02', 'services/m03']);
});

test('Overview and All Wall neither drag nor take a dropped tab before them', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Open services/m01', exact: true }).click();
  for (const name of ['Overview', 'All Wall']) await expect(tab(page, name)).not.toHaveAttribute('draggable', 'true');
  await tab(page, 'services/m01').dragTo(tab(page, 'Overview'));
  await tab(page, 'services/m01').dragTo(tab(page, 'All Wall'));
  await tab(page, 'All Wall').dragTo(tab(page, 'services/m01'));
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'reorderPage'))).toEqual([]);
  await expect.poll(() => tabLabels(page)).toEqual(['Overview', 'All Wall', 'services/m01']);
});

test('a pinned page and an unpinned one do not take each other\'s place (pinned stay first)', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&pages=custom');
  await tab(page, 'Backend').click();
  await page.getByRole('button', { name: 'Pin page Backend' }).click();
  await expect(tablist(page).locator('.pin-mark')).toHaveCount(1);
  await tab(page, 'Overview').click();
  await page.getByRole('button', { name: 'Open services/m01', exact: true }).click();
  await expect(tab(page, 'services/m01')).toHaveAttribute('aria-selected', 'true');
  const before = await tabLabels(page);
  await tab(page, 'services/m01').dragTo(tab(page, 'Backend'));
  await tab(page, 'Backend').dragTo(tab(page, 'services/m01'));
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'reorderPage'))).toEqual([]);
  await expect.poll(() => tabLabels(page)).toEqual(before);
});

test('review 4: the drop line is on the side the tab will land (right edge when moving right)', async ({ page }) => {
  await open(page);
  for (const path of ['services/m01', 'services/m02', 'services/m03']) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  }
  await expect(tab(page, 'services/m03')).toHaveAttribute('aria-selected', 'true');
  /** Start dragging `from`, hover `over` (no drop): the line's horizontal offset. */
  const lineOffset = (from: string, over: string) => page.evaluate(([f, o]) => {
    const find = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.lastChild?.textContent === name)!;
    const data = new DataTransfer();
    find(f).dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true }));
    find(o).dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
    const shadow = getComputedStyle(find(o)).boxShadow;
    find(f).dispatchEvent(new DragEvent('dragend', { dataTransfer: data, bubbles: true }));
    return /(-?\d+)px 0px 0px 0px inset/.exec(shadow)?.[1] ?? shadow;
  }, [from, over] as const);
  expect(await lineOffset('services/m03', 'services/m01')).toBe('2'); // left: lands before
  expect(await lineOffset('services/m01', 'services/m03')).toBe('-2'); // right: lands after
});

test('the first nine page tabs show the number their shortcut jumps to, outside their name', async ({ page }) => {
  await open(page);
  for (const path of ['services/m01', 'services/m02']) {
    await tab(page, 'Overview').click();
    await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  }
  await expect(tablist(page).getByRole('tab')).toHaveCount(4);
  const numbers = await tablist(page).getByRole('tab').evaluateAll((nodes) =>
    nodes.map((n) => n.querySelector('.tab-number')?.textContent ?? null));
  expect(numbers.slice(0, 4)).toEqual(['1', '2', '3', '4']);
  await expect(tab(page, 'services/m02')).toHaveAccessibleName('services/m02');
});
