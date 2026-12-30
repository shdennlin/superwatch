// Export/import in the real extension host. Dialog results are passed as command
// arguments, which the extension accepts only in Test extension mode.
import * as assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';

interface Api {
  sessionOpen(): boolean;
  waitForState(predicate: (state: { snapshot: unknown }) => boolean): Promise<unknown>;
  testing?: {
    applyPage(action: unknown): void;
    pages(): { tabs: { id: string; label: string; kind: string }[] } | undefined;
  };
}

const fixture = process.env.SUPERWATCH_FIXTURE ?? '';
let api: Api;
let dir: string;
const customLabels = () => api.testing!.pages()!.tabs.filter((t) => t.kind === 'custom').map((t) => t.label);

export const cases: [string, () => Promise<void>][] = [
  ['export: cancelling writes nothing; a chosen destination gets portable JSON only', async () => {
    api = await vscode.extensions.getExtension<Api>('shdennlin.superwatch')!.activate();
    await vscode.commands.executeCommand('superwatch.open');
    await api.waitForState((s) => s.snapshot !== null);
    api.testing!.applyPage({ type: 'addPage', id: 'page:export', page: {
      name: 'Exported', layout: 'wall', sources: [{ repo: 'services/m01', worktree: null }],
      sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 10, pointerRadius: 5, pinned: false,
    } });
    dir = mkdtempSync(join(tmpdir(), 'superwatch-transfer-'));
    assert.equal(await vscode.commands.executeCommand('superwatch.exportPages', null), false);
    assert.deepEqual(readdirSync(dir), [], 'cancelled export wrote nothing');
    const target = vscode.Uri.file(join(dir, 'pages.json'));
    assert.equal(await vscode.commands.executeCommand('superwatch.exportPages', target), true);
    const text = readFileSync(target.fsPath, 'utf8');
    const document = JSON.parse(text);
    assert.equal(document.format, 'superwatch-pages');
    assert.deepEqual(document.pages.map((p: { name: string }) => p.name), ['Exported']);
    for (const forbidden of [fixture, 'page:export', '"oid"', 'generation', 'scroll']) {
      assert.ok(!text.includes(forbidden), `export contains ${forbidden}`);
    }
  }],

  ['import: cancelling leaves pages unchanged; confirming adds new pages', async () => {
    const source = vscode.Uri.file(join(dir, 'pages.json'));
    const before = JSON.stringify(api.testing!.pages());
    assert.equal(await vscode.commands.executeCommand('superwatch.importPages', null), false);
    assert.equal(await vscode.commands.executeCommand('superwatch.importPages', source, { confirm: false }), false);
    assert.equal(JSON.stringify(api.testing!.pages()), before, 'state unchanged after cancel');
    assert.equal(await vscode.commands.executeCommand('superwatch.importPages', source, { confirm: true }), true);
    assert.deepEqual(customLabels(), ['Exported', 'Exported (2)']);
    const ids = api.testing!.pages()!.tabs.filter((t) => t.kind === 'custom').map((t) => t.id);
    assert.notEqual(ids[1], 'exported-page-1', 'imported pages get new IDs');
  }],

  ['import: an invalid file is rejected without changes', async () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ format: 'superwatch-pages', version: 1,
      pages: [{ id: 'a', name: 'x', layout: 'wall', sources: [{ repo: '/etc', worktree: null }],
        sections: { status: true, graph: true, pointer: true }, mode: 'recent', recentCount: 20, pointerRadius: 5, pinned: false }] }));
    const before = JSON.stringify(api.testing!.pages());
    assert.equal(await vscode.commands.executeCommand('superwatch.importPages', vscode.Uri.file(bad), { confirm: true }), false);
    assert.equal(JSON.stringify(api.testing!.pages()), before);
    await vscode.commands.executeCommand('superwatch.resetViews', true);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  }],
];
