import { expect, test } from '@playwright/test';

/** Controls sharing a toolbar row have one height and line up. */
for (const tab of ['Overview', 'All Wall']) {
  test(`the toolbar controls of ${tab} are one height and level`, async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 700 });
    await page.goto('/harness.html?fixture=twelve-repositories');
    await page.getByRole('tab', { name: tab, exact: true }).click();
    const controls = page.locator('select.dropdown, input[type="search"], input[type="number"], button.opens-list, button.switch, .segmented')
      .filter({ visible: true });
    await expect(controls.first()).toBeVisible();
    const boxes = await controls.evaluateAll((all) => all.map((n) => {
      const r = n.getBoundingClientRect();
      return { what: n.className || n.tagName, height: Math.round(r.height), middle: Math.round(r.top + r.height / 2) };
    }));
    expect(boxes.length).toBeGreaterThan(2);
    // The top row's page pills and icon buttons are the same height.
    const top = await page.locator('.tabs .tab-item, .tabs .go-to-page, .tabs .new-page')
      .evaluateAll((all) => all.map((n) => Math.round(n.getBoundingClientRect().height)));
    expect(top).toEqual(top.map(() => 24));
    expect(top.length).toBeGreaterThan(3);
    for (const box of boxes) expect(box.height, box.what).toBe(24);
    // Those on the first line share one middle.
    const first = boxes.filter((b) => Math.abs(b.middle - boxes[0].middle) < 12);
    for (const box of first) expect(Math.abs(box.middle - boxes[0].middle), box.what).toBeLessThanOrEqual(1);
  });
}

test('a repository page\'s toolbar controls are the same height as the other pages\'', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 700 });
  await page.goto('/harness.html?fixture=twelve-repositories');
  await page.getByRole('button', { name: 'Open services/m04', exact: true }).click();
  const controls = page.locator('.toolbar select.dropdown, .toolbar button.multi-trigger, .toolbar .segmented, .toolbar .icon-button').filter({ visible: true });
  await expect(controls.first()).toBeVisible();
  const boxes = await controls.evaluateAll((all) => all.map((n) => {
    const r = n.getBoundingClientRect();
    return { what: n.getAttribute('aria-label') ?? n.className, height: Math.round(r.height), middle: Math.round(r.top + r.height / 2) };
  }));
  expect(boxes.length).toBeGreaterThan(4);
  for (const box of boxes) expect(box.height, box.what).toBe(24);
  for (const box of boxes) expect(Math.abs(box.middle - boxes[0].middle), box.what).toBeLessThanOrEqual(1);
});
