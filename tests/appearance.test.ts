import { expect, test } from 'bun:test';
import { fontSizeSetting } from '../src/appearance';

test('the font size setting accepts 10 to 24 pixels in half steps; null follows VS Code; anything else is 14', () => {
  expect(fontSizeSetting(16)).toBe(16);
  expect(fontSizeSetting(13.3)).toBe(13.5);
  expect(fontSizeSetting(10)).toBe(10);
  expect(fontSizeSetting(24)).toBe(24);
  expect(fontSizeSetting(null)).toBeNull();
  for (const raw of [undefined, 9, 25, Number.NaN, Infinity, '14', {}]) expect(fontSizeSetting(raw)).toBe(14);
});
