// Bundle the browser UI into media/ (packaged). `--harness` also builds the
// test-only Playwright harness into .test-out/ui (never packaged).
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const common = { bundle: true, format: 'iife', platform: 'browser', target: 'es2022', logLevel: 'warning' };

await mkdir(join(root, 'media'), { recursive: true });
await build({ ...common, entryPoints: [join(root, 'webview/main.ts')], outfile: join(root, 'media/main.js') });
await copyFile(join(root, 'webview/styles.css'), join(root, 'media/styles.css'));
if (process.argv.includes('--harness')) {
  await build({ ...common, entryPoints: [join(root, 'tests/ui/harness.ts')], outfile: join(root, '.test-out/ui/harness.js') });
}
console.log('build-webview: media/main.js, media/styles.css' + (process.argv.includes('--harness') ? ', .test-out/ui/harness.js' : ''));
