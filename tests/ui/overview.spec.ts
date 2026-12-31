import { expect, test, type Page } from '@playwright/test';

async function open(page: Page, fixture = 'twelve-repositories') {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/harness.html?fixture=${fixture}`);
  return errors;
}

const overview = (page: Page) => page.getByRole('table', { name: 'Repositories' });
const row = (page: Page, path: string) =>
  overview(page).locator('tr[data-kind="repository"]', { has: page.locator(`th[data-path="${path}"]`) });

test('root, twelve modules, the nested module and worktree rows render in hierarchy order', async ({ page }) => {
  const errors = await open(page);
  const repoRows = overview(page).locator('tbody tr[data-kind="repository"]');
  await expect(repoRows).toHaveCount(14);
  const paths = await repoRows.locator('th[scope="row"]').evaluateAll((cells) => cells.map((c) => c.getAttribute('data-path')));
  expect(paths.slice(0, 5)).toEqual(['.', 'services/m01', 'services/m02', 'services/m03', 'services/m03/script/tools']);
  await expect(overview(page).locator('tbody tr[data-kind="worktree"]')).toHaveCount(1);
  await expect(overview(page).locator('tr[data-kind="worktree"]')).toContainText('wt');
  expect(errors).toEqual([]);
});

test('branch, status, upstream, base and pointer are separately labelled columns', async ({ page }) => {
  await open(page);
  for (const name of ['Repository', 'Branch', 'Status', 'Upstream', 'Base(?! PR)', 'Pointer', 'Base PR']) {
    await expect(overview(page).getByRole('columnheader', { name: new RegExp(`^${name}`) })).toBeVisible();
  }
  const m04 = row(page, 'services/m04');
  await expect(m04.locator('td[data-column="branch"]')).toContainText('feature');
  // Branch names are shown as they are; there is no expected-branch warning.
  await expect(page.getByText(/unexpected branch/)).toHaveCount(0);
  // Prompt-style marks on screen, words for tooltips and assistive technology.
  const status = m04.locator('td[data-column="status"]');
  await expect(status).toHaveText('+3!15?4');
  await expect(status.getByRole('img', { name: '3 staged, 15 modified, 4 untracked' }))
    .toHaveAttribute('title', '3 staged, 15 modified, 4 untracked');
  await expect(status.locator('.mark.staged')).toHaveText('+3');
  await expect(status.locator('.mark.modified')).toHaveText('!15');
  await expect(status.locator('.mark.untracked')).toHaveText('?4');
  const clean = row(page, 'services/m01').locator('td[data-column="status"]');
  await expect(clean).toHaveText('✓');
  await expect(clean.getByRole('img', { name: 'clean' })).toBeVisible();
  // Different colours for staged and modified.
  const colour = (cls: string) => status.locator(`.mark.${cls}`).evaluate((n) => getComputedStyle(n).color);
  expect(await colour('staged')).not.toBe(await colour('modified'));
  await expect(overview(page).getByRole('columnheader', { name: 'Status' })).toHaveAttribute('title', /\+N staged · !N modified · \?N untracked · =N conflicts/);
  // Arrows on screen, words for assistive technology.
  await expect(m04.locator('td[data-column="base"]')).toHaveText('↑7↓1');
  await expect(m04.locator('td[data-column="base"]').getByRole('img', { name: '7 ahead, 1 behind origin/develop' })).toBeVisible();
  await expect(m04.locator('td[data-column="base"]')).toHaveAttribute('title', /refs\/remotes\/origin\/develop/);
  // The pointer verdict is a few characters; the recorded commit is in the tooltip.
  const pointer = m04.locator('td[data-column="pointer"]');
  await expect(pointer).toHaveText('? shallow');
  await expect(pointer.getByRole('img', { name: 'cannot tell (shallow), checkout moved' })).toBeVisible();
  await expect(pointer).toHaveAttribute('title', /^Recorded 0{38}96 · 2026-11-15T08:00:00Z\nrecorded before feature\nVerdict: cannot tell \(shallow\) — history is shallow\nmoved: /);
  await expect(row(page, 'services/m01').locator('td[data-column="pointer"]')).toHaveText('✓');
  // How far the checkout moved from the recorded commit.
  const moved = row(page, 'tools/m07').locator('td[data-column="pointer"]');
  await expect(moved).toHaveText('✓ ↑3 ↓1');
  await expect(moved.getByRole('img', { name: 'on base, checkout moved 3 ahead, 1 behind' })).toBeVisible();
  await expect(moved).toHaveAttribute('title', /\nmoved: the checkout is 3 commits ahead of and 1 commit behind the recorded commit$/);
  // Counts that could not be made say why.
  await expect(pointer).toHaveAttribute('title', /moved: the checkout is at a different commit than the recorded one \(history is shallow\)$/);
  await expect(overview(page).getByRole('columnheader', { name: 'Pointer' })).toHaveAttribute('title', /↑N ↓M: the checkout is N commits ahead/);
  // Detached HEAD is an orange "other" pill, not a warning.
  const detached = row(page, 'services/m06').locator('td[data-column="branch"]');
  await expect(detached).toHaveText('detached HEAD');
  await expect(detached.locator('.pill')).toHaveAttribute('data-kind', 'other');
  await expect(detached.locator('.warning')).toHaveCount(0);
  await expect(row(page, 'services/m06').locator('td[data-column="pointer"]')).toHaveText('✗ not on base');
  await expect(row(page, '.').locator('td[data-column="pointer"]')).toHaveText('—');
  await expect(row(page, '.').locator('td[data-column="pointer"]')).toHaveAttribute('title', /root has no recorded pointer/);
});

test('unavailable is distinct from zero', async ({ page }) => {
  await open(page);
  const m05 = row(page, 'services/m05');
  await expect(m05.locator('td[data-column="upstream"]')).toContainText('unavailable');
  await expect(m05.locator('td[data-column="upstream"]')).not.toContainText('0');
  await expect(m05.locator('td[data-column="base"]').getByRole('img', { name: '0 ahead, 0 behind origin/develop' })).toBeVisible();
});

test('without an upstream, the Upstream cell warns of unpushed work and previews the newest five', async ({ page }) => {
  await open(page);
  await expect(overview(page).getByRole('columnheader', { name: 'Unpushed' })).toHaveCount(0);
  const cell = row(page, 'services/m04').locator('td[data-column="upstream"]');
  await expect(cell.locator('summary')).toHaveText('⚠ unpushed');
  await expect(cell).toHaveAttribute('title', /no upstream configured.*7 commits ahead of base/);
  // Collapsed by default so the row stays one line; the summary expands it.
  await expect(cell.locator('li').first()).toBeHidden();
  await cell.getByText('⚠ unpushed').click();
  await expect(cell.locator('li:not(.more)')).toHaveCount(5);
  await expect(cell.locator('li').first()).toBeVisible();
  await expect(cell.locator('li.more')).toHaveText('… +2 more');
  // An upstream's counts already show unpushed work: no warning beside them.
  const counted = row(page, 'tools/m07').locator('td[data-column="upstream"]');
  await expect(counted.getByRole('img', { name: '2 ahead, 0 behind origin/develop' })).toBeVisible();
  await expect(counted).not.toContainText('unpushed');
  // No upstream and nothing unpushed: the plain reason.
  await expect(row(page, 'services/m05').locator('td[data-column="upstream"]')).toHaveText('unavailable');
});

test('opening a repository sends its registered IDs', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const posted = await page.evaluate(() => window.__posted.filter((m) => m.type === 'openRepository'));
  expect(posted).toEqual([{ type: 'openRepository', repoId: 'services/m04', checkoutId: 'services/m04#main' }]);
  // Opening switches to the repository tab; return to the Overview for the next row.
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Open services/m02 worktree wt', exact: true }).click();
  const last = await page.evaluate(() => window.__posted.at(-1));
  expect(last).toEqual({ type: 'openRepository', repoId: 'services/m02', checkoutId: 'services/m02#worktree/wt' });
});

test('HTML-like subjects stay text', async ({ page }) => {
  await open(page);
  const pointer = row(page, 'services/m01').locator('td[data-column="pointer"]');
  // The recorded subject is in the tooltip, as text.
  await expect(pointer).toHaveAttribute('title', /\n<img src=x onerror="window\.__xss=1">Fix <b>parser<\/b>\n/);
  await expect(pointer.locator('img, b')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});

test('worktree rows are collapsible and the VS Code API is acquired once', async ({ page }) => {
  await open(page);
  const toggle = page.getByRole('button', { name: /worktrees of services\/m02/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(overview(page).locator('tr[data-kind="worktree"]')).toBeHidden();
  expect(await page.evaluate(() => window.__acquireCount)).toBe(1);
});

test('empty, loading, partial-failure and refresh-failure states are actionable', async ({ page }) => {
  await open(page, 'no-root');
  await expect(page.getByText('No superproject selected')).toBeVisible();
  await expect(page.getByText(/Select Superproject Root/)).toBeVisible();
  await open(page, 'loading');
  await expect(page.getByText('Reading repositories')).toBeVisible();
  await open(page, 'twelve-repositories');
  await expect(row(page, 'tools/m12')).toContainText('checkout missing or not initialized');
  await expect(page.locator('.updated')).toHaveAttribute('title', /^Updated .*Local data only, never fetched/s);
  await open(page, 'refresh-failed');
  await expect(page.getByRole('alert')).toContainText('disk went away');
  // The error sits under the shared top row, which stays first on the page.
  const tabs = (await page.locator('.tabs').boundingBox())!;
  expect((await page.getByRole('alert').boundingBox())!.y).toBeGreaterThanOrEqual(tabs.y + tabs.height - 1);
  await expect(overview(page).locator('tbody tr[data-kind="repository"]')).toHaveCount(14);
});

test('branches are coloured by group: integration blue, main purple, anything else orange', async ({ page }) => {
  const pill = (path: string) => row(page, path).locator('td[data-column="branch"] .pill');
  const colour = (path: string) => pill(path).evaluate((n) => getComputedStyle(n).color);
  for (const theme of ['dark', 'light', 'hc']) {
    await page.goto(`/harness.html?fixture=twelve-repositories&theme=${theme}`);
    await expect(pill('services/m01')).toHaveAttribute('data-kind', 'integration');
    await expect(pill('services/m04')).toHaveAttribute('data-kind', 'other');
    await expect(pill('services/m06')).toHaveAttribute('data-kind', 'other');
    const [blue, orange] = [await colour('services/m01'), await colour('services/m04')];
    expect(blue).not.toBe(orange);
    expect(await colour('services/m06')).toBe(orange);
  }
  // The main group comes from settings: here `feature` is configured as a main branch.
  await page.goto('/harness.html?fixture=twelve-repositories&main=feature');
  await expect(pill('services/m04')).toHaveAttribute('data-kind', 'main');
  const purple = await colour('services/m04');
  expect(purple).not.toBe(await colour('services/m01'));
  expect(purple).not.toBe(await colour('services/m06'));
  // The same groups colour the wall cards and the repository summary.
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  // The card's chip, not a branch label in its mini graph (which arrives later).
  await expect(page.getByRole('article', { name: 'Repository services/m04' }).locator('.chip.branch')).toHaveAttribute('data-kind', 'main');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Open services/m06', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Summary' }).locator('.pill')).toHaveAttribute('data-kind', 'other');
});

test('Base PR shows the newest merged pull request; a hosted one opens in the browser through the host', async ({ page }) => {
  await open(page);
  const m04 = row(page, 'services/m04').locator('td[data-column="pr"]');
  await expect(m04).toHaveText('#82 · 2h ago');
  // Every recent one is in the tooltip; subjects stay text.
  await expect(m04).toHaveAttribute('title', /#82 Merge pull request #82 from example\/<b>chore<\/b> \(2h ago\)\n#79 feat: lexer \(#79\) \(3d ago\)/);
  await m04.getByRole('button', { name: 'Open pull request #82' }).click();
  expect((await page.evaluate(() => window.__posted.filter((m) => m.type === 'openPullRequest'))).at(-1)).toEqual({
    type: 'openPullRequest', repoId: 'services/m04', checkoutId: 'services/m04#main', number: 82,
  });
  // Without a hosted remote the number is plain text.
  const m05 = row(page, 'services/m05').locator('td[data-column="pr"]');
  await expect(m05).toContainText('#5');
  await expect(m05.getByRole('button')).toHaveCount(0);
  // Nothing merged in the scanned commits.
  const m01 = row(page, 'services/m01').locator('td[data-column="pr"]');
  await expect(m01).toHaveText('none');
  await expect(m01).toHaveAttribute('title', /newest 40 first-parent commits/);
});

test('GitHub off by default: no Open PR column, a quiet hint that opens the setting', async ({ page }) => {
  await open(page);
  await expect(overview(page).getByRole('columnheader', { name: 'Open PR' })).toHaveCount(0);
  await expect(page.getByText(/^GitHub:/)).toHaveCount(0);
  const hint = page.locator('.github-line');
  await expect(hint).toHaveText('Open pull requests and CI from GitHub are off. Turn on in Settings');
  await expect(hint).toHaveAttribute('title', /local data only/);
  await hint.getByRole('button', { name: 'Open the GitHub pull request setting' }).click();
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'openGitHubSetting'))).toEqual([{ type: 'openGitHubSetting' }]);
  // The hint is only on the Overview.
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(page.locator('.github-line')).toHaveCount(0);
});

test('with GitHub on, Open PR shows the branch\'s pull request, CI and draft state as text', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const header = overview(page).getByRole('columnheader', { name: 'Open PR' });
  await expect(header).toHaveAttribute('title', /on GitHub \(without one, its newest merged pull request, shown as merged\), as of/);
  // Open PR sits before Base PR.
  const headers = await overview(page).getByRole('columnheader').allTextContents();
  expect(headers.slice(-3)).toEqual(['Open PR', 'Base PR', 'Last update']);
  const m04 = row(page, 'services/m04').locator('td[data-column="openPr"]');
  // The visible text of the cell; its popover (same cell) is checked below.
  const m04Text = m04.locator('.open-pr');
  await expect(m04Text).toHaveText('#91✗draft');
  await expect(m04.getByRole('img', { name: 'checks failing' })).toBeVisible();
  // The facts pop up at once on hover, as text in the cell (no native title delay).
  await m04.hover();
  await expect(m04.locator('.popover')).toBeVisible();
  const pop = m04.locator('.popover');
  await expect(pop.locator('.popover-title')).toHaveText('Lexer <b>rewrite</b>');
  await expect(pop.locator('.popover-row').nth(0)).toHaveText('Checks✓4 passed●1 running✗2 failed7 total');
  await expect(pop.locator('.popover-row').nth(1)).toHaveText('Review✗changes requesteddraft');  await m04.getByRole('button', { name: 'Open pull request #91' }).click();
  expect((await page.evaluate(() => window.__posted.filter((m) => m.type === 'openPullRequest'))).at(-1)).toEqual({
    type: 'openPullRequest', repoId: 'services/m04', checkoutId: 'services/m04#main', number: 91,
  });
  await expect(row(page, 'services/m01').locator('td[data-column="openPr"]').getByRole('img', { name: 'checks passing' })).toBeVisible();
  await expect(row(page, 'services/m02').locator('td[data-column="openPr"]')).toHaveText('none');
  const skipped = row(page, 'services/m06').locator('td[data-column="openPr"]');
  await expect(skipped).toHaveText('—');
  await expect(skipped).toHaveAttribute('title', 'Not asked: HEAD is not on a branch');
  await expect(page.getByText(/^GitHub:/)).toHaveCount(0);
});

test('GitHub signed out offers a sign-in that asks the host; a failure keeps the data and says so', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=signedOut');
  await page.getByRole('button', { name: 'Sign in to GitHub' }).click();
  expect(await page.evaluate(() => window.__posted.filter((m) => m.type === 'requestGitHubSignIn'))).toEqual([{ type: 'requestGitHubSignIn' }]);
  await expect(row(page, 'services/m04').locator('td[data-column="openPr"]')).toHaveText('…');
  await page.goto('/harness.html?fixture=twelve-repositories&github=error');
  await expect(page.getByRole('alert')).toContainText('GitHub: the last check failed: GitHub answered HTTP 502. Showing data from');
  await expect(row(page, 'services/m04').locator('td[data-column="openPr"]')).toContainText('#91');
});

test('a repository no commit records is listed, and its pointer says so (not "root")', async ({ page }) => {
  await page.goto('/harness.html?fixture=unrecorded');
  const pointer = row(page, 'vendor/tool').locator('td[data-column="pointer"]');
  await expect(pointer).toHaveText('—');
  await expect(pointer.getByRole('img', { name: 'not recorded by a commit' })).toBeVisible();
  await expect(pointer).toHaveAttribute('title', /^Not recorded by a commit: a repository in this folder \(untracked or ignored\), shown at its own HEAD/);
  // The root still says root.
  await expect(row(page, '.').locator('td[data-column="pointer"]').getByRole('img', { name: 'no pointer (root)' })).toBeVisible();
  // Its page opens like any repository's.
  await page.getByRole('button', { name: 'Open vendor/tool', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Commit graph' }).locator('svg.lanes')).toBeVisible();
});

test('the Overview has a last update column: when each checkout HEAD commit was made', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect(overview(page).getByRole('columnheader', { name: 'Last update' })).toBeVisible();
  const updated = row(page, 'tools/m07').locator('td[data-column="updated"]');
  // The fixture's HEAD commit is from November 2025: the exact age, coloured by recency; the full time on hover.
  await expect(updated).toHaveText(/^\d+(m|h|d|w|mo|y)$/);
  await expect(updated.locator('span')).toHaveClass(/recency recency-4/);
  await expect(updated).toHaveAttribute('title', /^Last commit \d{1,2} \w{3} 2025 \d{2}:\d{2} \(\d+(m|h|d|w|mo|y) ago\)$/);
});

test('the Worktrees switch collapses or expands every repository\'s worktree rows at once', async ({ page }) => {
  await open(page);
  const worktreeRows = overview(page).locator('tr[data-kind="worktree"]');
  await expect(worktreeRows).toHaveCount(1);
  await expect(worktreeRows).toBeVisible();
  await page.getByRole('switch', { name: 'Show worktree rows' }).click();
  await expect(worktreeRows).toBeHidden();
  await expect(page.getByRole('switch', { name: 'Show worktree rows' })).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('switch', { name: 'Show worktree rows' }).click();
  await expect(worktreeRows).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Show worktree rows' })).toHaveAttribute('aria-checked', 'true');
});

const ciCell = (page: Page, path: string) => row(page, path).locator('td[data-column="ci"]');
const posted = (page: Page, type: string) => page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);

test('with GitHub on, CI shows the newest Actions run of each branch, with or without a pull request', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const header = overview(page).locator('thead th[data-column="ci"]');
  await expect(header).toHaveAttribute('title', /Newest GitHub Actions run of the checkout branch, with or without a pull request, as of/);
  // CI sits before Open PR.
  expect((await overview(page).locator('thead th[data-column]').evaluateAll((ths) => ths.map((th) => (th as HTMLElement).dataset.column))).slice(-4)).toEqual(['ci', 'openPr', 'pr', 'updated']);
  // m04 has a pull request and a failing newest run; m01 a passing one; m02 has no run at all.
  await expect(ciCell(page, 'services/m04').locator('.ci')).toHaveText('✗ 2h');
  await expect(ciCell(page, 'services/m01').locator('.ci')).toHaveText('✓ 12m');
  await expect(ciCell(page, 'services/m02')).toHaveText('none');
  await expect(ciCell(page, 'services/m02')).toHaveAttribute('title', 'No GitHub Actions runs for this branch');
  // Actions that cannot be read say why; a checkout GitHub was not asked about says that.
  await expect(ciCell(page, 'services/m03')).toHaveText('—');
  await expect(ciCell(page, 'services/m03')).toHaveAttribute('title', 'GitHub Actions is not available for this repository');
  await expect(ciCell(page, 'services/m06')).toHaveAttribute('title', 'Not asked: HEAD is not on a branch');
  // m02 has no open pull request, yet CI is still read for it (unlike Open PR's checks).
  await expect(row(page, 'services/m02').locator('td[data-column="openPr"]')).toHaveText('none');
});

test('hovering CI lists the newest five runs with workflow, result, age and event, as text', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const cell = ciCell(page, 'services/m04');
  await cell.hover();
  const pop = cell.locator('.popover');
  await expect(pop).toBeVisible();
  await expect(pop.locator('.popover-title')).toHaveText('Recent runs of feature');
  const runs = pop.locator('.popover-run');
  await expect(runs).toHaveCount(5);
  // Workflow names are text, never markup.
  await expect(runs.nth(0)).toHaveText('✗CI <b>build</b>failure · pull request · 2h ago');
  await expect(runs.nth(1)).toHaveText('✓Lintsuccess · pull request · 2h ago');
  await expect(runs.nth(3)).toHaveText('●Deploy previewin progress · workflow dispatch · 1d ago');
  await expect(runs.nth(4)).toHaveText('–Nightlyskipped · schedule · 3d ago');
  await expect(pop.locator('b')).toHaveCount(0);
  await expect(runs.nth(0).getByRole('img', { name: 'failed' })).toBeVisible();
  await expect(runs.nth(3).getByRole('img', { name: 'running' })).toBeVisible();
});

test('clicking CI opens every run of the branch; a popover row opens that one run', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const cell = ciCell(page, 'services/m04');
  await cell.getByRole('button', { name: /^Show all workflow runs of feature on GitHub; newest: CI <b>build<\/b> failed, 2h ago$/ }).click();
  expect((await posted(page, 'openRuns')).at(-1)).toEqual({ type: 'openRuns', repoId: 'services/m04', checkoutId: 'services/m04#main' });
  expect(await posted(page, 'openRun')).toEqual([]);
  await cell.hover();
  await cell.locator('.popover-run').nth(3).getByRole('button').click();
  expect((await posted(page, 'openRun')).at(-1)).toEqual({ type: 'openRun', repoId: 'services/m04', checkoutId: 'services/m04#main', runId: 9002 });
  // The page names only the checkout or the run's number: no URL goes to the host.
  for (const message of await posted(page, 'openRuns')) expect(Object.keys(message).sort()).toEqual(['checkoutId', 'repoId', 'type']);
  for (const message of await posted(page, 'openRun')) expect(Object.keys(message).sort()).toEqual(['checkoutId', 'repoId', 'runId', 'type']);
});

test('the popover stays open while the pointer moves from the cell into it, and by keyboard', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const cell = ciCell(page, 'services/m04');
  await cell.hover();
  const target = cell.locator('.popover-run').nth(1).getByRole('button');
  await expect(target).toBeVisible();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
  await expect(cell.locator('.popover')).toBeVisible();
  // Focus on the cell's button shows it too, and Tab moves on into the list.
  await page.mouse.move(0, 0);
  await expect(cell.locator('.popover')).toBeHidden();
  await cell.locator('.ci-run').focus();
  await expect(cell.locator('.popover')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(cell.locator('.popover-run').first().getByRole('button')).toBeFocused();
  await expect(cell.locator('.popover')).toBeVisible();
});

test('CI is absent with GitHub off, and can be hidden with the other columns', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(overview(page).locator('thead th[data-column="ci"]')).toHaveCount(0);
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  await expect(overview(page).locator('thead th[data-column="ci"]')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __apply(a: unknown): void }).__apply({ type: 'setHiddenColumns', columns: ['ci'] }));
  await expect(overview(page).locator('thead th[data-column="ci"]')).toHaveCount(0);
  await expect(overview(page).getByRole('columnheader', { name: 'Open PR' })).toBeVisible();
});

test('a branch with no open pull request shows its newest merged one, linked when hosted', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const cell = overview(page).locator('tr:has(th[data-path="services/m03"]) td[data-column="openPr"]');
  await expect(cell).toContainText('merged');
  await expect(cell.getByRole('button', { name: 'Open pull request #88' })).toBeVisible();
  await expect(cell).toHaveAttribute('title', 'Merged pull request #88: Old <b>try</b>');
});

test('the Overview has no Compare… button; a checkout row keeps its right-click compare menu', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(overview(page).locator('button.compare-branch')).toHaveCount(0);
  expect(JSON.parse((await row(page, 'services/m04').getAttribute('data-vscode-context')) ?? 'null')).toMatchObject({
    webviewSection: 'checkout', repoId: 'services/m04', checkoutId: 'services/m04#main',
  });
  const worktree = overview(page).locator('tr[data-kind="worktree"]').first();
  expect(JSON.parse((await worktree.getAttribute('data-vscode-context')) ?? 'null')).toMatchObject({ webviewSection: 'worktree' });
});

test('the Base number opens what the branch changed; a row with nothing ahead is plain text', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const links = overview(page).locator('td[data-column="base"] button.base-compare');
  await expect(links.first()).toHaveAccessibleName(/^[1-9]\d* ahead, \d+ behind origin\/\S+: show the changes$/);
  await expect(overview(page).locator('td[data-column="base"]').filter({ hasText: '↑0' }).locator('button')).toHaveCount(0);
  await links.first().click();
  expect((await posted(page, 'requestCompare')).at(-1)).toMatchObject({ type: 'requestCompare', pick: false });
  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute('aria-selected', 'true');
});

test('search finds a row by pull request number or title, by "ci", a workflow, or a run result', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
  const search = page.getByRole('searchbox', { name: 'Search repositories and branches' });
  const hits = async (query: string) => {
    await search.fill(query);
    return overview(page).locator('tr.search-hit').evaluateAll((rows) => rows.map((r) => (r.querySelector('th.repo .path') as HTMLElement).textContent));
  };
  // A pull request number, with or without "#", and a merged one; the title as text.
  expect(await hits('#91')).toEqual(['services/m04']);
  expect(await hits('pr 91')).toEqual(['services/m04']);
  expect(await hits('88')).toEqual(['services/m03']);
  expect(await hits('lexer')).toEqual(['services/m04']);
  // CI: a workflow name, a result word, and an event.
  expect(await hits('deploy preview')).toEqual(['services/m04']);
  expect(await hits('ci failed')).toEqual(['services/m04']);
  expect(await hits('workflow dispatch')).toEqual(['services/m04']);
  // With GitHub off there is nothing to find.
  await page.goto('/harness.html?fixture=twelve-repositories&github=off');
  await search.fill('#91');
  await expect(overview(page).locator('tr.search-hit')).toHaveCount(0);
});

test('a diff icon after the Base number compares with the base, only on rows with commits ahead', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  const cells = overview(page).locator('td[data-column="base"]');
  const icons = cells.locator('button.base-diff');
  // One icon beside every clickable number, shown without hovering, and none elsewhere.
  await expect(icons.first()).toBeVisible();
  await expect(icons).toHaveCount(await cells.locator('button.base-compare').count());
  await expect(cells.filter({ hasText: '↑0' }).locator('button.base-diff')).toHaveCount(0);
  await expect(icons.first()).toHaveAccessibleName(/^Diff \S+ against origin\/\S+$/);
  const number = (await cells.locator('button.base-compare').first().boundingBox())!;
  expect((await icons.first().boundingBox())!.x).toBeGreaterThanOrEqual(number.x + number.width);
  await icons.first().click();
  expect((await posted(page, 'requestCompare')).at(-1)).toMatchObject({ type: 'requestCompare', pick: false });
  await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute('aria-selected', 'true');
});

test('the repository page summary has its compare button, not the Overview icon', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Compare \S+ with origin\// })).toBeVisible();
  await expect(page.locator('button.base-diff')).toHaveCount(0);
});

test('an old fetch is said once above the table and on each upstream cell; a recent one only on the cell', async ({ page }) => {
  await open(page);
  await expect(overview(page)).toBeVisible();
  await expect(page.locator('.fetch-note')).toHaveCount(0);
  const fetched = (daysAgo: number) => page.evaluate((days) => {
    const send = window.__send;
    window.__send = (message) => {
      if (message.type === 'snapshot' && message.snapshot) {
        const at = Math.floor(Date.now() / 1000) - days * 86_400 - 60;
        message.snapshot = { ...message.snapshot, repositories: message.snapshot.repositories.map((r) =>
          (r.relativePath === 'services/m04' ? { ...r, lastFetch: at } : r)) };
      }
      send(message);
    };
    (window as unknown as { __refresh(): void }).__refresh();
    window.__send = send;
  }, daysAgo);
  await fetched(3);
  await expect(page.locator('.fetch-note')).toContainText('3d ago (services/m04)');
  await expect(row(page, 'services/m04').locator('td[data-column="upstream"]')).toHaveAttribute('title', /Last fetch 3d ago/);
  await fetched(0);
  await expect(page.locator('.fetch-note')).toHaveCount(0);
});
