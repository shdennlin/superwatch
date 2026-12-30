/** Per-repository comparison policy: the integration base.
 * Stored per canonical root and full occurrence path in extension-managed workspace
 * state, separate from page definitions, and never written into monitored
 * repositories. Linked worktrees inherit their repository's policy because policies
 * are keyed by occurrence path, not checkout. */
import type { Policy } from './backend/contracts';

export const DEFAULT_POLICY: { readonly base: string } = { base: 'origin/develop' };

export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export interface Override {
  base?: string;
}

type Stored = Record<string, Override>;

/** Git ref-name rules relevant to user input; returns a reason or `undefined`. */
export function validateRef(value: string): string | undefined {
  if (value.trim() === '' || value !== value.trim()) return 'must be a nonempty name without surrounding spaces';
  if (value === '@') return "'@' is not a branch or ref name";
  if (/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(value)) return 'contains a character Git does not allow in ref names';
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return "contains '..', '@{' or '//'";
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) {
    return "must not start with '-' or '/' or end with '/' or '.'";
  }
  if (value.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))) {
    return "path components must not start with '.' or end with '.lock'";
  }
  return undefined;
}

function validPath(path: string): boolean {
  return path === '.' || (path !== '' && !path.startsWith('/') && !path.includes('\\')
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
}

export class RepositorySettings {
  constructor(private readonly store: StateStore) {}

  private key(root: string): string {
    return `superwatch.policies:${root}`;
  }

  /** Stored overrides, keeping only known fields (older versions also stored an
   * expected branch, which no longer exists). */
  private read(root: string): Stored {
    const stored = this.store.get<Record<string, { base?: unknown }>>(this.key(root)) ?? {};
    const out: Stored = {};
    for (const [path, value] of Object.entries(stored)) {
      if (typeof value?.base === 'string') out[path] = { base: value.base };
    }
    return out;
  }

  get(root: string, relativePath: string): { base: string } {
    return { base: this.read(root)[relativePath]?.base ?? DEFAULT_POLICY.base };
  }

  async set(root: string, relativePath: string, change: Override): Promise<void> {
    if (!validPath(relativePath)) throw new Error(`invalid occurrence path ${relativePath}`);
    if (change.base !== undefined) {
      const reason = validateRef(change.base);
      if (reason) throw new Error(`base ${JSON.stringify(change.base)} ${reason}`);
    }
    const stored = this.read(root);
    const merged: Override = { ...stored[relativePath], ...(change.base !== undefined ? { base: change.base } : {}) };
    if (merged.base === DEFAULT_POLICY.base) delete merged.base;
    const next: Stored = { ...stored };
    if (merged.base === undefined) delete next[relativePath];
    else next[relativePath] = merged;
    await this.store.update(this.key(root), Object.keys(next).length ? next : undefined);
  }

  async clear(root: string, relativePath: string): Promise<void> {
    const next = { ...this.read(root) };
    delete next[relativePath];
    await this.store.update(this.key(root), Object.keys(next).length ? next : undefined);
  }

  /** Explicit policies for overridden occurrences; the engine defaults the rest. */
  policies(root: string): Policy[] {
    return Object.keys(this.read(root)).sort().map((relativePath) => ({
      relativePath,
      ...this.get(root, relativePath),
    }));
  }
}
