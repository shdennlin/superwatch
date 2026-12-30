import { expect, test, type Page } from '@playwright/test';

async function openRepo(page: Page, path: string, query = '') {
  await page.goto(`/harness.html?fixture=twelve-repositories${query}`);
  await page.getByRole('button', { name: `Open ${path}`, exact: true }).click();
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
}
const graph = (page: Page) => page.getByRole('group', { name: 'Commit graph' });
const row = (page: Page, subject: RegExp) => graph(page).getByRole('button', { name: subject });
const working = (page: Page) => graph(page).getByRole('button', { name: /^Uncommitted Changes/ });
const posted = (page: Page, type: string) =>
  page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);
const MERGE = '000000000000000000000000000000000000012c';
const FEATURE2 = '000000000000000000000000000000000000012d';

test('a checkout with changes has an Uncommitted Changes row above the first commit; a clean one has none', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const line = working(page);
  await expect(line).toHaveAccessibleName('Uncommitted Changes: 3 staged, 15 modified, 4 untracked');
  await expect(line.locator('.working-counts')).toHaveText(' +3 !15 ?4');
  // It sits between the column header and the first commit.
  const top = await line.boundingBox();
  const first = await graph(page).locator('button.commit').first().boundingBox();
  expect(top!.y + top!.height).toBeLessThanOrEqual(first!.y + 1);
  await page.getByRole('tab', { name: /Overview/ }).click();
  await page.getByRole('button', { name: 'Open services/m03', exact: true }).click();
  await expect(graph(page).locator('svg.lanes')).toBeVisible();
  await expect(working(page)).toHaveCount(0);
});

test('selecting the row lists the files as text; a file opens its diff, the toolbar opens all, close collapses', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await working(page).click();
  await expect(working(page)).toHaveAttribute('aria-pressed', 'true');
  expect((await posted(page, 'requestWorkingChanges')).length).toBe(1);
  const panel = page.getByRole('region', { name: 'Uncommitted changes' });
  await expect(panel.locator('.files-summary')).toHaveText(/6 files · 2 staged · against HEAD 00000000/);
  // A moved submodule says so and opens its own page, not a diff.
  const sub = panel.getByRole('button', { name: 'Open submodule vendor/child in Superwatch (unstaged)' });
  await expect(sub).toContainText('submodule');
  await sub.click();
  await expect.poll(() => posted(page, 'openWorkingDiff')).toEqual([
    { type: 'openWorkingDiff', repoId: 'services/m04', checkoutId: 'services/m04#main', path: 'vendor/child' },
  ]);
  await page.evaluate(() => { window.__posted.length = 0; });
  // Hostile paths are text, and nothing ran.
  await expect(panel.getByText('<img src=x onerror="window.__xss4=1">lexer.rs')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __xss4?: number }).__xss4)).toBeUndefined();
  await expect(panel.getByRole('button', { name: /Open diff of docs\/old.md against HEAD \(staged\)/ })).toBeVisible();
  await expect(panel.getByRole('button', { name: /Open diff of src\/parser\/tokens.rs against HEAD \(unstaged\)/ })).toBeVisible();
  // An untracked folder is one entry, revealed rather than diffed.
  await expect(panel.getByRole('button', { name: 'Reveal untracked folder notes/' })).toBeVisible();

  await panel.getByRole('button', { name: /Open diff of src\/parser\/tokens.rs/ }).click();
  await expect.poll(() => posted(page, 'openWorkingDiff')).toEqual([
    { type: 'openWorkingDiff', repoId: 'services/m04', checkoutId: 'services/m04#main', path: 'src/parser/tokens.rs' },
  ]);
  await panel.getByRole('button', { name: 'Open all uncommitted changes (multi-file diff)' }).click();
  await expect.poll(() => posted(page, 'openWorkingChanges')).toEqual([
    { type: 'openWorkingChanges', repoId: 'services/m04', checkoutId: 'services/m04#main' },
  ]);
  await panel.getByRole('button', { name: 'File list view' }).click();
  await expect(panel.getByText('src/parser/tokens.rs', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Close uncommitted changes' }).click();
  await expect(panel).toHaveCount(0);
  await expect(working(page)).toHaveAttribute('aria-pressed', 'false');
});

test('a failed read says why', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await page.evaluate(() => window.__send({ version: 1, type: 'workingChanges', entry: {
    repoId: 'services/m04', checkoutId: 'services/m04#main', generation: 3, state: 'error', changes: null,
    error: { code: 'io', message: 'index is locked' } } }));
  await working(page).click();
  // The click asks again; the harness answers, then the error is shown when it comes back.
  await page.evaluate(() => setTimeout(() => window.__send({ version: 1, type: 'workingChanges', entry: {
    repoId: 'services/m04', checkoutId: 'services/m04#main', generation: 3, state: 'error', changes: null,
    error: { code: 'io', message: 'index is locked' } } }), 200));
  await expect(page.getByRole('region', { name: 'Uncommitted changes' }).getByRole('alert')).toHaveText(/index is locked/);
});

test('rows carry what the right-click menu needs: the section, checkout and commit, nothing else', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const context = JSON.parse(await row(page, /feature 2/).getAttribute('data-vscode-context') ?? 'null');
  expect(context).toEqual({ webviewSection: 'commit', repoId: 'services/m04', checkoutId: 'services/m04#main', oid: FEATURE2,
    preventDefaultContextMenuItems: true });
  expect(JSON.parse(await working(page).getAttribute('data-vscode-context') ?? 'null')).toEqual({
    webviewSection: 'working', repoId: 'services/m04', checkoutId: 'services/m04#main', preventDefaultContextMenuItems: true });
});

test('a pinned commit gets a pin and a chip that goes to it; pinning again unpins; pins survive a reload', async ({ page }) => {
  await openRepo(page, 'services/m04');
  const pin = (oid: string) => page.evaluate((o) => window.__send({ version: 1, type: 'pinCommit', repoId: 'services/m04',
    checkoutId: 'services/m04#main', oid: o }), oid);
  await pin(FEATURE2);
  await expect(row(page, /feature 2/)).toHaveAccessibleName(/\(pinned\)/);
  await expect(row(page, /feature 2/).locator('.marker.pin')).toBeVisible();
  const strip = page.getByRole('group', { name: 'Pinned commits' });
  await expect(strip.getByRole('button')).toHaveText(['0000000 feature 2']);
  await strip.getByRole('button').click();
  await expect(row(page, /feature 2/)).toHaveAttribute('aria-pressed', 'true');

  await pin(MERGE);
  await expect(strip.getByRole('button')).toHaveCount(2);
  const state = await page.evaluate(() => (window as unknown as { __viewState(): unknown }).__viewState());
  await page.goto(`/harness.html?fixture=twelve-repositories&state=${encodeURIComponent(JSON.stringify(state))}`);
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Pinned commits' }).getByRole('button')).toHaveCount(2);
  await pin(MERGE);
  await expect(page.getByRole('group', { name: 'Pinned commits' }).getByRole('button')).toHaveCount(1);
  await pin(FEATURE2);
  await expect(page.getByRole('group', { name: 'Pinned commits' })).toHaveCount(0);
});

test('an open Uncommitted Changes row survives the page being dropped and reloaded, and is read again', async ({ page }) => {
  await openRepo(page, 'services/m04');
  await working(page).click();
  await expect(page.getByRole('region', { name: 'Uncommitted changes' })).toContainText('tokens.rs');
  const state = await page.evaluate(() => (window as unknown as { __viewState(): unknown }).__viewState());
  await page.goto(`/harness.html?fixture=twelve-repositories&state=${encodeURIComponent(JSON.stringify(state))}`);
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(working(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: 'Uncommitted changes' })).toContainText('tokens.rs');
  expect((await posted(page, 'requestWorkingChanges')).length).toBe(1);
});
