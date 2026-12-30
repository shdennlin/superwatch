import { expect, test, type Page } from '@playwright/test';

/** Review findings A, E, G, H, K and M (2026-11-18): each case failed before its fix. */

const open = async (page: Page, path: string) => {
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
};
const rerender = (page: Page) => page.evaluate(() => window.__send({ version: 1, type: 'trust', trusted: true }));
const posted = (page: Page, type: string) => page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('A: a commit selected on one repository page keeps its details after selecting on another page and coming back', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 800 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await open(page, 'services/m04');
  await page.getByRole('button', { name: /feature 2/ }).click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  await expect(panel).toContainText('tokens.rs');
  await open(page, 'services/m02');
  await page.getByRole('button', { name: /services\/m02 parent/ }).click();
  await expect(panel).toContainText('tokens.rs');
  await page.getByRole('tab', { name: 'services/m04' }).click();
  // This commit's panel (its ID), with its files read, not waiting forever.
  await expect(panel).toContainText('000000000000000000000000000000000000012d');
  await expect(panel.getByRole('group', { name: 'Changed files' })).toContainText('tokens.rs');
  await expect(panel).not.toContainText('Reading changed files');
});

test('E: an open Uncommitted Changes panel survives another checkout answering in between', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await open(page, 'services/m04');
  await page.getByRole('button', { name: /^Uncommitted Changes/ }).click();
  const panel = page.getByRole('region', { name: 'Uncommitted changes' });
  await expect(panel).toContainText('tokens.rs');
  // Another page's checkout answered last (as when a second dirty checkout is opened).
  await page.evaluate(() => window.__send({ version: 1, type: 'workingChanges', entry: {
    repoId: 'services/m02', checkoutId: 'services/m02#main', generation: 3, state: 'ready', error: null,
    changes: { version: 1, generation: 3, repoId: 'services/m02', checkoutId: 'services/m02#main', head: null, workdir: 'services/m02',
      files: [], truncated: false } } }));
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('tab', { name: 'services/m04' }).click();
  await expect(panel).toContainText('tokens.rs');
  await expect(panel).not.toContainText('Reading uncommitted changes');
});

test('M: a restored Uncommitted selection on a now clean checkout is dropped and never asked for', async ({ page }) => {
  const state = { version: 1, selected: { 'detail:services/m03#main': 'working' } };
  await page.goto(`/harness.html?fixture=twelve-repositories&state=${encodeURIComponent(JSON.stringify(state))}`);
  await open(page, 'services/m03');
  await rerender(page);
  await page.waitForTimeout(200);
  expect(await posted(page, 'requestWorkingChanges')).toEqual([]);
  const kept = await page.evaluate(() => (window as unknown as { __viewState(): { selected?: Record<string, string> } }).__viewState().selected ?? {});
  expect(kept['detail:services/m03#main']).toBeUndefined();
});

test('G: a column drag survives the table being redrawn mid-drag', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const handle = page.locator('thead th[data-column="branch"] .col-resize');
  await expect(handle).toBeVisible();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 3, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(box.x - 20, box.y + 5, { steps: 3 });
  await rerender(page); // a snapshot arrives while dragging
  await page.mouse.move(box.x - 50, box.y + 5, { steps: 3 });
  await page.mouse.up();
  await expect.poll(async () => (await posted(page, 'setColumnWidth')).length).toBe(1);
  const [sent] = await posted(page, 'setColumnWidth');
  expect(sent.column).toBe('branch');
});

test('H: keyboard focus stays on the Uncommitted Changes row; a resize handle does not take focus back later', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await open(page, 'services/m04');
  const row = page.getByRole('button', { name: /^Uncommitted Changes/ });
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Uncommitted changes' })).toContainText('tokens.rs');
  await expect(row).toBeFocused();
  // Overview: step a column with the keyboard, then click empty space; a later redraw
  // must not put focus back on the handle.
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  const handle = page.locator('thead th[data-column="status"] .col-resize');
  await handle.focus();
  await page.keyboard.press('ArrowRight');
  await expect(handle).toBeFocused();
  await page.mouse.click(5, 400);
  await rerender(page);
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => document.activeElement?.classList.contains('col-resize'))).toBe(false);
});

test('K: the tab row fade follows a resize without waiting for a redraw', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 500 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  for (const p of ['services/m01', 'services/m02', 'services/m03', 'tools/m07']) await open(page, p);
  const list = page.getByRole('tablist', { name: 'Pages' });
  await list.evaluate((n) => { n.scrollLeft = 0; n.dispatchEvent(new Event('scroll')); });
  await expect(list).toHaveClass(/more-right/);
  await page.setViewportSize({ width: 2400, height: 500 });
  await expect(list).not.toHaveClass(/more-right/);
  // And back: narrowing must bring the hint back (no scroll event happens then).
  await page.setViewportSize({ width: 700, height: 500 });
  await expect(list).toHaveClass(/more-right/);
});

// ---- second review (b263c2d..40ee3a3) ------------------------------------------------

const FEATURE2 = '000000000000000000000000000000000000012d';
const detailsMessage = (state: 'pending' | 'error') => ({ version: 1, type: 'commitDetails', entry: {
  repoId: 'services/m04', checkoutId: 'services/m04#main', oid: FEATURE2, generation: 3, state, details: null,
  error: state === 'error' ? { code: 'deadline', message: 'BOOM-ERR' } : null } });

test('2a: reselecting a commit whose details failed shows the new read, not the old error', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&historyDelay=1500');
  await open(page, 'services/m04');
  const row = page.getByRole('button', { name: /feature 2/ });
  await row.click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  await expect(panel).toContainText('tokens.rs');
  await page.evaluate((m) => window.__send(m), detailsMessage('error'));
  await expect(panel).toContainText('BOOM-ERR');
  await row.click(); // deselect
  await row.click(); // reselect: asked again; the host says it is reading
  await page.evaluate((m) => window.__send(m), detailsMessage('pending'));
  await expect(panel).toContainText('Reading changed files');
  await expect(panel).not.toContainText('BOOM-ERR');
});

test('2b: an error replayed after a reload is asked again once, not kept forever', async ({ page }) => {
  const state = { version: 1, selected: { 'detail:services/m04#main': FEATURE2 } };
  await page.goto(`/harness.html?fixture=twelve-repositories&state=${encodeURIComponent(JSON.stringify(state))}`);
  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toBeVisible();
  // The host replays its last answer to the reloaded page: an error.
  await page.evaluate((m) => window.__send(m), detailsMessage('error'));
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
  const asks = () => page.evaluate((oid) => window.__posted.filter((m) => m.type === 'requestCommitDetails' && m.oid === oid).length, FEATURE2);
  await expect.poll(asks).toBe(1);
  await expect(page.getByRole('region', { name: 'Selected commit' })).toContainText('tokens.rs');
  await rerender(page);
  await page.waitForTimeout(200);
  expect(await asks()).toBe(1);
});

test('6: a resize handle keeps focus when the webview loses focus and comes back', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const handle = page.locator('thead th[data-column="status"] .col-resize');
  await expect(handle).toBeVisible();
  await handle.focus();
  await page.keyboard.press('ArrowRight');
  await expect(handle).toHaveAttribute('aria-valuenow', /\d+/);
  await page.waitForTimeout(200); // the width's own redraw has happened
  await expect(handle).toBeFocused();
  // The webview loses focus (another window): the handle is blurred, focus stays on it.
  await handle.evaluate((n) => n.dispatchEvent(new FocusEvent('blur')));
  await page.waitForTimeout(50);
  await rerender(page);
  await page.waitForTimeout(200);
  // Read once (no retrying): the redraw must have put focus back on the handle.
  expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.parentElement?.dataset.column)).toBe('status');
});

test('7: a drag ends when a move arrives with no button held (a missed release)', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const head = page.locator('thead th[data-column="branch"]');
  const handle = head.locator('.col-resize');
  await expect(handle).toBeVisible();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 3, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(box.x - 20, box.y + 5, { steps: 3 });
  // The release happened outside and never arrived; the next move has no button held.
  await page.evaluate((x) => window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, buttons: 0 })), box.x - 80);
  await expect.poll(async () => (await posted(page, 'setColumnWidth')).length).toBe(1);
  const width = (await posted(page, 'setColumnWidth'))[0].width as number;
  await page.evaluate((x) => window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, buttons: 0 })), box.x - 150);
  await page.waitForTimeout(100);
  expect((await posted(page, 'setColumnWidth')).length).toBe(1);
  expect(await head.evaluate((th) => th.querySelector<HTMLElement>('.cell-clip')?.style.getPropertyValue('--sw-col-w'))).toBe(`${width}px`);
});

// ---- third review (40ee3a3..174ff2d) -------------------------------------------------

test('review 3 #3: an answer this page did not ask for does not replace details already read', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 800 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await open(page, 'services/m04');
  await page.getByRole('button', { name: /feature 2/ }).click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  await expect(panel.getByRole('group', { name: 'Changed files' })).toContainText('tokens.rs');
  // The last ask is another page's; coming back shows the kept answer.
  await open(page, 'services/m02');
  await page.getByRole('button', { name: /services\/m02 parent/ }).click();
  await page.getByRole('tab', { name: 'services/m04' }).click();
  await expect(panel.getByRole('group', { name: 'Changed files' })).toContainText('tokens.rs');
  // The host reads this commit again on its own (Open all changes): reading, then failing.
  await page.evaluate((m) => window.__send(m), detailsMessage('pending'));
  await page.waitForTimeout(100);
  await expect(panel).not.toContainText('Reading changed files');
  await page.evaluate((m) => window.__send(m), detailsMessage('error'));
  await page.waitForTimeout(100);
  await expect(panel).not.toContainText('BOOM-ERR');
  await expect(panel.getByRole('group', { name: 'Changed files' })).toContainText('tokens.rs');
});
