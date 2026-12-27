import { spawnSync } from 'node:child_process';
import path from 'node:path';

export const MANIFEST_NAME = 'SOURCE_MANIFEST.json';
export const EXCLUDED_DIRECTORIES = Object.freeze(['.git', '.npm-cache', '.tmp', 'artifacts', 'coverage', 'dist', 'gen', 'node_modules', 'playwright-report', 'target', 'test-results']);
export const EXCLUDED_FILES = Object.freeze(['.DS_Store', 'Thumbs.db']);

export function runGit(root, args, encoding = 'utf8') {
  const result = spawnSync('git', args, { cwd: root, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + Buffer.from(result.stderr || []).toString('utf8').trim());
  return result.stdout;
}

export function repositoryRoot(cwd) {
  return path.resolve(String(runGit(cwd, ['rev-parse', '--show-toplevel'])).trim());
}

export function resolveCommitAndTree(root, treeish = 'HEAD') {
  const commitSha = String(runGit(root, ['rev-parse', '--verify', treeish + '^{commit}'])).trim().toLowerCase();
  const treeSha = String(runGit(root, ['rev-parse', '--verify', treeish + '^{tree}'])).trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(commitSha) || !/^[a-f0-9]{40}$/.test(treeSha)) throw new Error('Git did not resolve an exact commit and tree.');
  return { commitSha, treeSha };
}

export function listTree(root, treeSha) {
  const output = Buffer.from(runGit(root, ['ls-tree', '-r', '-z', '--full-tree', treeSha], 'buffer'));
  const entries = [];
  for (const record of output.toString('utf8').split('\0')) {
    if (!record) continue;
    const [header, filePath] = record.split('\t');
    const [mode, type, objectId] = header.split(' ');
    if (!filePath || type !== 'blob') continue;
    entries.push({ mode, type, objectId: objectId.toLowerCase(), path: filePath });
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

export function readBlob(root, objectId) {
  return Buffer.from(runGit(root, ['cat-file', 'blob', objectId], 'buffer'));
}

export function isExcluded(filePath, excludeManifest = true) {
  const segments = filePath.split('/');
  return (excludeManifest && filePath === MANIFEST_NAME)
    || EXCLUDED_FILES.includes(segments.at(-1))
    || segments.slice(0, -1).some((segment) => EXCLUDED_DIRECTORIES.includes(segment));
}

export function unexpectedUntracked(root) {
  const output = Buffer.from(runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], 'buffer')).toString('utf8');
  const paths = [];
  for (const record of output.split('\0')) {
    if (!record || !record.startsWith('?? ')) continue;
    const filePath = record.slice(3).replaceAll('\\', '/');
    if (!isExcluded(filePath, false)) paths.push(filePath);
  }
  return paths.sort();
}

export function assertTrackedSourceClean(root) {
  const output = Buffer.from(runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], 'buffer')).toString('utf8');
  const changed = output.split('\0').filter(Boolean).map((record) => record.slice(3).replaceAll('\\', '/')).filter((filePath) => filePath !== MANIFEST_NAME);
  if (changed.length) throw new Error('Commit source/test/documentation changes before manifest generation: ' + changed.join(', '));
}
