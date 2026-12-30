/** Portable page definitions: export, validated import, preview and transactional
 * apply. The format holds only custom page definitions — never runtime IDs, scroll,
 * generations, snapshots, absolute paths, remote URLs or credentials. */
import type { Snapshot } from '../backend/contracts';
import { MAX_PAGES, reducePages, resolveSelector, type SavedPage, type SavedViews, type Selector } from './model';
import { list, PageDataError, record, savedPage } from './validate';

export const FORMAT = 'superwatch-pages';
export const MAX_IMPORT_BYTES = 1024 * 1024;
export const MAX_IMPORT_PAGES = 100;

export type PageDocument = { format: typeof FORMAT; version: 1; pages: SavedPage[] };

export class TransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferError';
  }
}

export function exportDocument(views: SavedViews): PageDocument {
  return {
    format: FORMAT,
    version: 1,
    pages: views.pages.map((page, i) => ({
      id: `exported-page-${i + 1}`,
      name: page.name,
      layout: page.layout,
      sources: page.sources.map((s) => ({ repo: s.repo, worktree: s.worktree })),
      sections: { ...page.sections },
      mode: page.mode,
      recentCount: page.recentCount,
      pointerRadius: page.pointerRadius,
      pinned: page.pinned,
    })),
  };
}

/** Validate a complete document; throws before anything is applied. */
export function parseImport(bytes: Uint8Array): PageDocument {
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new TransferError('The file is larger than 1 MiB.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new TransferError('The file is not valid UTF-8 text.');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new TransferError(`The file is not valid JSON: ${(error as Error).message}`);
  }
  try {
    if (typeof value === 'object' && value !== null && 'version' in value && (value as { version: unknown }).version !== 1) {
      throw new TransferError(`This file uses format version ${String((value as { version: unknown }).version)}; a migration is required.`);
    }
    const obj = record(value, 'document', ['format', 'version', 'pages']);
    if (obj.format !== FORMAT) throw new PageDataError('document.format', `must be "${FORMAT}"`);
    const pages = list(obj.pages, 'document.pages', MAX_IMPORT_PAGES, savedPage);
    const ids = new Set<string>();
    pages.forEach((p, i) => {
      if (ids.has(p.id)) throw new PageDataError(`document.pages[${i}].id`, 'duplicate page ID');
      ids.add(p.id);
    });
    return { format: FORMAT, version: 1, pages };
  } catch (error) {
    if (error instanceof TransferError) throw error;
    if (error instanceof PageDataError) {
      const reason = /must have at most (\d+)/.exec(error.message);
      throw new TransferError(reason ? `${error.message} (limit ${reason[1]})` : error.message);
    }
    throw error;
  }
}

export const selectorKey = (s: Selector) => `${s.repo}\u0000${s.worktree ?? ''}`;

export type ImportPreview = {
  pages: { name: string; layout: SavedPage['layout']; sources: number }[];
  /** Distinct sources that do not resolve against the current snapshot. */
  unresolved: { selector: Selector; pages: string[] }[];
};

export function previewImport(document: PageDocument, _views: SavedViews, snapshot: Snapshot | null): ImportPreview {
  const unresolved = new Map<string, { selector: Selector; pages: string[] }>();
  for (const page of document.pages) {
    for (const selector of page.sources) {
      if (resolveSelector(snapshot, selector)) continue;
      const key = selectorKey(selector);
      const entry = unresolved.get(key) ?? { selector, pages: [] };
      if (!entry.pages.includes(page.name)) entry.pages.push(page.name);
      unresolved.set(key, entry);
    }
  }
  return {
    pages: document.pages.map((p) => ({ name: p.name, layout: p.layout, sources: p.sources.length })),
    unresolved: [...unresolved.values()],
  };
}

/** Pure, all-or-nothing: returns the new views; the input is never mutated. Mapped
 * selectors are rewritten; unmapped unresolved sources are kept (shown unavailable). */
export function applyImport(views: SavedViews, document: PageDocument, mappings: ReadonlyMap<string, Selector>,
  newId: () => string): SavedViews {
  // All or nothing: never apply part of a document or exceed the stored-page limit.
  if (views.pages.length + document.pages.length > MAX_PAGES) {
    throw new TransferError(`This superproject has ${views.pages.length} custom pages; importing ${document.pages.length} more `
      + `would exceed the limit of ${MAX_PAGES}.`);
  }
  let next = views;
  for (const page of document.pages) {
    const { id: _documentId, ...definition } = page;
    const sources = definition.sources.map((s) => mappings.get(selectorKey(s)) ?? s);
    next = reducePages(next, { type: 'addPage', id: newId(), page: { ...definition, sources } }, { snapshot: null });
  }
  if (next.pages.length !== views.pages.length + document.pages.length) {
    throw new TransferError('Some pages could not be added; nothing was imported.');
  }
  return next;
}
