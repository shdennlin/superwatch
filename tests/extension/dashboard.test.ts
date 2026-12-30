// Real host walkthrough with the packaged webview bundle and the native addon.
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

interface Api {
  sessionOpen(): boolean;
  acceptedMessages(): number;
  historyMessages(): number;
  rejectedMessages(): number;
  activePage(): string | undefined;
  waitForState(predicate: (state: { snapshot: { repositories: { id: string }[] } | null }) => boolean): Promise<unknown>;
  testing?: {
    applyPage(action: unknown): void;
    history(key: unknown): { state: string; history?: { commits: { subject: string }[] } } | undefined;
  };
}

async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

let api: Api;

export const cases: [string, () => Promise<void>][] = [
  ['All Wall streams real native histories for every repository card', async () => {
    api = await vscode.extensions.getExtension<Api>('shdennlin.superwatch')!.activate();
    await vscode.commands.executeCommand('superwatch.open');
    await api.waitForState((s) => s.snapshot !== null);
    api.testing!.applyPage({ type: 'select', pageId: 'all-wall' });
    assert.equal(api.activePage(), 'all-wall');
    const key = (repoId: string) => ({ repoId, checkoutId: `${repoId}#main`, mode: 'recent', count: 10, radius: 5 });
    // Thirteen occurrences have a readable checkout (tools/m12 is recorded but missing).
    const repos = ['.', ...['01', '02', '03', '04', '05', '06'].map((n) => `services/m${n}`),
      'services/m03/script/tools', ...['07', '08', '09', '10', '11'].map((n) => `tools/m${n}`)];
    for (const repo of repos) {
      await until(() => api.testing!.history(key(repo))?.state === 'ready', `the ${repo} card history`);
    }
    assert.deepEqual(api.testing!.history(key('.'))!.history!.commits.map((c) => c.subject), ['record twelve modules', 'seed']);
    assert.deepEqual(api.testing!.history(key('services/m01'))!.history!.commits.map((c) => c.subject), ['m01 recorded']);
    assert.equal(api.testing!.history(key('tools/m12')), undefined, 'no history for a missing checkout');
  }],

  ['a reloaded webview gets the loaded histories again instead of waiting forever', async () => {
    // The page is rebuilt empty (as when its tab is hidden and shown); nothing in the
    // repositories changed, so only a replay on its ready message can fill the cards.
    const accepted = api.acceptedMessages();
    const sent = api.historyMessages();
    await vscode.commands.executeCommand('workbench.action.webview.reloadWebviewAction');
    await until(() => api.acceptedMessages() > accepted, 'the reloaded page to say ready');
    await until(() => api.historyMessages() >= sent + 13, 'the thirteen card histories to be sent again');
  }],

  ['the packaged webview talks only through accepted messages', async () => {
    await until(() => api.acceptedMessages() > 0, 'the webview ready message');
    assert.equal(api.rejectedMessages(), 0);
    api.testing!.applyPage({ type: 'select', pageId: 'overview' });
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await until(() => !api.sessionOpen(), 'the session to close');
  }],
];
