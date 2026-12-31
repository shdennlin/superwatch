// Inspect a private VSIX: exact file set, target, private manifest and one matching
// native binary. Writes <vsix>.files.json (paths, sizes, SHA-256) beside it.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { binaryFormat, formats, targets } from './native-targets.mjs';
import { readZip } from './zip.mjs';

export function checkPackage(file, target) {
  if (!targets[target]) throw new Error(`Unsupported target ${target}`);
  const zip = readZip(readFileSync(file));
  const problems = [];
  const allowed = (name) => name === '[Content_Types].xml' || name === 'extension.vsixmanifest'
    || name === 'extension/package.json' || /^extension\/readme\.md$/i.test(name)
    || /^extension\/(license(\.txt)?|third_party_notices\.md)$/i.test(name)
    || /^extension\/out\/[\w/.-]+\.js$/.test(name)
    || name === 'extension/media/main.js' || name === 'extension/media/styles.css'
    || /^extension\/assets\/(icon\.png|activity\.svg|tab-(dark|light)\.svg)$/.test(name)
    || name === `extension/native-bin/${target}/superwatch.node`;
  for (const name of zip.names) {
    if (name.endsWith('/')) continue;
    if (!allowed(name)) problems.push(`unexpected file ${name}`);
    if (/\.map$|\.envrc|\.git\/|node_modules|tests?\/|fixtures|docs\/|native\/|Cargo|\.env$|secret|credential/i.test(name)) {
      problems.push(`forbidden content ${name}`);
    }
  }
  const binaries = zip.names.filter((n) => n.endsWith('superwatch.node'));
  if (binaries.length !== 1 || binaries[0] !== `extension/native-bin/${target}/superwatch.node`) {
    problems.push(`expected exactly native-bin/${target}/superwatch.node, found ${JSON.stringify(binaries)}`);
  } else {
    const format = binaryFormat(zip.read(binaries[0]));
    if (format.kind !== formats[target].kind || format.cpu !== formats[target].cpu) {
      problems.push(`binary is ${format.kind}/${format.cpu}, expected ${formats[target].kind}/${formats[target].cpu}`);
    }
  }
  for (const required of ['extension/package.json', 'extension/out/extension.js', 'extension/media/main.js', 'extension/media/styles.css']) {
    if (!zip.names.includes(required)) problems.push(`missing ${required}`);
  }
  for (const [required, pattern] of [['LICENSE', /^extension\/license(\.txt)?$/i], ['THIRD_PARTY_NOTICES.md', /^extension\/third_party_notices\.md$/i]]) {
    if (!zip.names.some((n) => pattern.test(n))) problems.push(`missing ${required}`);
  }
  // The details page loads images over https only, and nothing beside the README is
  // packaged, so every link and image in it has to be absolute.
  const readme = zip.names.find((n) => /^extension\/readme\.md$/i.test(n));
  if (!readme) problems.push('missing README.md');
  else {
    const text = zip.read(readme).toString('utf8');
    for (const [, target] of text.matchAll(/(?:\]\(|\b(?:src|srcset|href)=["'])([^)"'\s]+)/g)) {
      if (!/^(https:\/\/|mailto:|#)/.test(target)) problems.push(`relative link in README: ${target}`);
    }
  }
  const manifest = JSON.parse(zip.read('extension/package.json').toString('utf8'));
  if (manifest.private !== true) problems.push('package.json is not private');
  if (manifest.scripts) problems.push('package.json keeps scripts (none are needed at runtime)');
  if (manifest.devDependencies) problems.push('package.json keeps devDependencies');
  if (manifest.main !== './out/extension.js') problems.push(`unexpected main ${manifest.main}`);
  const vsixManifest = zip.read('extension.vsixmanifest').toString('utf8');
  if (!vsixManifest.includes(`TargetPlatform="${target}"`)) problems.push(`vsixmanifest does not target ${target}`);
  const files = zip.names.filter((n) => !n.endsWith('/')).sort().map((name) => {
    const bytes = zip.read(name);
    return { path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  return { problems, files, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, target] = process.argv.slice(2);
  const result = checkPackage(file, target);
  writeFileSync(`${file}.files.json`, `${JSON.stringify({ target, sha256: result.sha256, files: result.files }, null, 2)}\n`);
  if (result.problems.length) {
    console.error(`check-package: ${file}\n  ${result.problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-package: OK ${file} (${result.files.length} files, sha256 ${result.sha256})`);
}
