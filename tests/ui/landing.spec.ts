import { expect, test, type Page } from '@playwright/test';

/** Opening a checkout from the Overview lands on its HEAD; every other way of showing
 * the page keeps the scroll it had. `headRow=N` puts the linked worktree's HEAD at row N. */

const table = (page: Page) => page.locator('.repository.full .history');
const row = (page: Page, n: number) => table(page).locator('.commit').filter({ has: page.getByText(`deep ${n}`, { exact: true }) });
const missing = (page: Page) => page.getByRole('note').filter({ hasText: 'checkout commit' });
const top = (page: Page) => table(page).evaluate((n) => Math.round(n.scrollTop));
const overview = async (page: Page) => {
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect(page.locator('.overview')).toBeVisible();
};
const clickWorktree = (page: Page) => page.getByRole('button', { name: 'Open services/m02 worktree wt', exact: true }).click();
const load = async (page: Page, query: string) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.goto(`/harness.html?fixture=twelve-repositories&${query}`);
};
/** The row is about the middle of the table. */
const expectCentred = async (page: Page, n: number) => {
  await expect(row(page, n)).toBeInViewport();
  const [r, t] = await Promise.all([row(page, n).boundingBox(), table(page).boundingBox()]);
  expect(Math.abs(r!.y + r!.height / 2 - (t!.y + t!.height / 2))).toBeLessThan(60);
};
const scrollTop = async (page: Page, value: number) => {
  // In one step inside the page, so a redraw cannot swap the table in between.
  await page.evaluate((v) => { document.querySelector('.repository.full .history')!.scrollTop = v; }, value);
  // The page saves a moment after the scroll event; wait for the save, not for a time.
  await expect.poll(() => page.evaluate(() => Object.values(
    (window as unknown as { __viewState(): { tableScroll?: Record<string, number> } }).__viewState()?.tableScroll ?? {}))).toContain(value);
};

for (const [name, extra] of [['at once', ''], ['late', '&historyDelay=300'], ['from the host queue', '&hostQueue=1&historyDelay=100']] as const) {
  test(`opening a worktree centres and focuses its HEAD when its history arrives ${name}`, async ({ page }) => {
    await load(page, `headRow=150${extra}`);
    await clickWorktree(page);
    await expect(row(page, 150)).toBeFocused();
    await expectCentred(page, 150);
    await expect(missing(page)).toHaveCount(0);
  });
}

test('opening the repository row lands on the main checkout, not the worktree', async ({ page }) => {
  await load(page, 'headRow=150');
  await page.getByRole('button', { name: 'Open services/m02', exact: true }).click();
  await expect(row(page, 0)).toBeFocused();
  expect(await top(page)).toBe(0);
});

test('opening it again from the Overview returns to HEAD; the tab bar and a refresh keep the scroll', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toBeFocused();
  await scrollTop(page, 200);
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await page.waitForTimeout(100);
  expect(await top(page)).toBe(200);
  const name = (await page.getByRole('tab', { selected: true }).getAttribute('data-page'))!;
  await overview(page);
  await page.locator(`[role="tab"][data-page="${name}"]`).click();
  await expect(row(page, 0)).toBeAttached();
  await expect.poll(() => top(page)).toBe(200);
  await overview(page);
  await clickWorktree(page);
  await expect(row(page, 150)).toBeFocused();
  await expectCentred(page, 150);
});

test('after a reload the saved scroll comes back, not HEAD', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toBeFocused();
  await scrollTop(page, 200);
  const [state, id] = await page.evaluate(() => [JSON.stringify((window as unknown as { __viewState(): unknown }).__viewState()),
    document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!.dataset.page!]);
  await load(page, `headRow=150&state=${encodeURIComponent(state)}`);
  await expect(page.locator('.overview')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __apply(a: unknown): void }).__apply({ type: 'openDetail', checkoutId: 'services/m02#worktree/wt' }));
  await expect(page.locator(`[role="tab"][data-page="${id}"]`)).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => top(page)).toBe(200);
});

test('leaving before the history arrives drops the landing', async ({ page }) => {
  await load(page, 'headRow=150&historyDelay=400');
  await clickWorktree(page);
  await expect(page.getByText('Loading history…')).toBeVisible();
  const id = (await page.getByRole('tab', { selected: true }).getAttribute('data-page'))!;
  await overview(page);
  await page.locator(`[role="tab"][data-page="${id}"]`).click();
  await expect(row(page, 0)).toBeAttached();
  await page.waitForTimeout(500);
  expect(await top(page)).toBe(0);
});

test('a HEAD that is not loaded yet says so; once loaded, the note goes and H finds it', async ({ page }) => {
  await load(page, 'headRow=400');
  await clickWorktree(page);
  await expect(missing(page)).toContainText('not loaded yet');
  expect(await top(page)).toBe(0);
  await page.getByRole('button', { name: 'Load more history' }).click();
  // Row 400 is loaded but far below the view, so it is not built; the note going says it is there.
  await expect(missing(page)).toHaveCount(0);
  expect(await top(page)).toBe(0);
  await page.keyboard.press('h');
  await expect(row(page, 400)).toBeFocused();
});

test('a HEAD outside the scanned history says so', async ({ page }) => {
  await load(page, 'headRow=-1');
  await clickWorktree(page);
  await expect(missing(page)).toContainText('outside the scanned history');
});

test('a HEAD hidden by a branch filter says so', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toBeFocused();
  await page.getByRole('button', { name: /^Branches/ }).click();
  await page.getByRole('radio', { name: 'Exclude' }).click();
  await page.getByRole('option', { name: 'wt', exact: true }).click();
  await expect(row(page, 150)).toHaveCount(0);
  await expect(missing(page)).toHaveCount(0); // only an opening from the Overview asks
  await overview(page);
  await clickWorktree(page);
  await expect(missing(page)).toContainText('hidden by a filter');
});

test('a HEAD outside the rows around the pointer says so', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toBeFocused();
  await page.getByRole('radio', { name: 'Pointer' }).click();
  await expect(row(page, 150)).toHaveCount(0);
  await overview(page);
  await clickWorktree(page);
  await expect(missing(page)).toContainText('around the recorded pointer');
});

test('leaving right after the landing keeps where it landed', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toBeFocused();
  const landed = await top(page);
  expect(landed).toBeGreaterThan(200);
  const id = (await page.getByRole('tab', { selected: true }).getAttribute('data-page'))!;
  // Within the scroll-saving delay: the table that is gone must not save its position as 0.
  await page.evaluate(() => (window as unknown as { __apply(a: unknown): void }).__apply({ type: 'select', pageId: 'overview' }));
  await page.waitForTimeout(400);
  await page.locator(`[role="tab"][data-page="${id}"]`).click();
  await expect(row(page, 150)).toBeInViewport();
  await expect.poll(() => top(page)).toBe(landed);
});

const glow = (page: Page, n: number) => row(page, n).evaluate((node) => {
  const a = node.getAnimations().find((x) => (x as CSSAnimation).animationName === 'landed-row');
  return a ? { time: Number(a.currentTime), state: a.playState, background: getComputedStyle(node).backgroundColor } : null;
});
const CLEAR = 'rgba(0, 0, 0, 0)';

test('the row landed on glows with its branch label, keeps on through a redraw, then fades', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toHaveClass(/\blanded\b/);
  await expect(table(page).locator('.landed')).toHaveCount(1);
  const label = row(page, 150).locator('.ref.branch');
  expect(await label.evaluate((n) => n.getAnimations().map((a) => (a as CSSAnimation).animationName))).toContain('landed-ref');
  expect((await glow(page, 150))!.background).not.toBe(CLEAR);
  await page.waitForTimeout(500);
  // A refresh redraws the rows: the glow neither stops nor starts over.
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await expect.poll(async () => (await glow(page, 150))?.time ?? 0).toBeGreaterThan(500);
  await expect.poll(() => glow(page, 150)).toBeNull();
  await page.mouse.move(0, 0);
  expect(await row(page, 150).evaluate((n) => getComputedStyle(n).backgroundColor)).toBe(CLEAR);
  // Over: a later redraw does not bring it back.
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await page.waitForTimeout(100);
  await expect(table(page).locator('.landed')).toHaveCount(0);
});

test('only landing glows: coming back by the tab bar does not', async ({ page }) => {
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toHaveClass(/\blanded\b/);
  const id = (await page.getByRole('tab', { selected: true }).getAttribute('data-page'))!;
  await overview(page);
  await page.locator(`[role="tab"][data-page="${id}"]`).click();
  await expect(row(page, 150)).toBeAttached();
  await expect(table(page).locator('.landed')).toHaveCount(0);
});

test('with reduced motion the glow is steady instead of fading', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await load(page, 'headRow=150');
  await clickWorktree(page);
  await expect(row(page, 150)).toHaveClass(/\blanded\b/);
  expect(await row(page, 150).evaluate((n) => getComputedStyle(n).animationTimingFunction)).toMatch(/step-end|steps\(1/);
});
