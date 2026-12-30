// The animated demo at the top of the README, from the UI harness and its made-up data.
// Each step is a screenshot with a drawn pointer, so the result does not depend on timing.
// Needs ffmpeg. Run: node scripts/build-webview.mjs --harness && node scripts/demo-gif.mjs
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'docs', 'images', 'demo.gif');
const size = { width: 1200, height: 700 };
const frames = await mkdtemp(join(os.tmpdir(), 'superwatch-gif-'));
const server = spawn(process.execPath, [join(root, 'tests/ui/server.mjs')], { stdio: 'ignore' });
const browser = await chromium.launch({ channel: 'chrome' });
try {
  await new Promise((resolve) => setTimeout(resolve, 800));
  const page = await browser.newPage({ viewport: size });
  await page.goto('http://127.0.0.1:4173/harness.html?fixture=demo');
  await page.getByRole('table', { name: 'Repositories' }).waitFor();

  const list = [];
  let pointer = { x: 700, y: 420 };
  const draw = (click) => page.evaluate(({ x, y, click }) => {
    let dot = document.getElementById('demo-pointer');
    if (!dot) {
      dot = document.body.appendChild(document.createElement('div'));
      dot.id = 'demo-pointer';
      dot.innerHTML = '<svg width="20" height="24" viewBox="0 0 20 24"><path d="M2 2v17l4.5-4 3 7 3.2-1.4-3-6.8H16z" fill="#fff" stroke="#000" stroke-width="1.3"/></svg>';
    }
    dot.style.cssText = `position:fixed;left:${x - 2}px;top:${y - 2}px;z-index:2147483647;pointer-events:none;border-radius:50%;`
      + `box-shadow:${click ? '0 0 0 9px rgba(90,160,255,.45)' : 'none'}`;
  }, { ...pointer, click });
  const frame = async (seconds, click = false) => {
    await draw(click);
    const file = join(frames, `${String(list.length).padStart(3, '0')}.png`);
    await page.screenshot({ path: file });
    list.push({ file, seconds });
  };
  const moveTo = async (locator) => {
    const box = await locator.boundingBox();
    const to = { x: box.x + Math.min(box.width / 2, 120), y: box.y + box.height / 2 };
    const from = pointer;
    for (let step = 1; step <= 8; step++) {
      const t = (1 - Math.cos((Math.PI * step) / 8)) / 2;
      pointer = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
      await page.mouse.move(pointer.x, pointer.y);
      await frame(0.05);
    }
  };
  const click = async (locator, hold) => {
    await moveTo(locator);
    await frame(0.2, true);
    await locator.click();
    await page.waitForTimeout(600);
    await frame(hold);
  };

  await frame(1.5);
  const group = page.getByRole('combobox', { name: 'Group by' });
  await moveTo(group);
  await group.selectOption('feature');
  await page.waitForTimeout(600);
  await frame(2.5);
  await click(page.getByRole('tab', { name: 'All Wall', exact: true }), 1.5);
  const search = page.getByRole('searchbox', { name: 'Search repositories and branches' });
  await click(search, 0.3);
  for (const letter of 'checkout') {
    await search.press(letter);
    await page.waitForTimeout(80);
    await frame(0.1);
  }
  await page.waitForTimeout(600);
  await frame(2);
  await search.fill('');
  await click(page.getByRole('tab', { name: 'Overview', exact: true }), 1);
  await click(page.getByRole('button', { name: 'Open web worktree checkout-redesign', exact: true }), 1.5);
  await click(page.locator('.repository.full button.commit').nth(1), 3);

  // The concat demuxer drops the last duration unless the last file is named again.
  const concat = list.map((f) => `file '${f.file}'\nduration ${f.seconds}`).join('\n') + `\nfile '${list.at(-1).file}'\n`;
  await writeFile(join(frames, 'list.txt'), concat);
  const ffmpeg = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(frames, 'list.txt'),
    '-vf', 'split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none', '-fps_mode', 'vfr', out], { stdio: 'inherit' });
  if (ffmpeg.status !== 0) throw new Error(`ffmpeg failed (${ffmpeg.status})`);
} finally {
  await browser.close();
  server.kill();
  await rm(frames, { recursive: true, force: true });
}
console.log(`demo: ${out}`);
