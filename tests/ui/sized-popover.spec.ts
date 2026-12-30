import { expect, test } from '@playwright/test';

/** A column the user resized still shows the hover facts of its cells. */
for (const column of ['Open PR', 'CI']) {
  test(`${column} shows its popover also after the column was resized`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto('/harness.html?fixture=twelve-repositories&github=ready');
    await page.getByRole('separator', { name: `Resize ${column} column` }).focus();
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(500); // the width is saved and the table redrawn
    const cell = page.locator(`tr:has(th[data-path="services/m04"]) td[data-column="${column === 'CI' ? 'ci' : 'openPr'}"]`);
    await expect(cell).toHaveClass(/sized/);
    await cell.hover({ position: { x: 12, y: 8 } });
    await expect(cell.locator('.popover')).toBeVisible();
  });
}
