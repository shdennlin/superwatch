import { expect, test, type Page } from '@playwright/test';

/** Visible elements with their own text and a font under `min` pixels. */
const tooSmall = (page: Page, min: number) => page.evaluate((limit) => {
  const out: string[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('body *')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) continue;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const px = parseFloat(getComputedStyle(el).fontSize);
    if (px < limit - 0.01) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} ${px.toFixed(1)}px`);
  }
  return [...new Set(out)];
}, min);

test('no text is smaller than 12px on the Overview, the Wall and a repository page with details open', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(page.getByRole('button', { name: 'Open services/m04', exact: true })).toBeVisible();
  expect(await tooSmall(page, 12)).toEqual([]);
  await page.getByRole('tab', { name: /All Wall/ }).click();
  await expect(page.locator('.card').first()).toBeVisible();
  expect(await tooSmall(page, 12)).toEqual([]);
  await page.getByRole('tab', { name: /Overview/ }).click();
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  await page.getByRole('button', { name: /feature 2/ }).click();
  await expect(page.getByRole('region', { name: 'Selected commit' })).toContainText('tokens.rs');
  await page.getByRole('button', { name: /^Uncommitted Changes/ }).click();
  await expect(page.getByRole('region', { name: 'Uncommitted changes' })).toContainText('tokens.rs');
  expect(await tooSmall(page, 12)).toEqual([]);
  // Body text is 14px by default (VS Code's UI size is 13px in the harness), before any message.
  expect(await page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('14px');
});

test('superwatch.fontSize sets the text size, rows grow with it, and null follows VS Code', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const row = page.getByRole('group', { name: 'Commit graph' }).locator('button.commit').first();
  await expect(row).toBeVisible();
  const before = (await row.boundingBox())!.height;
  await page.evaluate(() => window.__send({ version: 1, type: 'appearance', fontSize: 16 }));
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('16px');
  await expect.poll(async () => (await row.boundingBox())!.height).toBeGreaterThan(before);
  expect(await tooSmall(page, 12)).toEqual([]);
  // Labels and headers use the full foreground colour, not the muted one.
  const label = page.locator('.toolbar .tool > label').first();
  expect(await label.evaluate((n) => getComputedStyle(n).color)).toBe(await page.evaluate(() => getComputedStyle(document.body).color));
  // null follows VS Code's UI size (13px in the harness).
  await page.evaluate(() => window.__send({ version: 1, type: 'appearance', fontSize: null }));
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('13px');
  // Out-of-range sizes from a hostile or broken message fall back to the 14px default.
  await page.evaluate(() => window.__send({ version: 1, type: 'appearance', fontSize: 400 }));
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('14px');
});

test('Wall cards are one pixel smaller than the page (13px at the default 14); the repository page stays 14px', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('tab', { name: /All Wall/ }).click();
  const card = page.locator('.card').first();
  await expect(card).toBeVisible();
  await expect.poll(() => card.evaluate((n) => getComputedStyle(n).fontSize)).toBe('13px');
  // Card rows are measured from the card's size, not the page's.
  const cardRow = await page.locator('.card .commit').first().evaluate((n) => n.getBoundingClientRect().height);
  expect(await tooSmall(page, 12)).toEqual([]);
  await page.getByRole('tab', { name: /Overview/ }).click();
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const repoRow = page.getByRole('group', { name: 'Commit graph' }).locator('button.commit').first();
  await expect(repoRow).toBeVisible();
  expect(await repoRow.evaluate((n) => getComputedStyle(n).fontSize)).toBe('14px');
  expect((await repoRow.boundingBox())!.height).toBeGreaterThan(cardRow);
  // A larger setting keeps the step: 16 → cards 15.
  await page.evaluate(() => window.__send({ version: 1, type: 'appearance', fontSize: 16 }));
  await page.getByRole('tab', { name: /All Wall/ }).click();
  await expect.poll(() => page.locator('.card').first().evaluate((n) => getComputedStyle(n).fontSize)).toBe('15px');
});

test('asked for memory (trace on), the page reports its JS heap in bytes', async ({ page }) => {
  await page.goto('/harness.html?fixture=twelve-repositories');
  await expect(page.getByRole('tab', { name: /Overview/ })).toBeVisible();
  await page.evaluate(() => window.__send({ version: 1, type: 'requestMemory' }));
  await expect.poll(() => page.evaluate(() => window.__posted.filter((m) => m.type === 'memoryReport').length)).toBe(1);
  const [report] = await page.evaluate(() => window.__posted.filter((m) => m.type === 'memoryReport'));
  expect(Object.keys(report).sort()).toEqual(['total', 'type', 'used']);
  expect(Number.isSafeInteger(report.used) && (report.used as number) > 0).toBe(true);
  expect((report.total as number) >= (report.used as number)).toBe(true);
});
