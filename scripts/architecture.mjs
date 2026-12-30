// docs/images/architecture.png from docs/architecture.mmd: the VS Code details page runs
// no scripts, so a Mermaid block would show there as code. Loads Mermaid from jsDelivr.
// Run: node scripts/architecture.mjs
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = await readFile(join(root, 'docs', 'architecture.mmd'), 'utf8');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 800 }, deviceScaleFactor: 2 });
  await page.setContent('<body style="margin:0;background:#fff"><div id="d" style="display:inline-block;padding:16px"></div></body>');
  await page.evaluate(async (text) => {
    const { default: mermaid } = await import('https://cdn.jsdelivr.net/npm/mermaid@11.12.0/dist/mermaid.esm.min.mjs');
    mermaid.initialize({ startOnLoad: false, theme: 'neutral', flowchart: { useMaxWidth: false } });
    document.getElementById('d').innerHTML = (await mermaid.render('architecture', text)).svg;
  }, source);
  await page.locator('#d').screenshot({ path: join(root, 'docs', 'images', 'architecture.png') });
} finally {
  await browser.close();
}
