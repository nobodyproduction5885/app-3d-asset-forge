import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { MANIFEST_NAME, isExcluded, listTree, readBlob, repositoryRoot, resolveCommitAndTree, runGit } from './git-source.mjs';

// Verification is read-only, including in partial/promisor clones. Missing
// provenance must not cause Git to fetch objects implicitly.
process.env.GIT_NO_LAZY_FETCH = '1';

let root;
let gitAvailable = true;
try { root = repositoryRoot(process.cwd()); }
catch { root = path.resolve(process.cwd()); gitAvailable = false; }
const manifestBytes = await readFile(path.join(root, MANIFEST_NAME));
const manifest = JSON.parse(manifestBytes.toString('utf8'));
if (manifest.schemaVersion !== 2 || manifest.algorithm !== 'sha256' || manifest.byteAuthority !== 'git-blob-object'
  || !/^[a-f0-9]{40}$/.test(manifest.sourceCommitSha) || !/^[a-f0-9]{40}$/.test(manifest.gitTreeSha) || !Array.isArray(manifest.files)) {
  throw new Error(MANIFEST_NAME + ' has an unsupported contract.');
}
const manifestPaths = new Set();
if (!Number.isSafeInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length
  || !Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes < 0) throw new Error('Invalid manifest inventory totals.');
for (const [index, item] of manifest.files.entries()) {
  if (!item || typeof item.path !== 'string' || /\\|:|^\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(item.path)
    || item.path.split('/').some((part) => !part) || isExcluded(item.path) || manifestPaths.has(item.path.toLowerCase())) throw new Error('Unsafe or duplicate manifest path.');
  if (index > 0 && manifest.files[index - 1].path.localeCompare(item.path) >= 0) throw new Error('Manifest paths must be deterministically ordered.');
  if (!/^[a-f0-9]{40}$/.test(item.gitBlobSha) || !/^[a-f0-9]{64}$/.test(item.sha256)
    || !Number.isSafeInteger(item.bytes) || item.bytes < 0) throw new Error('Invalid manifest blob identity, length or hash.');
  manifestPaths.add(item.path.toLowerCase());
}
if (!gitAvailable) {
  const seen = manifestPaths;
  let total = 0;
  for (const item of manifest.files) {
    const filePath = path.join(root, item.path);
    if (!(await lstat(filePath)).isFile()) throw new Error('Manifest source must be a regular file: ' + item.path);
    const bytes = await readFile(filePath);
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (bytes.length !== item.bytes || createHash('sha256').update(bytes).digest('hex') !== item.sha256 || blob !== item.gitBlobSha) throw new Error('Extracted source bytes differ: ' + item.path);
    total += bytes.length;
  }
  const inventory = [];
  async function walk(relative = '') {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) throw new Error('Extracted source contains a symbolic link: ' + name);
      if (entry.isDirectory()) { if (!isExcluded(name + '/placeholder')) await walk(name); }
      else if (!isExcluded(name)) inventory.push(name);
    }
  }
  await walk();
  if (total !== manifest.totalBytes || seen.size !== manifest.fileCount || inventory.length !== seen.size
    || inventory.some((name) => !seen.has(name.toLowerCase()))) throw new Error('Extracted source inventory differs from manifest.');
  console.log('Verified ' + seen.size + ' extracted files without Git or dependencies against recorded blob hashes; commit/tree attestations are not independently verified in Git-free mode.');
  process.exit(0);
}
// Current-content authority is the available selected HEAD, not an
// intermediate commit that a squash or shallow transport may not retain.
const head = resolveCommitAndTree(root, 'HEAD');
const headEntries = listTree(root, head.treeSha);
const expected = headEntries.filter((entry) => !isExcluded(entry.path));
if (expected.length !== manifest.fileCount || manifest.files.length !== manifest.fileCount) throw new Error('Manifest file count differs from the selected Git tree.');
let totalBytes = 0;
for (let index = 0; index < expected.length; index += 1) {
  const entry = expected[index];
  const item = manifest.files[index];
  if (item.path !== entry.path || item.gitBlobSha !== entry.objectId) throw new Error('Manifest path/blob inventory differs at index ' + index + '.');
  const bytes = readBlob(root, entry.objectId);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (item.bytes !== bytes.byteLength || item.sha256 !== sha256) throw new Error('Manifest bytes/hash differ for ' + entry.path + '.');
  totalBytes += bytes.byteLength;
}
if (totalBytes !== manifest.totalBytes) throw new Error('Manifest totalBytes is invalid.');
const manifestEntry = headEntries.find((entry) => entry.path === MANIFEST_NAME);
if (!manifestEntry || !readBlob(root, manifestEntry.objectId).equals(manifestBytes)) throw new Error('Working manifest bytes do not equal the committed Git blob.');

function historicalObjectAvailable(objectId, expectedType) {
  const result = spawnSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
    cwd: root, input: objectId + '\n', encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Historical object probe failed: ' + result.stderr.trim());
  const response = result.stdout.trim();
  if (response === objectId + ' missing') return false;
  if (response !== expectedType) throw new Error('Historical object ' + objectId + ' must be a ' + expectedType + '.');
  return true;
}

function historicalTreeAvailable(treeSha) {
  const pending = [treeSha];
  const checked = new Set();
  while (pending.length) {
    const tree = pending.pop();
    if (checked.has(tree)) continue;
    checked.add(tree);
    if (!historicalObjectAvailable(tree, 'tree')) return false;
    // Probe descendants explicitly: a missing nested historical tree is
    // unavailable provenance, whereas malformed objects/Git errors fail.
    const entries = String(runGit(root, ['ls-tree', '-z', tree])).split('\0').filter(Boolean);
    for (const entry of entries) {
      const header = entry.split('\t')[0].split(' ');
      if (header[1] === 'tree') pending.push(header[2]);
    }
  }
  return true;
}

const commitAvailable = historicalObjectAvailable(manifest.sourceCommitSha, 'commit');
if (commitAvailable) {
  const commit = String(runGit(root, ['cat-file', 'commit', manifest.sourceCommitSha]));
  const tree = commit.match(/^tree ([a-f0-9]{40})\n/);
  if (!tree || tree[1] !== manifest.gitTreeSha) throw new Error('Manifest Git tree does not belong to its recorded source commit.');
}
const treeAvailable = historicalTreeAvailable(manifest.gitTreeSha);
if (treeAvailable) {
  const recordedEntries = listTree(root, manifest.gitTreeSha).filter((entry) => !isExcluded(entry.path));
  if (JSON.stringify(recordedEntries) !== JSON.stringify(expected)) throw new Error('Historical source tree differs from the selected HEAD inventory outside ' + MANIFEST_NAME + '.');
}
console.log('Verified ' + expected.length + ' exact Git blobs (' + totalBytes + ' bytes) and committed manifest from selected HEAD tree ' + head.treeSha + '.');
console.log('Historical provenance: source commit ' + manifest.sourceCommitSha + ' ' + (commitAvailable ? 'verified' : 'unavailable')
  + '; source tree ' + manifest.gitTreeSha + ' ' + (treeAvailable ? 'verified' : 'unavailable') + '.');
