/** The built-in Git extension. Superwatch names `git:` documents for diff sides through it,
 * and asks it to delete a worktree or branch when the user confirms. Nothing here runs git
 * itself: the Git extension does, and Superwatch only calls its API. */
import { realpathSync } from 'node:fs';
import * as vscode from 'vscode';

/** The Git extension's repository operations used by the Overview's delete menu. */
export interface GitRepository {
  deleteBranch(name: string, force?: boolean): Promise<void>;
  deleteWorktree(path: string, options?: { force?: boolean }): Promise<void>;
  getBranch(name: string): Promise<{ readonly commit?: string }>;
  getMergeBase(ref1: string, ref2: string): Promise<string | undefined>;
  getCommit(ref: string): Promise<GitCommit>;
  log(options?: { maxEntries?: number; grep?: string; author?: string }): Promise<GitCommit[]>;
}
/** The part of the Git extension's Commit that the compare picker shows. */
export interface GitCommit { readonly hash: string; readonly message: string; readonly authorName?: string; readonly authorDate?: Date }
interface GitApi {
  readonly state: 'uninitialized' | 'initialized';
  readonly onDidChangeState: vscode.Event<'uninitialized' | 'initialized'>;
  getRepository(uri: vscode.Uri): (GitRepository & { readonly rootUri: vscode.Uri }) | null;
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}
interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): GitApi;
}

/** How long to wait for the Git extension to finish finding repositories. */
const READY_MS = 3_000;

async function initialized(api: GitApi): Promise<boolean> {
  if (api.state === 'initialized') return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { listener.dispose(); resolve(false); }, READY_MS);
    const listener = api.onDidChangeState((state) => {
      if (state !== 'initialized') return;
      clearTimeout(timer);
      listener.dispose();
      resolve(true);
    });
  });
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The Git extension's API, once it has found repositories; `null` when it is disabled or
 * missing. */
async function gitApi(): Promise<GitApi | null> {
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) return null;
  const exports = extension.isActive ? extension.exports : await extension.activate();
  if (!exports?.enabled) return null;
  const api = exports.getAPI(1);
  return (await initialized(api)) ? api : null;
}

/** Names a committed file as the Git extension's document, when the extension is on and
 * has exactly this directory open as a repository; `null` otherwise (it is disabled or
 * missing, the workspace is untrusted, or the directory is not a repository it knows,
 * where an enclosing repository would give the wrong contents). */
export async function gitSides(dir: string | null): Promise<((oid: string, file: string) => vscode.Uri | null) | null> {
  if (!dir) return null;
  try {
    const api = await gitApi();
    if (!api) return null;
    const repository = api.getRepository(vscode.Uri.file(dir));
    if (!repository || real(repository.rootUri.fsPath) !== real(dir)) return null;
    return (oid, file) => api.toGitUri(vscode.Uri.file(file), oid);
  } catch {
    return null;
  }
}

/** The Git extension's operations for the repository whose root is exactly `dir`; `null`
 * under the same conditions as `gitSides` (the Git extension must have this directory
 * open itself). */
export async function gitRepository(dir: string | null): Promise<GitRepository | null> {
  if (!dir) return null;
  try {
    const api = await gitApi();
    if (!api) return null;
    const repository = api.getRepository(vscode.Uri.file(dir));
    if (!repository || real(repository.rootUri.fsPath) !== real(dir)) return null;
    return repository;
  } catch {
    return null;
  }
}

/** Whether the Git extension has exactly this directory open as a repository. The GitHub Pull
 * Requests extension only resolves a pull request of a repository VS Code itself has open, so
 * Superwatch hands it a pull request only then. */
export async function gitHasRepository(dir: string | null): Promise<boolean> {
  return (await gitRepository(dir)) !== null;
}
