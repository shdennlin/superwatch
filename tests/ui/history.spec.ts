import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string, query = '') {
  await page.goto(`/harness.html?fixture=twelve-repositories${query}`);
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
}
const graph = (page: Page) => page.getByRole('group', { name: 'Commit graph' });
const rows = (page: Page) => graph(page).locator('button.commit');
const row = (page: Page, subject: RegExp) => graph(page).getByRole('button', { name: subject });
const posted = (page: Page, type: string) =>
  page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('rows have description, date, author and commit columns under a header', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await expect(graph(page).locator('.history-head .cell')).toHaveText(['Graph', 'Description', 'Date · author', 'Author', 'Commit']);
  const side = row(page, /side work/);
  await expect(side.locator('.author')).toHaveText('Grace Hopper');
  await expect(side.locator('.hash')).toHaveText('00000000');
  await expect(side.locator('.hash')).toHaveAttribute('title', '0000000000000000000000000000000000000136');
  await expect(side.locator('.date')).toHaveText(/^\d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}$/);
  // Hostile author names are text.
  await expect(row(page, /feature 1/).locator('.author')).toHaveText('<b>Linus</b> 托瓦茲');
});

test('each lane has its own colour; the merge edge takes the side lane colour', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const svg = graph(page).locator('svg.lanes');
  const merge = '000000000000000000000000000000000000012c';
  const side = '0000000000000000000000000000000000000136';
  const sideEdge = svg.locator(`[data-edge][data-child="${merge}"][data-parent="${side}"]`);
  await expect(sideEdge).toHaveClass(/lane-1/);
  await expect(svg.locator(`[data-node="${side}"]`)).toHaveClass(/lane-1/);
  await expect(svg.locator(`[data-node="${merge}"]`)).toHaveClass(/lane-0/);
  const colours = await svg.locator('[data-edge]').evaluateAll((edges) =>
    [...new Set(edges.map((e) => getComputedStyle(e).stroke))]);
  expect(colours.length).toBeGreaterThanOrEqual(2);
});

test('the checkout row is bold and merge commits are muted', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const merge = row(page, /Merge side/);
  await expect(merge).toHaveClass(/\bhead\b/);
  await expect(merge).toHaveClass(/muted-row/);
  await expect(row(page, /feature 2/)).not.toHaveClass(/muted-row/);
});

test('branch, remote and author filters change only what is shown', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await expect(rows(page)).toHaveCount(6);
  await page.getByRole('button', { name: 'Branches', exact: true }).click();
  await page.getByRole('option', { name: 'origin/develop', exact: true }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText('base');
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(rows(page)).toHaveCount(6);
  // Hiding remotes hides remote-tracking labels and commits only they reach.
  await page.getByLabel('Remote').uncheck();
  await expect(graph(page).locator('.ref.remote')).toHaveCount(0);
  await expect(graph(page).locator('.ref-remote')).toHaveCount(0);
  await expect(rows(page)).toHaveCount(6);
  await page.getByLabel('Remote').check();
  await page.getByRole('button', { name: 'Authors', exact: true }).click();
  await page.getByRole('option', { name: 'Grace Hopper', exact: true }).click();
  // Grace Hopper wrote three of the six rows; the other three are dimmed.
  await expect(graph(page).locator('button.commit.dimmed')).toHaveCount(3);
  await expect(row(page, /feature 2/)).not.toHaveClass(/dimmed/);
  // Filters never reach the host.
  const types = await page.evaluate(() => window.__posted.map((m) => m.type));
  expect(types.filter((t) => !['ready', 'openRepository'].includes(t))).toEqual([]);
});

test('find opens with the keyboard, counts matches and moves to them', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await row(page, /feature 2/).focus();
  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('searchbox', { name: 'Find commits' });
  await expect(find).toBeFocused();
  await find.pressSequentially('feature');
  await expect(find).toHaveValue('feature');
  await expect(graph(page).locator('button.commit.match')).toHaveCount(3);
  await expect(page.getByText('3 matches')).toBeVisible();
  await find.press('Enter');
  await expect(row(page, /Merge side/)).toBeFocused();
  await page.getByRole('searchbox', { name: 'Find commits' }).press('Escape');
  await expect(page.getByRole('searchbox', { name: 'Find commits' })).toHaveCount(0);
});

test('selecting a row opens details under it with changed files; lanes run through the panel', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const before = (await graph(page).locator('svg.lanes').boundingBox())!.height;
  await row(page, /feature 2/).click();
  expect((await posted(page, 'requestCommitDetails')).at(-1)).toEqual({
    type: 'requestCommitDetails', repoId: 'services/m04', checkoutId: 'services/m04#main',
    oid: '000000000000000000000000000000000000012d', generation: 3,
  });
  const panel = page.getByRole('region', { name: 'Selected commit' });
  await expect(panel).toContainText('Grace Hopper <grace@example.invalid>');
  await expect(panel).toContainText('Body explains <b>why</b>; markup stays text.');
  const files = panel.getByRole('group', { name: 'Changed files' });
  await expect(files).toContainText('5 files +152 -79');
  await expect(files).toContainText('tokens.rsA(+112 | -0)');
  await expect(files).toContainText('<img src=x onerror="window.__xss3=1">lexer.rs');
  await expect(files).toContainText('tests / fixtures / tool_bindings / host_scan');
  await expect(files).toContainText('binary');
  await expect(files).toContainText('submodule');
  expect(await page.evaluate(() => (window as unknown as { __xss3?: number }).__xss3)).toBeUndefined();
  // The panel sits between the selected row and the next one; the lanes grow with it.
  const panelBox = (await panel.boundingBox())!;
  const selected = (await row(page, /feature 2/).boundingBox())!;
  const next = (await row(page, /side work/).boundingBox())!;
  expect(panelBox.y).toBeGreaterThanOrEqual(selected.y + selected.height - 1);
  expect(next.y).toBeGreaterThanOrEqual(panelBox.y + panelBox.height - 1);
  expect((await graph(page).locator('svg.lanes').boundingBox())!.height).toBeGreaterThan(before + panelBox.height - 2);
  // A node still centres on its row below the panel.
  const node = (await graph(page).locator('svg.lanes [data-node="0000000000000000000000000000000000000136"]').boundingBox())!;
  expect(Math.abs((node.y + node.height / 2) - (next.y + next.height / 2))).toBeLessThan(3);
  await panel.getByRole('button', { name: 'Close commit details' }).click();
  await expect(panel).toHaveCount(0);
  await expect(row(page, /feature 2/)).toHaveAttribute('aria-pressed', 'false');
});

test('reselecting a loaded commit reuses its details instead of asking again', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await row(page, /feature 2/).click();
  await expect(page.getByRole('region', { name: 'Selected commit' })).toContainText('tokens.rs');
  await row(page, /feature 2/).click();
  await row(page, /feature 2/).click();
  expect(await posted(page, 'requestCommitDetails')).toHaveLength(1);
});

test('toolbar: repository switcher, locate and refresh post bounded actions', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.getByLabel('Repo').selectOption({ label: 'services/m02 · worktree wt' });
  expect((await posted(page, 'openRepository')).at(-1)).toEqual({
    type: 'openRepository', repoId: 'services/m02', checkoutId: 'services/m02#worktree/wt',
  });
  await page.getByRole('tab', { name: 'services/m04', exact: true }).click();
  await page.getByRole('button', { name: 'Scroll to the checkout commit' }).click();
  await expect(row(page, /Merge side/)).toBeFocused();
  await page.getByRole('button', { name: 'Refresh now' }).click();
  expect(await posted(page, 'requestRefresh')).toHaveLength(1);
  // Recent mode on this fixture has no recorded pointer row to scroll to.
  await expect(page.getByRole('button', { name: 'Scroll to the recorded pointer' })).toBeDisabled();
});

test('details: a changed file opens its diff; a loaded parent can be followed', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await row(page, /feature 2/).click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  await panel.getByRole('button', { name: 'Open diff of src/parser/tokens.rs' }).click();
  expect((await posted(page, 'openFileDiff')).at(-1)).toEqual({
    type: 'openFileDiff', repoId: 'services/m04', checkoutId: 'services/m04#main',
    oid: '000000000000000000000000000000000000012d', path: 'src/parser/tokens.rs',
  });
  // Compact header lines, with the parent as a link to its row.
  await expect(panel.locator('.meta-line').first()).toHaveText('Commit: 000000000000000000000000000000000000012d');
  await panel.getByRole('button', { name: 'Go to parent 000000000000000000000000000000000000012e' }).click();
  await expect(row(page, /feature 1/)).toHaveAttribute('aria-pressed', 'true');
  await expect(row(page, /feature 1/)).toBeFocused();
  await expect(page.getByRole('region', { name: 'Selected commit' })).toContainText('Commit: 000000000000000000000000000000000000012e');
  // A parent outside the loaded rows cannot be followed until more history is loaded.
  await row(page, /^[0-9a-f]{7} older/).click();
  await expect(page.getByRole('button', { name: /^Go to parent / })).toBeDisabled();
});

test('a merged pull request number in a subject opens the pull request, without selecting the row', async ({ page }) => {
  await openRepo(page, 'services/m01');
  const merge = row(page, /Merge pull request #82/);
  const link = merge.locator('.pr-link');
  await expect(link).toHaveText('#82');
  await expect(link).toHaveAttribute('title', 'Open pull request #82 in the browser');
  await link.click();
  expect((await posted(page, 'openPullRequest')).at(-1)).toEqual({
    type: 'openPullRequest', repoId: 'services/m01', checkoutId: 'services/m01#main', number: 82,
  });
  expect(await posted(page, 'requestCommitDetails')).toHaveLength(0);
  await expect(merge).toHaveAttribute('aria-pressed', 'false');
  // Keyboard users get a real button in the details panel.
  await merge.click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  await panel.locator('.meta-line').getByRole('button', { name: 'Open pull request #82' }).click();
  expect(await posted(page, 'openPullRequest')).toHaveLength(2);
  // Other subjects are plain text.
  await expect(graph(page).locator('.pr-link')).toHaveCount(1);
});

test('the commit title is set apart in its lane colour; hashes and PR numbers in the body are links', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await row(page, /feature 2/).click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  const title = panel.locator('.message-title');
  await expect(title).toHaveText('feature 2');
  await expect(title).toHaveClass(/lane-\d/);
  const colour = (loc: typeof title) => loc.evaluate((n) => getComputedStyle(n).color);
  expect(await colour(title)).not.toBe(await colour(panel.locator('.message-block .message')));
  // Not the link colour either (Parents are links).
  expect(await colour(title)).not.toBe(await colour(panel.locator('.meta-line .parent').first()));
  expect(await title.evaluate((n) => getComputedStyle(n).fontWeight)).toBe('700');
  // No bar before it.
  expect(await title.evaluate((n) => getComputedStyle(n).borderLeftStyle)).toBe('none');
  // A loaded commit cited in the body jumps to it; an unknown hash stays text.
  await expect(panel.locator('.message-block .message')).toContainText('not deadbeefcafe.');
  await expect(panel.locator('.message-block').getByRole('button', { name: /^Go to commit / })).toHaveCount(1);
  await panel.getByRole('button', { name: 'Open pull request #79' }).click();
  expect((await posted(page, 'openPullRequest')).at(-1)).toMatchObject({ type: 'openPullRequest', number: 79 });
  await panel.getByRole('button', { name: 'Go to commit 000000000000000000000000000000000000012e' }).click();
  await expect(row(page, /feature 1/)).toHaveAttribute('aria-pressed', 'true');
});

test('details toolbar: list or tree, collapse and expand, code review, open all changes', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await row(page, /feature 2/).click();
  const panel = page.getByRole('region', { name: 'Selected commit' });
  const tools = panel.getByRole('toolbar', { name: 'Commit details tools' });
  const files = panel.getByRole('group', { name: 'Changed files' });
  await expect(files.getByRole('button', { name: /^Open diff of / })).toHaveCount(5);
  // Collapse all hides every file inside folders; expand all brings them back.
  await tools.getByRole('button', { name: 'Collapse all folders' }).click();
  await expect(files.getByRole('button', { name: /^Open diff of / })).toHaveCount(0);
  await expect(files.getByRole('button', { name: 'Expand folder src/parser' })).toHaveAttribute('aria-expanded', 'false');
  await files.getByRole('button', { name: 'Expand folder src/parser' }).click();
  await expect(files.getByRole('button', { name: /^Open diff of src\/parser\// })).toHaveCount(2);
  await tools.getByRole('button', { name: 'Expand all folders' }).click();
  await expect(files.getByRole('button', { name: /^Open diff of / })).toHaveCount(5);
  // List view: full paths, sorted; folder controls are off; the choice is kept.
  await tools.getByRole('button', { name: 'File list view' }).click();
  await expect(tools.getByRole('button', { name: 'File list view' })).toHaveAttribute('aria-pressed', 'true');
  await expect(files.locator('.tree.flat .file-name').first()).toHaveText('assets/logo.png');
  await expect(tools.getByRole('button', { name: 'Collapse all folders' })).toBeDisabled();
  expect(await page.evaluate(() => ((window as unknown as { __viewState(): { details: { fileView: string } } }).__viewState()).details.fileView)).toBe('list');
  await tools.getByRole('button', { name: 'File tree view' }).click();
  // Code review: files not yet viewed are bold; opening one marks it viewed.
  await tools.getByRole('button', { name: /^Start code review/ }).click();
  await expect(files.locator('.file-open.unreviewed')).toHaveCount(5);
  await files.getByRole('button', { name: 'Open diff of src/parser/tokens.rs (not reviewed yet)' }).click();
  await expect(files.locator('.file-open.unreviewed')).toHaveCount(4);
  await expect(panel.getByRole('status')).toHaveText('Code review: 4 of 5 files left (bold)');
  await tools.getByRole('button', { name: 'End code review' }).click();
  await expect(files.locator('.file-open.unreviewed')).toHaveCount(0);
  // Open all changes asks the host for this commit's multi-file diff.
  await tools.getByRole('button', { name: 'Open all changes (multi-file diff)' }).click();
  expect((await posted(page, 'openAllChanges')).at(-1)).toEqual({
    type: 'openAllChanges', repoId: 'services/m04', checkoutId: 'services/m04#main', oid: '000000000000000000000000000000000000012d',
  });
});

test('a row\'s Open changes icon opens that commit\'s changes without selecting it', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const target = row(page, /side work/);
  await target.hover();
  const icon = target.locator('.open-changes');
  await expect(icon).toHaveAttribute('title', /^Open changes of 0000000 side work/);
  await icon.click();
  expect((await posted(page, 'openAllChanges')).at(-1)).toEqual({
    type: 'openAllChanges', repoId: 'services/m04', checkoutId: 'services/m04#main', oid: '0000000000000000000000000000000000000136',
  });
  await expect(target).toHaveAttribute('aria-pressed', 'false');
  // Its parent need not be loaded (older's is beyond the scan limit).
  await expect(row(page, /^[0-9a-f]{7} older/).locator('.open-changes')).toHaveCount(1);
});

test('after the panel is hidden and reloaded (a diff opened over it), the selected commit and table scroll come back', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 420 });
  await openRepo(page, 'services/m04');
  await row(page, /feature 2/).click();
  // With the changed files in, the table is long enough to scroll.
  await expect(page.getByRole('region', { name: 'Selected commit' })).toContainText('tokens.rs');
  const table = graph(page);
  await table.evaluate((n) => { n.scrollTop = 40; n.dispatchEvent(new Event('scroll')); });
  expect(await table.evaluate((n) => n.scrollTop)).toBe(40);
  // VS Code drops a hidden webview; it comes back with only the state it saved (the
  // scroll position is saved shortly after scrolling stops).
  const viewState = () => page.evaluate(() => (window as unknown as { __viewState(): { tableScroll?: Record<string, number> } }).__viewState());
  await expect.poll(async () => (await viewState()).tableScroll?.['detail:services/m04#main']).toBe(40);
  const state = await viewState();
  await page.goto(`/harness.html?fixture=twelve-repositories&state=${encodeURIComponent(JSON.stringify(state))}`);
  // The host shows the page again by itself (opening it from the Overview would go to HEAD).
  await expect(page.locator('.overview')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __apply(a: unknown): void }).__apply({ type: 'openDetail', checkoutId: 'services/m04#main' }));
  await expect(row(page, /feature 2/)).toHaveAttribute('aria-pressed', 'true');
  // Its details are asked for again (the host may not have replayed them).
  await expect(page.getByRole('region', { name: 'Selected commit' })).toContainText('tokens.rs');
  await expect.poll(() => graph(page).evaluate((n) => n.scrollTop)).toBe(40);
});
