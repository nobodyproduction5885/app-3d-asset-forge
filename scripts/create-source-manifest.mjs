import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {
  EXCLUDED_DIRECTORIES, EXCLUDED_FILES, MANIFEST_NAME,
  isExcluded, listTree, readBlob, repositoryRoot, resolveCommitAndTree, unexpectedUntracked
} from './git-source.mjs';

const root = repositoryRoot(process.cwd());
const untracked = unexpectedUntracked(root);
if (untracked.length) console.warn('Unexpected untracked non-generated files (not packaged):\n' + untracked.join('\n'));
const { commitSha, treeSha } = resolveCommitAndTree(root, 'HEAD');
const files = listTree(root, treeSha).filter((entry) => !isExcluded(entry.path)).map((entry) => {
  const bytes = readBlob(root, entry.objectId);
  return { path: entry.path, gitBlobSha: entry.objectId, bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
});
const packageJson = JSON.parse(readBlob(root, treeSha + ':package.json').toString('utf8'));
const manifest = {
  schemaVersion: 2,
  project: String(packageJson.name ?? 'app-3d-asset-forge'),
  version: String(packageJson.version ?? '0.0.0'),
  algorithm: 'sha256',
  byteAuthority: 'git-blob-object',
  selectedTreeish: 'HEAD',
  sourceCommitSha: commitSha,
  gitTreeSha: treeSha,
  excludes: { directories: [...EXCLUDED_DIRECTORIES], files: [MANIFEST_NAME, ...EXCLUDED_FILES].sort() },
  fileCount: files.length,
  totalBytes: files.reduce((total, file) => total + file.bytes, 0),
  files
};
await writeFile(path.join(root, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');
console.log('Created ' + MANIFEST_NAME + ' from Git tree ' + treeSha + ' for ' + files.length + ' blobs (' + manifest.totalBytes + ' bytes).');
