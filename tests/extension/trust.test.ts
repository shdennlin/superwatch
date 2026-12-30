// Runs in an untrusted (Restricted Mode) workspace.
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

interface SuperwatchApi {
  panelsCreated(): number;
  sessionOpen(): boolean;
  enginesCreated(): number;
  nativeLoads(): number;
  state(): unknown;
}

let api: SuperwatchApi;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const cases: [string, () => Promise<void>][] = [
  ['the extension activates in Restricted Mode without native work', async () => {
    assert.equal(vscode.workspace.isTrusted, false, 'fixture workspace must be untrusted');
    const extension = vscode.extensions.getExtension<SuperwatchApi>('shdennlin.superwatch');
    assert.ok(extension);
    api = await extension.activate();
    assert.equal(api.nativeLoads(), 0);
  }],

  ['opening shows the trust explanation and starts no native reads or timers', async () => {
    await vscode.commands.executeCommand('superwatch.open');
    assert.equal(api.panelsCreated(), 1);
    assert.equal(api.sessionOpen(), true);
    await wait(1500);
    assert.equal(api.nativeLoads(), 0, 'native addon not loaded before trust');
    assert.equal(api.enginesCreated(), 0, 'no engine before trust');
    assert.equal(api.state(), undefined, 'no controller, so no refresh timer');
  }],

  ['root selection and refresh stay inert until trust is granted', async () => {
    assert.equal(await vscode.commands.executeCommand('superwatch.selectRoot', process.env.SUPERWATCH_FIXTURE), false);
    await vscode.commands.executeCommand('superwatch.refresh');
    await wait(500);
    assert.equal(api.nativeLoads(), 0);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    assert.equal(api.enginesCreated(), 0);
  }],
];
