import { expect, test, type Page } from '@playwright/test';

const header = (page: Page, column: string) => page.locator(`thead th[data-column="${column}"]`);
const handle = (page: Page, column: string) => header(page, column).locator('.col-resize');
// Measured in one step on the live element: the table may be redrawn between steps.
const widthOf = (page: Page, column: string) => header(page, column).evaluate((th) => th.getBoundingClientRect().width);
const sent = (page: Page) => page.evaluate(() => window.__posted.filter((m) => m.type === 'setColumnWidth'));

async function drag(page: Page, column: string, dx: number) {
  // Let the first renders settle (snapshot, pages) so the handle is not replaced mid-drag.
  await expect(handle(page, column)).toBeVisible();
  await page.waitForLoadState('networkidle');
  let box: { x: number; y: number; width: number; height: number } | null = null;
  await expect.poll(async () => (box = await handle(page, column).boundingBox())).not.toBeNull();
  box = box!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
}

test('dragging a header edge narrows the column, every cell clips to it, and the width is saved', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(handle(page, 'branch')).toHaveAttribute('aria-label', 'Resize Branch column');
  const before = await widthOf(page, 'branch');
  await drag(page, 'branch', -60);
  await expect.poll(() => sent(page)).toHaveLength(1);
  const [message] = await sent(page);
  expect(message.column).toBe('branch');
  expect(message.width).toBeLessThan(before - 40);
  // Saved through the host and drawn at that width (header and body cells alike).
  await expect.poll(() => widthOf(page, 'branch')).toBeLessThan(before - 40);
  const cells = await page.locator('td[data-column="branch"]').evaluateAll((tds) => tds.map((td) => Math.round(td.getBoundingClientRect().width)));
  expect(new Set(cells).size).toBe(1);
  await expect(page.locator('td[data-column="branch"] .cell-clip').first()).toBeVisible();
});

test('the width never goes under 40px; double-click fits the content again', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const natural = await widthOf(page, 'repository');
  await drag(page, 'repository', -600);
  await expect.poll(async () => (await sent(page)).at(-1)?.width).toBe(40);
  await handle(page, 'repository').dblclick();
  await expect.poll(async () => (await sent(page)).at(-1)).toEqual({ type: 'setColumnWidth', column: 'repository', width: null });
  await expect.poll(async () => Math.abs((await widthOf(page, 'repository')) - natural)).toBeLessThan(2);
});

test('keyboard: arrows step the width and focus stays on the handle; Delete fits the content', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(handle(page, 'status')).toBeVisible();
  await handle(page, 'status').focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await sent(page)).length).toBe(1);
  const first = (await sent(page))[0].width as number;
  await expect(handle(page, 'status')).toBeFocused();
  await expect(handle(page, 'status')).toHaveAttribute('aria-valuenow', String(first));
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await sent(page)).at(-1)?.width).toBe(first + 64);
  await expect(handle(page, 'status')).toHaveAttribute('aria-valuenow', String(first + 64));
  await expect(handle(page, 'status')).toBeFocused();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await sent(page)).at(-1)?.width).toBeNull();
  await expect(handle(page, 'status')).not.toHaveAttribute('aria-valuenow', /.+/);
});

test('arrow presses in quick succession all count (none is lost to the host round trip)', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(handle(page, 'base')).toBeVisible();
  await handle(page, 'base').focus();
  const start = await header(page, 'base').evaluate((th) => {
    const s = getComputedStyle(th);
    return th.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
  });
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await sent(page)).length).toBe(3);
  expect((await sent(page)).at(-1)?.width).toBe(Math.round(start + 48));
  await expect(handle(page, 'base')).toBeFocused();
});

const sentOrder = (page: Page) => page.evaluate(() => window.__posted.filter((m) => m.type === 'setColumnOrder'));
const headerOrder = (page: Page) => page.locator('thead th[data-column]').evaluateAll((ths) => ths.map((th) => (th as HTMLElement).dataset.column));

test('dragging a header moves its column after the target, and the order is saved', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(header(page, 'branch')).toBeVisible();
  await page.waitForLoadState('networkidle');
  const target = header(page, 'updated');
  const box = await target.boundingBox();
  await header(page, 'branch').dragTo(target, { targetPosition: { x: box!.width - 2, y: box!.height / 2 } });
  await expect.poll(async () => (await sentOrder(page)).at(-1)).toEqual({
    type: 'setColumnOrder', columns: ['status', 'upstream', 'base', 'pointer', 'ci', 'openPr', 'pr', 'updated', 'branch'],
  });
  await expect.poll(() => headerOrder(page)).toEqual(['repository', 'status', 'upstream', 'base', 'pointer', 'pr', 'updated', 'branch']);
});

test('Alt+arrow moves the focused column with the keyboard and keeps it focused', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await header(page, 'status').focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect.poll(async () => (await sentOrder(page)).at(-1)?.columns?.slice(0, 2)).toEqual(['status', 'branch']);
  await expect.poll(() => headerOrder(page)).toEqual(['repository', 'status', 'branch', 'upstream', 'base', 'pointer', 'pr', 'updated']);
  await expect(header(page, 'status')).toBeFocused();
});

test('dragging a column handle resizes and does not move the column', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(handle(page, 'branch')).toBeVisible();
  await page.waitForLoadState('networkidle');
  const box = await handle(page, 'branch').boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 30, box!.y + box!.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await sent(page)).length).toBe(1);
  expect(await sentOrder(page)).toEqual([]);
  await expect.poll(() => headerOrder(page)).toEqual(['repository', 'branch', 'status', 'upstream', 'base', 'pointer', 'pr', 'updated']);
});

test('grouped Overview: a column drag moves the column, and a group drag over the header does nothing', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByLabel('Group by').selectOption('groups');
  await expect(page.getByLabel('Group by')).toHaveValue('groups');
  const target = header(page, 'updated');
  await expect(target).toBeVisible();
  await page.waitForLoadState('networkidle');
  const box = await target.boundingBox();
  await header(page, 'branch').dragTo(target, { targetPosition: { x: box!.width - 2, y: box!.height / 2 } });
  await expect.poll(() => headerOrder(page)).toEqual(['repository', 'status', 'upstream', 'base', 'pointer', 'pr', 'updated', 'branch']);
  // A group heading is a drag source of its own; dropped on a column header it must not move anything.
  const sent0 = (await sentOrder(page)).length;
  await page.evaluate(({ from, to }) => {
    const source = document.querySelector<HTMLElement>(from)!;
    const dest = document.querySelector<HTMLElement>(to)!;
    const data = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
    dest.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
    dest.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
  }, { from: 'tbody.section .section-head', to: 'thead th[data-column="status"]' });
  expect((await sentOrder(page)).length).toBe(sent0);
  await expect.poll(() => headerOrder(page)).toEqual(['repository', 'status', 'upstream', 'base', 'pointer', 'pr', 'updated', 'branch']);
});

test('with GitHub on, Open PR stays right before Last PR after a column moves', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  await expect(header(page, 'pr')).toBeVisible();
  await page.waitForLoadState('networkidle');
  const target = header(page, 'updated');
  const box = await target.boundingBox();
  // Drag Last PR to just after Updated: Open PR comes with it, right before it.
  await header(page, 'pr').dragTo(target, { targetPosition: { x: box!.width - 2, y: box!.height / 2 } });
  await expect.poll(() => headerOrder(page)).toEqual(
    ['repository', 'branch', 'status', 'upstream', 'base', 'pointer', 'ci', 'updated', 'openPr', 'pr']);
  const posted = (await page.evaluate(() => window.__posted.filter((m) => m.type === 'setColumnOrder'))).at(-1) as { columns: string[] };
  expect(posted.columns.indexOf('pr')).toBe(posted.columns.indexOf('openPr') + 1);
});
