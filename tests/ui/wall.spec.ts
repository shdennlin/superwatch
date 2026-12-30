import { expect, test, type Page } from '@playwright/test';

const cards = (page: Page) => page.getByRole('article', { name: /^Repository / });
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name, exact: true });
const posted = (page: Page, type: string) =>
  page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('All Wall stays complete after a detail tab closes', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  await expect(cards(page)).toHaveCount(14);
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(tab(page, 'services/m04')).toBeVisible();
  await page.getByRole('button', { name: 'Close services/m04' }).click();
  await tab(page, 'All Wall').click();
  await expect(cards(page)).toHaveCount(14);
});

test('cards follow hierarchy order, show compact status and a mini graph', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  await expect(cards(page)).toHaveCount(14);
  const names = await cards(page).evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label')));
  expect(names.slice(0, 5)).toEqual(['Repository .', 'Repository services/m01', 'Repository services/m02',
    'Repository services/m03', 'Repository services/m03/script/tools']);
  const m04 = page.getByRole('article', { name: 'Repository services/m04' });
  await expect(m04).toContainText('feature');
  await expect(m04.getByRole('img', { name: '7 ahead, 1 behind origin/develop' })).toBeVisible();
  await expect(m04.locator('svg.lanes [data-node]').first()).toBeVisible();
  await expect(page.getByRole('article', { name: 'Repository tools/m12' })).toContainText('not initialized');
  await expect(page.getByRole('article', { name: 'Repository services/m05' })).toContainText('History unavailable');
});

test('wall pointer mode applies where meaningful and labels the root as recent', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  await page.getByRole('radio', { name: 'Pointer' }).check();
  await expect(page.getByRole('article', { name: 'Repository .' })).toContainText('recent (the root has no pointer)');
  await expect(page.getByRole('article', { name: 'Repository services/m04' }).locator('[data-marker~="pointer"]')).toHaveCount(1);
});

test('keyboard focus moves card by card', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  await expect(cards(page)).toHaveCount(14);
  await page.getByRole('button', { name: 'Open . page', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Open services/m01 page', exact: true })).toBeFocused();
  // A data refresh re-renders the wall; the focused card keeps focus.
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await expect(page.getByRole('button', { name: 'Open services/m01 page', exact: true })).toBeFocused();
  // The title opens the repository page.
  await page.keyboard.press('Enter');
  expect((await page.evaluate(() => window.__posted.filter((m) => m.type === 'openRepository'))).at(-1)).toEqual({
    type: 'openRepository', repoId: 'services/m01', checkoutId: 'services/m01#main',
  });
});

test('custom wall pages show selected sources, worktrees and unavailable entries', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&pages=custom');
  await tab(page, 'Backend').click();
  await expect(cards(page)).toHaveCount(3);
  await expect(page.getByRole('article', { name: 'Repository services/m02 · worktree wt' })).toBeVisible();
  await expect(page.getByRole('article', { name: 'Repository services/m01' }).getByRole('img', { name: 'clean', exact: true })).toHaveText('✓');
  await expect(page.getByRole('article', { name: 'Repository tools/m99' })).toContainText('not in the current snapshot');
  await tab(page, 'API').click();
  await expect(page.getByRole('group', { name: 'Summary' }).getByRole('img', { name: /^7 ahead/ })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
  await tab(page, 'Status only').click();
  await expect(page.getByRole('table', { name: 'Summary' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Commit graph' })).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Summary' }).getByRole('columnheader', { name: 'Pointer' })).toHaveCount(0);
});

test('page controls ask the host by page ID only', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&pages=custom');
  await tab(page, 'Backend').click();
  const id = await tab(page, 'Backend').getAttribute('data-page');
  await page.getByRole('button', { name: 'Edit page Backend' }).click();
  await page.getByRole('button', { name: 'Rename page Backend' }).click();
  await page.getByRole('button', { name: 'Delete page Backend' }).click();
  await page.getByRole('button', { name: 'Pin page Backend' }).click();
  await page.getByRole('button', { name: 'Move page Backend right' }).click();
  await page.getByRole('button', { name: 'New page' }).click();
  expect(await posted(page, 'requestEditPage')).toEqual([{ type: 'requestEditPage', pageId: id }]);
  expect(await posted(page, 'renamePage')).toEqual([{ type: 'renamePage', pageId: id }]);
  expect(await posted(page, 'deleteCustomPage')).toEqual([{ type: 'deleteCustomPage', pageId: id }]);
  expect(await posted(page, 'pinPage')).toEqual([{ type: 'pinPage', pageId: id, pinned: true }]);
  expect((await posted(page, 'reorderPage')).length).toBe(1);
  expect(await posted(page, 'requestNewPage')).toEqual([{ type: 'requestNewPage' }]);
});

test('wall cards show a short pointer verdict (diamond, mark, move) with the words in the tooltip', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const card = page.getByRole('article', { name: 'Repository tools/m07' });
  const moved = card.locator('.chip.pointer');
  await expect(moved).toHaveText('◇✓ ↑3 ↓1');
  await expect(moved).toHaveAttribute('aria-label', 'pointer: on base, checkout moved 3 ahead, 1 behind');
  await expect(moved).toHaveAttribute('title', /^Recorded pointer\n.*moved: the checkout is 3 commits ahead/s);
  await expect(page.getByRole('article', { name: 'Repository services/m01' }).locator('.chip.pointer')).toHaveText('◇✓');
  // Not on base is the one that keeps its words.
  await expect(page.getByRole('article', { name: 'Repository services/m06' }).locator('.chip.pointer')).toHaveText('◇✗ not on base');
  // No "moved" or "pointer" words on any card.
  expect(await page.locator('.card .chip.pointer').evaluateAll((n) => n.map((c) => c.textContent).filter((t) => /moved|pointer/.test(t ?? '')))).toEqual([]);
});

test('a wide card is one title row: name, branch, then status, base, pointer and Open on the right', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await page.getByLabel('Columns', { exact: true }).selectOption('2');
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  const head = card.locator('.card-head');
  await expect(head).not.toHaveClass(/stacked/);
  await expect(card.locator('.card-sub')).toBeHidden();
  await expect(head.locator('[data-slot="branch"]')).toHaveText('feature');
  await expect(head.locator('[data-slot="branch"]')).toHaveAttribute('title', /^feature\n/);
  await expect(head.locator('.status-marks')).toHaveText(/\+3.*!15.*\?4/);
  const base = head.locator('.head-stat.base');
  await expect(base).toHaveText(/↑7\s*↓1/);
  await expect(base).toHaveAttribute('aria-label', '7 ahead of and 1 behind origin/develop');
  await expect(head.locator('[data-slot="pointer"]')).toHaveText('◇?');
  // All on one line, Open last.
  const centres = await head.locator('h3, [data-slot], .head-stat, .open').evaluateAll((n) =>
    n.map((e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; }));
  expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(6);
  const lastRight = await head.locator('.head-right > *').evaluateAll((n) => n.at(-1)!.className);
  expect(lastRight).toMatch(/open/);
  // No chips row left in the body.
  await expect(card.locator('.card-body .chips')).toHaveCount(0);
  await expect(page.locator('.card-head.stacked')).toHaveCount(0);
});

test('a narrow card moves the branch and pointer to a second row, and back when there is room again', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await page.getByLabel('Columns', { exact: true }).selectOption('3');
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  await expect(card.locator('.card-head')).toHaveClass(/stacked/);
  const sub = card.locator('.card-sub');
  await expect(sub).toBeVisible();
  // The HEAD age moves down with them.
  // The host link (↗, where the checkout has a hosted remote) moves with them.
  // Status and base follow too where the name would otherwise wrap: the name comes first.
  await expect(sub.locator('[data-slot]')).toHaveText(['feature', '◇?', /^(now|\d+(m|h|d|w|mo|y))$/, '↗']);
  await expect(card.locator('.head-stat')).toHaveCount(2);
  await expect(sub.locator('.head-stat')).toHaveCount(2);
  expect(await card.locator('.card-title').evaluate((n) => n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).fontSize))).toBeLessThan(2);
  expect(await card.locator('.card-head').evaluate((h) => h.scrollWidth <= h.clientWidth + 1)).toBe(true);
  // Wider panel: refit on resize, without a new render.
  await page.setViewportSize({ width: 2400, height: 900 });
  await expect(card.locator('.card-head')).not.toHaveClass(/stacked/);
  await expect(sub).toBeHidden();
  await expect(card.locator('.card-head [data-slot="branch"]')).toHaveText('feature');
  await expect(card.locator('.card-head .head-stat')).toHaveCount(2);
});

test('wall columns and card height are chosen on the page and saved with it', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.wall-page')).toBeVisible();
  const wall = page.locator('.wall');
  const columnCount = () => wall.evaluate((n) => getComputedStyle(n).gridTemplateColumns.split(' ').length);
  await expect(page.getByLabel('Columns', { exact: true })).toHaveValue('0');
  expect(await columnCount()).toBeGreaterThanOrEqual(4);
  await page.getByLabel('Columns', { exact: true }).selectOption('2');
  expect((await page.evaluate(() => window.__posted.filter((m) => m.type === 'setWallLayout'))).at(-1)).toEqual({
    type: 'setWallLayout', pageId: 'all-wall', columns: 2, height: 'medium',
  });
  await expect(page.getByLabel('Columns', { exact: true })).toHaveValue('2');
  await expect.poll(columnCount).toBe(2);
  const graphHeight = () => page.locator('.card .history').first().evaluate((n) => getComputedStyle(n).maxHeight);
  expect(await graphHeight()).toBe('300px');
  await page.getByLabel('Card height').selectOption('small');
  await expect(page.getByLabel('Card height')).toHaveValue('small');
  await expect.poll(graphHeight).toBe('150px');
  await expect(page.getByLabel('Columns', { exact: true })).toHaveValue('2');
  // Back to as many as fit.
  await page.getByLabel('Columns', { exact: true }).selectOption('0');
  await expect.poll(columnCount).toBeGreaterThanOrEqual(4);
});

test('a card scrolls only over its lane column or with Alt; at its end it loads more, otherwise the page scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 500 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await page.getByLabel('Card height').selectOption('small');
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  const graph = card.locator('.card-graph > .history');
  await expect(graph.locator('button.commit, div.commit')).toHaveCount(6);
  const pageTop = () => page.evaluate(() => document.scrollingElement!.scrollTop);
  // Wheel scrolling is animated: wait until the page stops before measuring anything.
  const settled = async () => {
    let last = -1;
    await expect.poll(async () => { const now = await pageTop(); const same = now === last; last = now; return same; },
      { intervals: [150] }).toBe(true);
    return last;
  };
  const at = async (dx: 'lanes' | 'subjects') => {
    const box = (await card.locator('.card-graph').boundingBox())!;
    await page.mouse.move(dx === 'lanes' ? box.x + 20 : box.x + box.width - 20, box.y + 20);
  };
  // Over the subjects (right of the lanes) the wheel scrolls the page, not the card.
  await at('subjects');
  await page.mouse.wheel(0, 120);
  await expect.poll(pageTop).toBeGreaterThan(0);
  expect(await graph.evaluate((n) => n.scrollTop)).toBe(0);
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'requestLoadMore').length)).toBe(0);
  await settled();
  // Over the lane column: the card is at its end with more history, so it asks for more;
  // the page does not move.
  const beforeLoad = await settled();
  await at('lanes');
  await page.mouse.wheel(0, 400);
  await expect(graph.locator('button.commit, div.commit')).toHaveCount(9);
  expect((await page.evaluate(() => window.__posted.filter((m) => m.type === 'requestLoadMore'))).at(-1)).toEqual({
    type: 'requestLoadMore', pageId: 'all-wall', repoId: 'services/m04', checkoutId: 'services/m04#main', mode: 'recent', generation: 3,
  });
  // Now longer than the card: the lane column scrolls the card, and the page stays.
  const top = await settled();
  expect(top).toBe(beforeLoad);
  await at('lanes');
  await page.mouse.wheel(0, 60);
  await expect.poll(() => graph.evaluate((n) => n.scrollTop)).toBeGreaterThan(0);
  expect(await settled()).toBe(top);
  // With Alt held, anywhere on the card scrolls it.
  const before = await graph.evaluate((n) => n.scrollTop);
  await at('subjects');
  await page.keyboard.down('Alt');
  await page.mouse.wheel(0, -60);
  await page.keyboard.up('Alt');
  await expect.poll(() => graph.evaluate((n) => n.scrollTop)).toBeLessThan(before);
  expect(await settled()).toBe(top);
  // At the card's top, more wheel up stays in the card: the page does not scroll.
  await at('lanes');
  await page.mouse.wheel(0, -600);
  await expect.poll(() => graph.evaluate((n) => n.scrollTop)).toBe(0);
  await page.mouse.wheel(0, -600);
  expect(await settled()).toBe(top);
});

test('after a newer snapshot, a card still loads more when it is scrolled to its end', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 500 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await page.getByLabel('Card height').selectOption('small');
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  const graph = card.locator('.card-graph > .history');
  await expect(graph.locator('button.commit, div.commit')).toHaveCount(6);
  // A newer snapshot arrives; this history is unchanged, so the card still holds generation 3.
  await page.evaluate(() => (window as unknown as { __advanceSnapshot(): void }).__advanceSnapshot());
  const box = (await card.locator('.card-graph').boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.wheel(0, 400);
  await expect(graph.locator('button.commit, div.commit')).toHaveCount(9);
  expect((await page.evaluate(() => window.__posted.filter((m) => m.type === 'requestLoadMore'))).at(-1)).toEqual({
    type: 'requestLoadMore', pageId: 'all-wall', repoId: 'services/m04', checkoutId: 'services/m04#main', mode: 'recent', generation: 3,
  });
});

test('the tab bar stays at the top while the page scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 400 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.card')).toHaveCount(14);
  await page.evaluate(() => document.scrollingElement!.scrollTo(0, 600));
  await expect.poll(() => page.evaluate(() => document.scrollingElement!.scrollTop)).toBeGreaterThan(200);
  const bar = (await page.getByRole('tablist', { name: 'Pages' }).boundingBox())!;
  expect(bar.y).toBeGreaterThanOrEqual(-1);
  expect(bar.y).toBeLessThan(5);
  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toBeVisible();
});

test('after a reload, loading cards hold the height they had, so the wall does not jump', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const heights = () => page.locator('.card').evaluateAll((cards) => cards.map((c) => Math.round(c.getBoundingClientRect().height)));
  // Every card drawn and measured (the wall may not be there yet when nothing is loading).
  await expect(page.locator('.card')).toHaveCount(14);
  await expect(page.locator('.card [data-graph-area]')).toHaveCount(13);
  await expect(page.locator('.card .graph-placeholder')).toHaveCount(0);
  const settled = await heights();
  // The rows each card showed are kept in the webview state VS Code returns on reload.
  const state = await page.evaluate(() => (window as unknown as { __viewState(): unknown }).__viewState());
  expect((state as { cardHeights: Record<string, number> }).cardHeights['services/m04#main']).toBeGreaterThan(100);
  await page.goto(`/harness.html?fixture=twelve-repositories&historyDelay=1500&state=${encodeURIComponent(JSON.stringify(state))}`);
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.card')).toHaveCount(14);
  await expect(page.locator('.card .graph-placeholder').first()).toBeVisible();
  const loading = await heights();
  expect(loading).toEqual(settled);
  await expect(page.locator('.card .graph-placeholder')).toHaveCount(0);
  expect(await heights()).toEqual(settled);
});

test('a card gives only the lanes of the rows in view to the graph; deeper merges widen it when scrolled to', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const graph = page.getByRole('article', { name: 'Repository tools/m08' }).locator('.history');
  const textStart = () => graph.evaluate((h) => Math.round(h.querySelector<HTMLElement>('.desc')!.getBoundingClientRect().left - h.getBoundingClientRect().left));
  const svgWidth = () => graph.evaluate((h) => Number(h.querySelector('svg')!.getAttribute('width')));
  await expect(graph.locator('.commit').first()).toBeVisible();
  // The four-way merge 20 rows down needs four lanes; the top rows need one.
  // Four compact lanes: 6 + 3 × 10 px on each side of the graph.
  expect(await svgWidth()).toBeGreaterThan(36);
  await expect.poll(textStart).toBeLessThanOrEqual(26);
  await graph.evaluate((h) => { h.scrollTop = h.scrollHeight; });
  await expect.poll(textStart).toBeGreaterThanOrEqual(await svgWidth() - 1);
  await graph.evaluate((h) => { h.scrollTop = 0; });
  await expect.poll(textStart).toBeLessThanOrEqual(26);
});

test('cards are quieter: thin outlined ref labels, bold only for the checkout row and current branch, faint frames', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.wall-page')).toBeVisible();
  await page.getByLabel('Group by').selectOption('groups');
  const card = page.getByRole('region', { name: 'Group service' }).getByRole('article', { name: 'Repository services/m04' });
  await expect(card.locator('.ref').first()).toBeVisible();
  const style = (selector: string, prop: string) => card.locator(selector).first().evaluate((n, p) => getComputedStyle(n).getPropertyValue(p), prop);
  expect(await style('.ref .ref-icon', 'background-color')).toBe('rgba(0, 0, 0, 0)');
  expect(await style('.ref.remote .ref-name, .ref.tag .ref-name', 'font-weight')).toBe('400');
  expect(await style('.ref.current .ref-name', 'font-weight')).toBe('700');
  expect(await style('.card-title', 'font-weight')).toBe('600');
  expect(await style('.card-head', 'background-color')).toBe('rgba(0, 0, 0, 0)');
  const nonHead = await card.locator('.commit:not(.head) .subject').evaluateAll((n) => n.map((e) => getComputedStyle(e).fontWeight));
  expect(new Set(nonHead)).toEqual(new Set(['400']));
  expect(await card.locator('.commit.head .subject').evaluate((e) => getComputedStyle(e).fontWeight)).toBe('700');
  expect(await page.locator('.wall-group').first().evaluate((g) => getComputedStyle(g).borderTopWidth)).toBe('1px');
});

test('no empty band between a card title and its graph; a card with a notice still shows it', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.card .history').first()).toBeVisible();
  const gaps = await page.locator('.card').evaluateAll((cards) => cards.flatMap((card) => {
    const graph = card.querySelector<HTMLElement>('.card-graph');
    if (!graph) return [];
    const rows = [...card.querySelectorAll<HTMLElement>('.card-head, .card-sub:not([hidden]), .card-body:not(:empty)')];
    const above = Math.max(...rows.map((r) => r.getBoundingClientRect().bottom));
    const gap = graph.getBoundingClientRect().top - above;
    const history = graph.querySelector<HTMLElement>('.history');
    return [{ card: card.getAttribute('aria-label'), gap: Math.round(gap), edge: history ? getComputedStyle(history).borderTopWidth : '0px' }];
  }));
  expect(gaps.length).toBeGreaterThan(5);
  for (const g of gaps) expect(g, g.card ?? '').toMatchObject({ gap: 0, edge: '0px' });
  // An empty body takes no room; a body with a notice is shown.
  expect(await page.locator('.card .card-body:empty').evaluateAll((n) => n.every((b) => b.getBoundingClientRect().height === 0))).toBe(true);
  await expect(page.getByRole('article', { name: 'Repository tools/m12' }).locator('.card-body')).toContainText('checkout missing');
});

// m04's HEAD in the recent fixture is commit 300: committed at 1_763_318_000 (authored 30 s before).
const M04_HEAD = 1_763_318_000;

test('a card shows how long ago its HEAD was committed, and the clock moves it on', async ({ page }) => {
  await page.clock.install({ time: (M04_HEAD + 3 * 3600 + 10 * 60) * 1000 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  const m04 = page.getByRole('article', { name: 'Repository services/m04' });
  const age = m04.locator('.head-age');
  await expect(age).toHaveText('3h');
  expect(await age.getAttribute('title')).toMatch(/^HEAD committed \d{1,2} \w{3} \d{4} \d\d:\d\d\nAuthored \d{1,2} \w{3} \d{4} \d\d:\d\d$/);
  // Each row: its own short age, the full commit and author times in the tooltip.
  const first = m04.locator('div.commit').first().locator('.cell.age');
  await expect(first).toBeVisible();
  await expect(first).toHaveText('3h');
  expect(await first.getAttribute('title')).toMatch(/^Committed \d{1,2} \w{3} \d{4} \d\d:\d\d\nAuthored \d{1,2} \w{3} \d{4} \d\d:\d\d$/);
  // An hour later, without any new data, both read 4h.
  await page.clock.runFor(60 * 60 * 1000);
  await expect(age).toHaveText('4h');
  await expect(first).toHaveText('4h');
});

test('narrow cards drop the row ages but keep the one in the title row', async ({ page }) => {
  await page.clock.install({ time: (M04_HEAD + 3 * 3600) * 1000 });
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  const m04 = page.getByRole('article', { name: 'Repository services/m04' });
  await expect(m04.locator('div.commit .cell.age').first()).toBeVisible();
  await page.getByLabel('Columns').selectOption('6');
  await expect(m04.locator('div.commit .cell.age').first()).toBeHidden();
  await expect(m04.locator('.head-age')).toHaveText('3h');
  // The hidden age takes no room: the description reaches the row's right edge.
  const gap = await m04.locator('div.commit').first().evaluate((row) =>
    row.getBoundingClientRect().right - row.querySelector('.desc')!.getBoundingClientRect().right);
  expect(gap).toBeLessThan(1);
});

test('the HEAD age gives way first: a crowded title row moves it to the second row', async ({ page }) => {
  await page.clock.install({ time: (M04_HEAD + 3 * 3600) * 1000 });
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await tab(page, 'All Wall').click();
  const m04 = page.getByRole('article', { name: 'Repository services/m04' });
  // The age does not make the name wrap: it moved down with the branch and pointer.
  const title = m04.locator('.card-title');
  await expect(m04.locator('.card-sub .head-age')).toHaveText('3h');
  // Polled: the wall re-renders as histories arrive. A detached title measures 0, which must
  // not pass for "one line".
  await expect.poll(() => title.evaluate((n) => {
    const lines = n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).fontSize);
    return lines > 0 ? lines : Infinity;
  })).toBeLessThan(2);
  // Much narrower: Open stays inside the card.
  await page.getByLabel('Columns').selectOption('6');
  await expect(m04.locator('.card-sub .head-age')).toHaveText('3h');
  await expect.poll(() => m04.evaluate((card) =>
    card.querySelector('.card-head .open')!.getBoundingClientRect().right - card.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
});

test('a wall card names its checkout for the right-click compare menu', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  expect(JSON.parse((await card.getAttribute('data-vscode-context')) ?? 'null')).toEqual({
    webviewSection: 'checkout', repoId: 'services/m04', checkoutId: 'services/m04#main',
  });
});

test('a wall card compares with the base in one click', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  const card = page.getByRole('article', { name: 'Repository services/m04' });
  const checkout = { type: 'requestCompare', repoId: 'services/m04', checkoutId: 'services/m04#main' };
  await card.getByRole('button', { name: /^Compare \S+ with origin\// }).click({ force: true });
  expect((await posted(page, 'requestCompare')).at(-1)).toEqual({ ...checkout, pick: false });
  // The other branch picker is in the card's right-click menu, not in the crowded title row.
  await expect(card.locator('.compare-other')).toHaveCount(0);
});
