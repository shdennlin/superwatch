/** The `superwatch.fontSize` setting: a pixel size for Superwatch's text (default 14,
 * decided 2026-11-18: VS Code's 13px UI size read too small here), or `null` to follow
 * VS Code's own UI font size. Out-of-range or non-numeric values use the default.
 * Free of `vscode` imports. */
export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 24;
export const DEFAULT_FONT_SIZE = 14;

export function fontSizeSetting(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_FONT_SIZE;
  if (raw < MIN_FONT_SIZE || raw > MAX_FONT_SIZE) return DEFAULT_FONT_SIZE;
  return Math.round(raw * 2) / 2;
}
