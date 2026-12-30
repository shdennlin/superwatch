import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string, query = '') {
  await page.goto(`/harness.html?fixture=twelve-repositories${query}`);
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
}
const posted = (page: Page, type: string) =>
  page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('the summary renders before the graph arrives', async ({ page }) => {
  await openRepo(page, 'services/m04', '&historyDelay=400');
  const summary = page.getByRole('group', { name: 'Summary' });
  await expect(summary.getByRole('img', { name: '7 ahead, 1 behind origin/develop' })).toBeVisible();
  await expect(summary.getByRole('img', { name: '3 staged, 15 modified, 4 untracked', exact: true })).toHaveText('+3!15?4');
  // The graph shows unpushed work here; the Overview's Upstream cell keeps the warning.
  await expect(summary).not.toContainText('unpushed');
  await expect(page.getByText('Loading history…')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Commit graph' })).toBeVisible();
});

test('the root offers recent history only, without a missing-pointer error', async ({ page }) => {
  await openRepo(page, '.');
  await expect(page.getByRole('radio', { name: 'Pointer' })).toBeDisabled();
  await expect(page.locator('label', { hasText: 'Pointer' })).toHaveAttribute('title', /recent history only/);
  await expect(page.getByText(/missing|unavailable/i)).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes [data-node]')).toHaveCount(3);
});

test('mode and count controls send bounded actions for this page', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.getByRole('radio', { name: 'Pointer' }).check();
  expect((await posted(page, 'setGraphMode')).at(-1)).toEqual({
    type: 'setGraphMode', pageId: 'detail:services/m04#main', repoId: 'services/m04', checkoutId: 'services/m04#main', mode: 'pointer',
  });
  const rows = page.getByLabel('Rows above and below the pointer');
  await expect(rows).toHaveValue('5');
  await rows.fill('2');
  await rows.press('Enter');
  expect((await posted(page, 'setCount')).at(-1)).toEqual({
    type: 'setCount', pageId: 'detail:services/m04#main', repoId: 'services/m04', checkoutId: 'services/m04#main', count: 2,
  });
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes [data-node]')).toHaveCount(5);
  await page.getByRole('radio', { name: 'Recent' }).check();
  // Recent mode reads 300 rows and loads more on scroll: no row count to set.
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes [data-node]')).toHaveCount(6);
  await expect(page.getByLabel('Rows', { exact: true })).toHaveCount(0);
});

test('load more uses the continuation of the current generation and shows the new rows', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const graphRows = page.getByRole('group', { name: 'Commit graph' }).locator('button.commit');
  await expect(graphRows).toHaveCount(6);
  await page.getByRole('button', { name: 'Load more history' }).click();
  // The longer history is shown in full, beyond the page's row count.
  await expect(graphRows).toHaveCount(9);
  await expect(graphRows.last()).toContainText('loaded 3');
  await expect(page.getByRole('button', { name: 'Load more history' })).toHaveCount(0);
  expect((await posted(page, 'requestLoadMore')).at(-1)).toEqual({
    type: 'requestLoadMore', pageId: 'detail:services/m04#main', repoId: 'services/m04', checkoutId: 'services/m04#main',
    mode: 'recent', generation: 3,
  });
});

test('selecting a commit shows its metadata and survives a data refresh', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const commit = page.getByRole('button', { name: /feature 2/ });
  await commit.click();
  await expect(commit).toHaveAttribute('aria-pressed', 'true');
  const details = page.getByRole('region', { name: 'Selected commit' });
  await expect(details).toContainText('000000000000000000000000000000000000012d');
  await expect(details).toContainText('Parents');
  await page.evaluate(() => (window as unknown as { __refresh(): void }).__refresh());
  await expect(page.getByRole('button', { name: /feature 2/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: /feature 2/ })).toBeFocused();
  // The details offer read-only actions only (diffs, and pull request pages in the browser):
  // nothing that writes to a repository.
  await expect(details.getByRole('button', { name: /checkout|revert|cherry|merge|push|reset|rebase/i })).toHaveCount(0);
});

test('errors and an old pointer are distinct from empty history', async ({ page }) => {
  await openRepo(page, 'services/m05');
  await expect(page.getByRole('alert')).toContainText('History unavailable: disk went away');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Open services/m06', exact: true }).click();
  await page.getByRole('radio', { name: 'Pointer' }).check();
  await expect(page.getByRole('note')).toContainText('outside the scanned history');
  await expect(page.getByText('No commits')).toHaveCount(0);
});

test('the repository page is full height: one tab row, one toolbar row, one summary line, the table fills the rest', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 700 });
  await openRepo(page, 'services/m04');
  const graph = page.getByRole('group', { name: 'Commit graph' });
  await expect(graph.locator('button.commit')).toHaveCount(6);
  // No product name in the tab row (VS Code's tab has it); the root is in the time's tooltip.
  const tabRow = page.locator('.tabs');
  await expect(tabRow.getByRole('heading', { name: 'Superwatch' })).toHaveCount(0);
  await expect(tabRow.locator('.updated')).toHaveAttribute('title', /· \/work\/superproject at HEAD/);
  // The first tab starts the row.
  const firstTab = (await page.getByRole('tab').first().boundingBox())!;
  expect(firstTab.x).toBeLessThan(30);
  await expect(page.getByText('/work/superproject', { exact: true })).toHaveCount(0);
  // Toolbar and summary each fit on one line at this width.
  const one = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    const item = (await page.locator(`${selector} > *`).first().boundingBox())!;
    expect(box.height).toBeLessThan(item.height * 2);
  };
  await one('.toolbar');
  await one('.summary-line');
  await expect(page.getByRole('group', { name: 'Summary' })).toContainText('Upstream:');
  // The table reaches the bottom of the viewport and the page itself does not scroll.
  expect(await page.evaluate(() => document.scrollingElement!.scrollHeight <= window.innerHeight + 1)).toBe(true);
  const table = (await graph.boundingBox())!;
  expect(table.y + table.height).toBeGreaterThan(700 - 60);
  // Every page shares the same top row: tabs, then the last-read time before the page buttons.
  await expect(tabRow.locator('.updated')).toHaveAttribute('aria-label', /^Updated /);
  const top = (await tabRow.boundingBox())!.y;
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Repositories' })).toBeVisible();
  await expect(page.locator('.tabs .updated')).toBeVisible();
  await expect.poll(async () => (await page.locator('.tabs').boundingBox())?.y).toBe(top);
  await expect(page.getByText('/work/superproject', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Repositories' })).toContainText('⚠ unpushed');
});

test('the table scrolls with its header and loads more once when scrolled to its end', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 260 });
  await openRepo(page, 'services/m04');
  const graph = page.getByRole('group', { name: 'Commit graph' });
  await expect(graph.locator('button.commit')).toHaveCount(6);
  // The table scrolls inside itself (at its minimum height on this short panel).
  expect(await graph.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  // The header's offset inside the table box: it scrolls away with the rows (not pinned).
  const headOffset = async () => (await graph.locator('.history-head').boundingBox())!.y - (await graph.boundingBox())!.y;
  const before = await headOffset();
  await graph.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
    node.dispatchEvent(new Event('scroll'));
    node.dispatchEvent(new Event('scroll'));
  });
  await expect(graph.locator('button.commit')).toHaveCount(9);
  expect(await graph.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  expect(await headOffset()).toBeLessThan(before - 20);
  expect(await posted(page, 'requestLoadMore')).toHaveLength(1);
  // The scroll position survives the re-render with the longer history.
  expect(await graph.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
});

test('the summary line shows how far the checkout moved from the recorded pointer', async ({ page }) => {
  await openRepo(page, 'tools/m07');
  await expect(page.getByRole('group', { name: 'Summary' }).locator('[data-column="pointer"]')).toHaveText('Pointer: ✓ ↑3 ↓1');
});

test('the branch summary names its checkout for the right-click compare menu', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const summary = page.locator('.repository.full .summary-line');
  await expect(summary).toBeVisible();
  expect(JSON.parse((await summary.getAttribute('data-vscode-context')) ?? 'null')).toEqual({
    webviewSection: 'checkout', repoId: 'services/m04', checkoutId: 'services/m04#main',
  });
});

test('the branch summary compares with the base in one click, or with a branch to pick', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const sent = async () => (await posted(page, 'requestCompare')).at(-1);
  const checkout = { type: 'requestCompare', repoId: 'services/m04', checkoutId: 'services/m04#main' };
  await page.getByRole('button', { name: /^Compare \S+ with origin\// }).click();
  expect(await sent()).toEqual({ ...checkout, pick: false });
  await page.getByRole('button', { name: /^Compare \S+ with another branch$/ }).click();
  expect(await sent()).toEqual({ ...checkout, pick: true });
});

test('a graph row and its branch labels share one right-click menu; a branch is named for Compare Branch With…', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const label = page.locator('span.ref.branch').filter({ hasText: 'feature' }).first();
  await expect(label).toBeVisible();
  const labelContext = JSON.parse((await label.getAttribute('data-vscode-context')) ?? 'null');
  expect(labelContext).toMatchObject({ webviewSection: 'commit', repoId: 'services/m04', checkoutId: 'services/m04#main',
    swBranch: true, branch: 'feature', preventDefaultContextMenuItems: true });
  expect(labelContext.oid).toMatch(/^[0-9a-f]{40}$/);
  // The row of that commit has one local branch, so its menu names it too; a row without a branch does not.
  const row = page.locator('button.commit').filter({ has: page.locator('span.ref.branch') }).first();
  expect(JSON.parse((await row.getAttribute('data-vscode-context')) ?? 'null')).toMatchObject({ webviewSection: 'commit', swBranch: true });
  const plain = page.locator('button.commit').filter({ hasNot: page.locator('span.ref.branch') }).first();
  const plainContext = JSON.parse((await plain.getAttribute('data-vscode-context')) ?? 'null');
  expect(plainContext).toMatchObject({ webviewSection: 'commit' });
  expect(plainContext.swBranch).toBeUndefined();
});

test('Cmd/Ctrl+click marks a commit for compare, then compares the next one clicked with it', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const first = page.getByRole('button', { name: /feature 2/ });
  const second = page.getByRole('button', { name: /feature 1/ });
  await first.click({ modifiers: ['ControlOrMeta'] });
  // Nothing is selected for details by that click; the host answers with the marked commit.
  expect((await posted(page, 'compareClick')).at(-1)).toMatchObject({ type: 'compareClick', repoId: 'services/m04', checkoutId: 'services/m04#main' });
  await expect(page.getByRole('button', { name: /feature 2.*selected for compare/ })).toHaveClass(/compare-base/);
  await expect(first).toHaveAttribute('aria-pressed', 'false');
  await expect(first.locator('.compare-mark')).toHaveCount(1);
  // The second Cmd/Ctrl+click compares the two directly.
  await second.click({ modifiers: ['ControlOrMeta'] });
  const comparison = (await posted(page, 'harness:comparison')).at(-1) as { base: string; oid: string };
  expect(comparison.base).toBe('000000000000000000000000000000000000012d');
  expect(comparison.oid).toMatch(/^[0-9a-f]{40}$/);
  expect(comparison.oid).not.toBe(comparison.base);
  // Clicking the marked commit again clears the mark; a plain click still opens details.
  await first.click({ modifiers: ['ControlOrMeta'] });
  await expect(first.locator('.compare-mark')).toHaveCount(0);
  await expect(page.locator('.commit.compare-base')).toHaveCount(0);
  await first.click();
  await expect(first).toHaveAttribute('aria-pressed', 'true');
});
