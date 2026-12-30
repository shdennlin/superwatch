// Test-only loopback server with an explicit allowlist: no project/Git path is reachable.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
const routes = new Map([
  ['/harness.html', ['tests/ui/harness.html', 'text/html']],
  ['/harness.js', ['.test-out/ui/harness.js', 'text/javascript']],
  ['/main.js', ['media/main.js', 'text/javascript']],
  ['/styles.css', ['media/styles.css', 'text/css']],
  ['/vscode-defaults.css', ['tests/ui/vscode-defaults.css', 'text/css']],
]);
http.createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  // Browsers request a favicon automatically; answer empty instead of a 404 console error.
  if (path === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const route = routes.get(path);
  if (!route) { res.writeHead(404); res.end(); return; }
  try {
    const bytes = await readFile(route[0]);
    res.writeHead(200, { 'Content-Type': route[1] }); res.end(bytes);
  } catch { res.writeHead(500); res.end('Harness asset missing'); }
}).listen(4173, '127.0.0.1');
