import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import JSZip from 'jszip';

const created: string[] = [];
const repositoryRoot = path.resolve(import.meta.dirname, '..');
const manifestScript = path.join(repositoryRoot, 'scripts', 'create-source-manifest.mjs');
const packageScript = path.join(repositoryRoot, 'scripts', 'package-source.mjs');
const verifyScript = path.join(repositoryRoot, 'scripts', 'verify-source.mjs');

function run(executable: string, args: string[], cwd: string): string {
  return execFileSync(executable, args, { cwd, encoding: 'utf8', windowsHide: true });
}

interface SourceManifest {
  sourceCommitSha: string;
  gitTreeSha: string;
  fileCount: number;
  totalBytes: number;
  files: Array<{ path: string; bytes: number; sha256: string; gitBlobSha: string }>;
}

async function squashedSourceClone() {
  const fixture = await mkdtemp(path.join(tmpdir(), 'asset-forge-squash-source-'));
  created.push(fixture);
  const original = path.join(fixture, 'original');
  const clone = path.join(fixture, 'clone');
  await mkdir(original);
  run('git', ['init', '--initial-branch=main'], original);
  run('git', ['config', 'user.email', 'test@example.invalid'], original);
  run('git', ['config', 'user.name', 'Source Test'], original);
  run('git', ['config', 'core.autocrlf', 'false'], original);
  await writeFile(path.join(original, '.gitattributes'), 'SOURCE_MANIFEST.json text eol=lf\n');
  await writeFile(path.join(original, 'package.json'), '{"name":"squash-fixture","version":"1.0.0"}\n');
  await writeFile(path.join(original, 'line.txt'), 'before correction\n');
  run('git', ['add', '.'], original);
  run('git', ['commit', '-m', 'base source'], original);
  const baseSha = run('git', ['rev-parse', 'HEAD'], original).trim();
  const baseTreeSha = run('git', ['rev-parse', 'HEAD^{tree}'], original).trim();
  run('git', ['switch', '-c', 'fixture-correction'], original);
  await writeFile(path.join(original, 'line.txt'), 'corrected source\n');
  run('git', ['add', 'line.txt'], original);
  run('git', ['commit', '-m', 'correct source'], original);
  run(process.execPath, [manifestScript], original);
  const manifestBytes = await readFile(path.join(original, 'SOURCE_MANIFEST.json'));
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as SourceManifest;
  const sourceCommitBytes = execFileSync('git', ['cat-file', 'commit', manifest.sourceCommitSha], { cwd: original, windowsHide: true });
  const sourceTreeBytes = execFileSync('git', ['cat-file', 'tree', manifest.gitTreeSha], { cwd: original, windowsHide: true });
  run('git', ['add', 'SOURCE_MANIFEST.json'], original);
  run('git', ['commit', '-m', 'record source manifest'], original);
  const manifestCommitSha = run('git', ['rev-parse', 'HEAD'], original).trim();
  run('git', ['switch', 'main'], original);
  run('git', ['merge', '--squash', 'fixture-correction'], original);
  run('git', ['commit', '-m', 'squashed correction'], original);
  // A transport clone fetches reachable main objects only; local object copying would hide R4.
  run('git', ['clone', '--no-local', '--single-branch', '--branch', 'main', pathToFileURL(original).href, clone], fixture);
  run('git', ['config', 'user.email', 'test@example.invalid'], clone);
  run('git', ['config', 'user.name', 'Source Test'], clone);
  expect(() => run('git', ['cat-file', '-e', manifest.sourceCommitSha + '^{commit}'], clone)).toThrow();
  expect(() => run('git', ['cat-file', '-e', manifest.gitTreeSha + '^{tree}'], clone)).toThrow();
  expect(() => run('git', ['cat-file', '-e', manifestCommitSha + '^{commit}'], clone)).toThrow();
  expect(run('git', ['branch', '-r'], clone)).not.toContain('fixture-correction');
  return { clone, manifest, manifestBytes, baseSha, baseTreeSha, sourceCommitBytes, sourceTreeBytes };
}

afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

it('verifies current content after squash in a fresh main-only transport clone without historical objects', async () => {
  const { clone } = await squashedSourceClone();
  const output = run(process.execPath, [verifyScript], clone);
  expect(output).toContain('exact Git blobs');
  expect(output).toMatch(/source commit [a-f0-9]{40} unavailable/i);
  expect(output).toMatch(/source tree [a-f0-9]{40} unavailable/i);
}, 30_000);

it.each(['commit', 'tree'] as const)('reports independently available historical %s evidence without requiring the other object', async (kind) => {
  const fixture = await squashedSourceClone();
  const objectBytes = kind === 'commit' ? fixture.sourceCommitBytes : fixture.sourceTreeBytes;
  const restoredId = execFileSync('git', ['hash-object', '-t', kind, '-w', '--stdin'], {
    cwd: fixture.clone, input: objectBytes, encoding: 'utf8', windowsHide: true,
  }).trim();
  expect(restoredId).toBe(kind === 'commit' ? fixture.manifest.sourceCommitSha : fixture.manifest.gitTreeSha);
  const unavailableKind = kind === 'commit' ? 'tree' : 'commit';
  const unavailableId = kind === 'commit' ? fixture.manifest.gitTreeSha : fixture.manifest.sourceCommitSha;
  expect(() => run('git', ['cat-file', '-e', unavailableId], fixture.clone)).toThrow();
  const output = run(process.execPath, [verifyScript], fixture.clone);
  expect(output).toContain('exact Git blobs');
  expect(output).toMatch(new RegExp('source ' + kind + ' [a-f0-9]{40} verified', 'i'));
  expect(output).toMatch(new RegExp('source ' + unavailableKind + ' [a-f0-9]{40} unavailable', 'i'));
}, 30_000);

type SquashedFixture = Awaited<ReturnType<typeof squashedSourceClone>>;
const manifestCorruptions: Array<[string, (manifest: SourceManifest, fixture: SquashedFixture) => void]> = [
  ['missing inventory entry', (manifest) => {
    const removed = manifest.files.pop()!;
    manifest.fileCount -= 1;
    manifest.totalBytes -= removed.bytes;
  }],
  ['unsafe path', (manifest) => { manifest.files[0].path = '../outside.txt'; }],
  ['case-colliding duplicate path', (manifest) => { manifest.files[1].path = manifest.files[0].path.toUpperCase(); }],
  ['reordered inventory', (manifest) => { manifest.files.reverse(); }],
  ['changed blob ID', (manifest) => { manifest.files[0].gitBlobSha = '0'.repeat(40); }],
  ['changed byte length', (manifest) => { manifest.files[0].bytes += 1; }],
  ['changed content hash', (manifest) => { manifest.files[0].sha256 = '0'.repeat(64); }],
  ['changed total length', (manifest) => { manifest.totalBytes += 1; }],
  ['available but wrong source commit', (manifest, fixture) => { manifest.sourceCommitSha = fixture.baseSha; }],
  ['available but wrong source tree', (manifest, fixture) => { manifest.gitTreeSha = fixture.baseTreeSha; }],
  ['available non-commit source object', (manifest) => { manifest.sourceCommitSha = manifest.files[0].gitBlobSha; }],
  ['available non-tree source object', (manifest) => { manifest.gitTreeSha = manifest.files[0].gitBlobSha; }],
];

it.each(manifestCorruptions)('rejects committed %s after squash despite missing historical provenance', async (_label, corrupt) => {
  const fixture = await squashedSourceClone();
  const manifest = structuredClone(fixture.manifest);
  corrupt(manifest, fixture);
  await writeFile(path.join(fixture.clone, 'SOURCE_MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
  run('git', ['add', 'SOURCE_MANIFEST.json'], fixture.clone);
  run('git', ['commit', '-m', 'fixture tampered manifest'], fixture.clone);
  // Commit the attack so that equality with the committed manifest alone cannot reject it.
  expect(() => run(process.execPath, [verifyScript], fixture.clone)).toThrow();
}, 30_000);

it('rejects an uncommitted manifest change after squash despite missing historical provenance', async () => {
  const { clone, manifestBytes } = await squashedSourceClone();
  await writeFile(path.join(clone, 'SOURCE_MANIFEST.json'), Buffer.concat([manifestBytes, Buffer.from('\n')]));
  expect(() => run(process.execPath, [verifyScript], clone)).toThrow();
}, 30_000);

it.each(['changed source bytes', 'extra source file'])('rejects committed %s after squash despite missing historical provenance', async (corruption) => {
  const { clone } = await squashedSourceClone();
  const file = corruption === 'changed source bytes' ? 'line.txt' : 'unexpected.txt';
  await writeFile(path.join(clone, file), 'actual corruption\n');
  run('git', ['add', file], clone);
  run('git', ['commit', '-m', 'fixture tampered source'], clone);
  expect(() => run(process.execPath, [verifyScript], clone)).toThrow();
}, 30_000);

it.each([true, false])('uses committed Git blob bytes after manifest checkout with autocrlf=%s', async (autocrlf) => {
  const root = await mkdtemp(path.join(tmpdir(), 'asset-forge-git-source-'));
  created.push(root);
  run('git', ['init'], root);
  run('git', ['config', 'user.email', 'test@example.invalid'], root);
  run('git', ['config', 'user.name', 'Source Test'], root);
  run('git', ['config', 'core.autocrlf', String(autocrlf)], root);
  const attributes = await readFile(path.join(repositoryRoot, '.gitattributes'), 'utf8');
  await writeFile(path.join(root, '.gitattributes'), attributes + '\n*.txt text eol=crlf\n');
  await writeFile(path.join(root, 'line.txt'), 'alpha\nbeta\n');
  await writeFile(path.join(root, 'package.json'), '{"name":"line-ending-fixture","version":"1.0.0"}\n');
  run('git', ['add', '.'], root);
  run('git', ['commit', '-m', 'fixture'], root);
  run('git', ['add', '--renormalize', 'line.txt'], root);
  run('git', ['commit', '--allow-empty', '-m', 'normalize fixture'], root);
  await rm(path.join(root, 'line.txt'));
  run('git', ['checkout-index', '--force', '--', 'line.txt'], root);
  const checkoutBytes = await readFile(path.join(root, 'line.txt'));
  const blobBytes = Buffer.from(execFileSync('git', ['cat-file', 'blob', 'HEAD:line.txt'], { cwd: root, windowsHide: true }));
  expect(checkoutBytes.equals(blobBytes)).toBe(false);
  expect(checkoutBytes.toString('utf8')).toContain('\r\n');
  expect(blobBytes.toString('utf8')).toBe('alpha\nbeta\n');

  run(process.execPath, [manifestScript], root);
  const manifest = JSON.parse(await readFile(path.join(root, 'SOURCE_MANIFEST.json'), 'utf8')) as {
    schemaVersion: number;
    files: Array<{ path: string; bytes: number; sha256: string; gitBlobSha: string }>;
  };
  const line = manifest.files.find((entry) => entry.path === 'line.txt')!;
  expect(manifest.schemaVersion).toBe(2);
  expect(line.bytes).toBe(blobBytes.byteLength);
  expect(line.sha256).toBe(createHash('sha256').update(blobBytes).digest('hex'));
  expect(line.gitBlobSha).toBe(run('git', ['rev-parse', 'HEAD:line.txt'], root).trim());

  run('git', ['add', 'SOURCE_MANIFEST.json'], root);
  run('git', ['commit', '-m', 'manifest'], root);
  const committedManifestBytes = Buffer.from(execFileSync('git', ['cat-file', 'blob', 'HEAD:SOURCE_MANIFEST.json'], { cwd: root, windowsHide: true }));
  await rm(path.join(root, 'SOURCE_MANIFEST.json'));
  run('git', ['checkout-index', '--force', '--', 'SOURCE_MANIFEST.json'], root);
  const checkedOutManifestBytes = await readFile(path.join(root, 'SOURCE_MANIFEST.json'));
  expect(checkedOutManifestBytes.equals(committedManifestBytes)).toBe(true);
  expect(checkedOutManifestBytes.toString('utf8')).not.toContain('\r\n');
  const normalHistoryOutput = run(process.execPath, [verifyScript], root);
  expect(normalHistoryOutput).toContain('exact Git blobs');
  expect(normalHistoryOutput).toMatch(/source commit [a-f0-9]{40} verified/i);
  expect(normalHistoryOutput).toMatch(/source tree [a-f0-9]{40} verified/i);
  const tamperedManifest = structuredClone(manifest);
  tamperedManifest.files.find((entry) => entry.path === 'line.txt')!.sha256 = '0'.repeat(64);
  await writeFile(path.join(root, 'SOURCE_MANIFEST.json'), JSON.stringify(tamperedManifest, null, 2) + '\n');
  expect(() => run(process.execPath, [verifyScript], root)).toThrow();
  await writeFile(path.join(root, 'SOURCE_MANIFEST.json'), committedManifestBytes);
  run(process.execPath, [packageScript], root);
  const archive = await readFile(path.join(root, 'artifacts', 'line-ending-fixture-source-v1.0.0.zip'));
  const zip = await JSZip.loadAsync(archive);
  const packaged = await zip.file('line-ending-fixture/line.txt')!.async('nodebuffer');
  expect(packaged.equals(blobBytes)).toBe(true);
  expect(packaged.equals(checkoutBytes)).toBe(false);
  expect((await zip.file('line-ending-fixture/SOURCE_MANIFEST.json')!.async('nodebuffer')).equals(committedManifestBytes)).toBe(true);
  const extracted = await mkdtemp(path.join(tmpdir(), 'asset-forge-gitfree-source-'));
  created.push(extracted);
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const relative = entry.name.slice('line-ending-fixture/'.length);
    await mkdir(path.dirname(path.join(extracted, relative)), { recursive: true });
    await writeFile(path.join(extracted, relative), await entry.async('nodebuffer'));
  }
  expect(run(process.execPath, [verifyScript], extracted)).toContain('without Git or dependencies');
  await writeFile(path.join(extracted, 'SOURCE_MANIFEST.json'), JSON.stringify(tamperedManifest, null, 2) + '\n');
  expect(() => run(process.execPath, [verifyScript], extracted)).toThrow();
  await writeFile(path.join(extracted, 'SOURCE_MANIFEST.json'), committedManifestBytes);
  await writeFile(path.join(extracted, 'line.txt'), 'tampered\n');
  expect(() => run(process.execPath, [verifyScript], extracted)).toThrow();
  await writeFile(path.join(root, 'package.json'), '{"name":"uncommitted-name","version":"99.0.0"}\n');
  run(process.execPath, [packageScript], root);
  expect((await readFile(path.join(root, 'artifacts', 'line-ending-fixture-source-v1.0.0.zip'))).equals(archive)).toBe(true);
}, 30_000);
