import { expect, test, type Page } from '@playwright/test';

const overview = (page: Page) => page.getByRole('table', { name: 'Repositories' });
const posted = (page: Page, type: string) => page.evaluate((t) => window.__posted.filter((m) => m.type === t), type);
const rowsIn = (page: Page, key: string) => overview(page).locator(`tbody[data-section="${key}"] tr:not(.section-row)`);

test('Overview: Group by Groups shows each group, then Other; sections collapse', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await expect(page.getByLabel('Group by')).toHaveValue('tree');
  await page.getByLabel('Group by').selectOption('groups');
  expect((await posted(page, 'setGroupBy')).at(-1)).toEqual({ type: 'setGroupBy', pageId: 'overview', groupBy: 'groups' });
  await expect(page.getByLabel('Group by')).toHaveValue('groups');
  const service = page.getByRole('button', { name: 'Hide Group service' });
  // Tree order inside the group; nested @core brings tools/m07; the worktree member is its own row.
  await expect(service).toHaveText('▾ @service · 4');
  // Its nested @core names something missing; that is reported on both.
  await expect(service).toHaveAttribute('title', 'From the superwatch.repoGroups setting. Not found: nope');
  const paths = await rowsIn(page, 'group:service').locator('th[scope="row"] .path').allTextContents();
  expect(paths).toEqual(['services/m01', 'services/m02 · worktree wt', 'services/m04', 'tools/m07']);
  await expect(page.getByRole('button', { name: 'Hide Group core' })).toHaveAttribute('title', /Not found: nope/);
  // Everything not in a group, main checkouts only.
  const other = await rowsIn(page, 'other').locator('th[scope="row"]').evaluateAll((cells) => cells.map((c) => c.getAttribute('data-path')));
  expect(other).toContain('.');
  expect(other).not.toContain('services/m01');
  await service.click();
  await expect(page.getByRole('button', { name: 'Show Group service' })).toHaveAttribute('aria-expanded', 'false');
  await expect(rowsIn(page, 'group:service').first()).toBeHidden();
  await page.getByRole('button', { name: 'Edit repository groups' }).click();
  expect(await posted(page, 'requestEditGroups')).toHaveLength(1);
});

test('All Wall: Group by makes sections of cards', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.wall-page')).toBeVisible();
  await page.getByLabel('Group by').selectOption('groups');
  expect((await posted(page, 'setGroupBy')).at(-1)).toEqual({ type: 'setGroupBy', pageId: 'all-wall', groupBy: 'groups' });
  const service = page.getByRole('region', { name: 'Group service' });
  // The wall shows main checkouts, so the worktree member is not a card here.
  await expect(service.getByRole('article')).toHaveCount(3);
  await expect(service.getByRole('article', { name: 'Repository tools/m07' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Other repositories' }).getByRole('article', { name: 'Repository . (root)' }).or(
    page.getByRole('region', { name: 'Other repositories' }).getByRole('article', { name: 'Repository .' }))).toBeVisible();
});

test('a custom wall page showing @service follows the group', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1&pages=custom');
  await page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name: 'Service group', exact: true }).click();
  const cards = page.getByRole('article');
  await expect(cards).toHaveCount(4);
  await expect(page.getByRole('article', { name: 'Repository services/m02 · worktree wt' })).toBeVisible();
});

test('a custom page showing a group that no longer exists says so', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&pages=custom');
  await page.getByRole('tablist', { name: 'Pages' }).getByRole('tab', { name: 'Service group', exact: true }).click();
  await expect(page.getByRole('article', { name: 'Repository @service' })).toContainText('not in the current snapshot');
});

test('group sections are framed in the group colour, with no attention count', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByLabel('Group by').selectOption('groups');
  const service = overview(page).locator('tbody[data-section="group:service"]');
  const core = overview(page).locator('tbody[data-section="group:core"]');
  await expect(service).toHaveClass(/lane-0/);
  await expect(core).toHaveClass(/lane-1/);
  await expect(overview(page).locator('tbody[data-section="other"]')).toHaveClass(/tone-other/);
  // Nothing counts or marks "needs attention" any more.
  await expect(service.locator('tr.section-row')).not.toContainText('attention');
  await expect(overview(page).locator('.attention-badge')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Needs attention/ })).toHaveCount(0);
  await expect(page.getByLabel('Group by').locator('option')).toHaveText(['Tree', 'Groups', 'Feature']);
  // A rounded block tinted in the group's colour, not a hard frame.
  const head = (body: typeof service) => body.locator('tr.section-row th').evaluate((n) => {
    const style = getComputedStyle(n);
    return { tint: style.backgroundColor, radius: parseFloat(style.borderTopLeftRadius) };
  });
  const own = await head(service);
  expect(own.radius).toBeGreaterThan(6);
  expect(own.tint).not.toBe((await head(core)).tint);
  expect(own.tint).not.toBe('rgba(0, 0, 0, 0)');
  const end = service.locator('tr.block-end > :first-child');
  await expect(end).toHaveCount(1);
  expect(await end.evaluate((n) => parseFloat(getComputedStyle(n).borderBottomLeftRadius))).toBeGreaterThan(6);
  // Frames are spaced apart.
  await expect(overview(page).locator('tbody.section-gap')).toHaveCount(2);
});

test('wall groups: a fieldset-like frame per group, the heading on its top edge', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.wall-page')).toBeVisible();
  await page.getByLabel('Group by').selectOption('groups');
  const service = page.getByRole('region', { name: 'Group service' });
  await expect(service).toHaveClass(/lane-0/);
  await expect(service.locator('.wall-section')).not.toContainText('attention');
  // The heading carries the group colour; the frame is the same colour, faint (45%).
  const frame = await service.evaluate((n) => getComputedStyle(n).borderTopColor);
  const heading = await service.locator('.section-toggle').evaluate((n) => getComputedStyle(n).color);
  const rgb = heading.match(/\d+/g)!.slice(0, 3).map(Number);
  const faint = frame.match(/color\(srgb ([\d.]+) ([\d.]+) ([\d.]+) \/ ([\d.]+)\)/)!;
  expect(faint.slice(1, 4).map((v) => Math.round(Number(v) * 255))).toEqual(rgb);
  expect(Number(faint[4])).toBeCloseTo(0.35, 2);
  expect(await service.evaluate((n) => getComputedStyle(n).borderTopWidth)).toBe('1px');
  const box = (await service.boundingBox())!;
  const head = (await service.locator('.wall-section').boundingBox())!;
  expect(head.y).toBeLessThan(box.y + 2);
  // Cards keep a neutral edge; the frame carries the colour.
  expect(await service.getByRole('article').first().evaluate((n) => getComputedStyle(n).borderLeftColor)).not.toBe(frame);
});

test('Columns… hides columns in the Overview, the repository summary and wall chips', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Choose the columns to show' }).click();
  expect(await posted(page, 'requestColumns')).toHaveLength(1);
  await page.evaluate(() => (window as unknown as { __apply(a: unknown): void }).__apply({ type: 'setHiddenColumns', columns: ['pointer', 'pr'] }));
  await expect(overview(page).getByRole('columnheader', { name: 'Pointer' })).toHaveCount(0);
  await expect(overview(page).getByRole('columnheader', { name: 'Base PR' })).toHaveCount(0);
  await expect(overview(page).locator('td[data-column="pointer"]')).toHaveCount(0);
  await expect(overview(page).getByRole('columnheader', { name: 'Base' })).toBeVisible();
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.wall-page')).toBeVisible();
  await expect(page.getByRole('article', { name: 'Repository services/m01' }).getByText(/^pointer/)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const summary = page.getByRole('group', { name: 'Summary' });
  await expect(summary).toBeVisible();
  await expect(summary.locator('[data-column="pointer"]')).toHaveCount(0);
  await expect(summary.locator('[data-column="base"]')).toHaveCount(1);
});

const sectionPaths = (page: Page, key: string) => rowsIn(page, key).locator('th[scope="row"] .path').allTextContents();

test('rows and groups reorder by dragging or Alt+Shift+arrows; the order is kept', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories&groups=1');
  await page.getByLabel('Group by').selectOption('groups');
  expect(await sectionPaths(page, 'group:service')).toEqual(['services/m01', 'services/m02 · worktree wt', 'services/m04', 'tools/m07']);
  // Drag services/m04 onto services/m01: it takes that place.
  const row = (path: string) => rowsIn(page, 'group:service').filter({ has: page.locator(`th[data-path="${path}"]`) }).first();
  await row('services/m04').dragTo(row('services/m01'));
  expect((await posted(page, 'orderMembers')).at(-1)).toEqual({ type: 'orderMembers', section: 'group:service',
    ids: ['services/m04#main', 'services/m01#main', 'services/m02#worktree/wt', 'tools/m07#main'] });
  await expect.poll(() => sectionPaths(page, 'group:service')).toEqual(['services/m04', 'services/m01', 'services/m02 · worktree wt', 'tools/m07']);
  // Keyboard: tools/m07 one up.
  await page.getByRole('button', { name: 'Open tools/m07', exact: true }).first().focus();
  await page.keyboard.press('Alt+Shift+ArrowUp');
  await expect.poll(() => sectionPaths(page, 'group:service')).toEqual(['services/m04', 'services/m01', 'tools/m07', 'services/m02 · worktree wt']);
  // Groups: drag @core above @service; Other stays last.
  await overview(page).locator('tbody[data-section="group:core"] tr.section-row').dragTo(overview(page).locator('tbody[data-section="group:service"] tr.section-row'));
  expect((await posted(page, 'orderGroups')).at(-1)).toEqual({ type: 'orderGroups', names: ['core', 'service'] });
  await expect.poll(() => overview(page).locator('tbody.section').evaluateAll((b) => b.map((n) => (n as HTMLElement).dataset.section)))
    .toEqual(['group:core', 'group:service', 'other']);
  // The same order shows on the wall.
  await page.getByRole('tab', { name: 'All Wall', exact: true }).click();
  await expect(page.locator('.wall-page')).toBeVisible();
  await page.getByLabel('Group by').selectOption('groups');
  const cards = page.getByRole('region', { name: 'Group service' }).getByRole('article');
  await expect.poll(() => cards.evaluateAll((a) => a.map((n) => n.getAttribute('aria-label')))).toEqual(
    ['Repository services/m04', 'Repository services/m01', 'Repository tools/m07']);
  // Cards move with the keyboard too, on their title.
  await page.getByRole('region', { name: 'Group service' }).getByRole('button', { name: 'Open tools/m07 page', exact: true }).focus();
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  await expect.poll(() => cards.evaluateAll((a) => a.map((n) => n.getAttribute('aria-label')))).toEqual(
    ['Repository services/m04', 'Repository tools/m07', 'Repository services/m01']);
  // A member the wall does not show (the worktree) is stepped over, so one press moves a card.
  await page.evaluate(() => (window as unknown as { __apply(a: unknown): void }).__apply({ type: 'orderMembers', section: 'group:service',
    ids: ['services/m04#main', 'services/m01#main', 'services/m02#worktree/wt', 'tools/m07#main'] }));
  await expect.poll(() => cards.evaluateAll((a) => a.map((n) => n.getAttribute('aria-label')))).toEqual(
    ['Repository services/m04', 'Repository services/m01', 'Repository tools/m07']);
  await page.getByRole('region', { name: 'Group service' }).getByRole('button', { name: 'Open tools/m07 page', exact: true }).focus();
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  await expect.poll(() => cards.evaluateAll((a) => a.map((n) => n.getAttribute('aria-label')))).toEqual(
    ['Repository services/m04', 'Repository tools/m07', 'Repository services/m01']);
});
