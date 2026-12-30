// Verifier for an installed (packaged) Superwatch. Runs as its own small extension, so
// the Superwatch source checkout cannot mask a broken package.
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

interface Api {
  sessionOpen(): boolean;
  acceptedMessages(): number;
  rejectedMessages(): number;
  state(): { rootPath: string | null; snapshot: { repositories: unknown[] } | null } | undefined;
  waitForState(predicate: (state: { snapshot: { repositories: unknown[] } | null }) => boolean, timeoutMs?: number): Promise<unknown>;
  testing?: unknown;
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function run(): Promise<void> {
  const fixture = process.env.SUPERWATCH_FIXTURE ?? '';
  const source = process.env.SUPERWATCH_SOURCE ?? '';
  const extension = vscode.extensions.getExtension<Api>('shdennlin.superwatch');
  assert.ok(extension, 'the packaged extension is installed');
  assert.ok(!extension.extensionPath.startsWith(source), `runs from ${extension.extensionPath}, not the source checkout`);
  assert.equal(extension.packageJSON.private, true);
  const api = await extension.activate();
  assert.equal(api.testing, undefined, 'test hooks are absent outside Test mode');
  const commands = await vscode.commands.getCommands(true);
  for (const id of ['open', 'refresh', 'selectRoot', 'selectRevision', 'configureRepository', 'previousPage', 'nextPage',
    'exportPages', 'importPages', 'resetViews']) assert.ok(commands.includes(`superwatch.${id}`), id);
  // `open` returns true only if the packaged native binary loaded and the root registered natively.
  assert.equal(await vscode.commands.executeCommand('superwatch.open'), true);
  await until(() => api.state()?.rootPath === fixture, 'the fixture root to be registered');
  await until(() => api.acceptedMessages() > 0, 'the packaged webview bundle to send ready');
  assert.equal(api.rejectedMessages(), 0);
  // Refresh needs real OS window focus in Production mode; assert the snapshot when focused.
  const focused = vscode.window.state.focused;
  console.log(`packaged-smoke: window focused = ${focused}`);
  if (focused) {
    await api.waitForState((s) => s.snapshot !== null, 30_000);
    assert.equal(api.state()!.snapshot!.repositories.length, 14);
    console.log('packaged-smoke: snapshot with 14 occurrences');
  } else {
    console.log('packaged-smoke: snapshot not asserted (the OS did not focus the test window)');
  }
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await until(() => !api.sessionOpen(), 'the session to close');
  console.log('packaged-smoke: PASS');
}
