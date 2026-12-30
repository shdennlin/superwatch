// Content hashes for every file plus size/mtime for files under .git, so a rewrite
// with identical bytes (e.g. an index refresh) is still detected.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

export function manifest(root) {
  const out = {};
  const visit = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(full)}`;
      else if (st.isDirectory()) visit(full);
      else {
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
        out[rel] = rel.split(path.sep).includes('.git') || rel.endsWith('.git') ? `${hash}:${st.size}:${st.mtimeMs}` : hash;
      }
    }
  };
  visit(root);
  return out;
}

export function diff(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => before[k] !== after[k]).sort();
}
