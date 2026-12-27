import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const workspaceRoot = process.cwd();
const verifierPath = path.join(workspaceRoot, 'scripts', 'verify-source-tree-equivalence.mjs');
const excludedDirectories = [
  '.git',
  '.npm-cache',
  '.tmp',
  'artifacts',
  'coverage',
  'dist',
  'gen',
  'node_modules',
  'playwright-report',
  'target',
  'test-results',
];
const excludedFiles = ['.DS_Store', 'SOURCE_MANIFEST.json', 'Thumbs.db'];

type SourceManifest = {
  schemaVersion: number;
  project: string;
  version: string;
  algorithm: string;
  byteAuthority: string;
  selectedTreeish: string;
  sourceCommitSha: string;
  gitTreeSha: string;
  excludes: { directories: string[]; files: string[] };
  fileCount: number;
  totalBytes: number;
  files: Array<{ path: string; gitBlobSha: string; bytes: number; sha256: string }>;
};

type Fixture = {
  repositoryRoot: string;
  committedTree: string;
  manifest: SourceManifest;
  sourceFiles: Map<string, Buffer>;
};

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function git(repositoryRoot: string, args: string[]) {
  return execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8' }).trim();
}

function createManifest(repositoryRoot: string, sourceFiles: Map<string, Buffer>, sourceCommitSha: string, gitTreeSha: string): SourceManifest {
  const files = [...sourceFiles.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([filePath, bytes]) => ({
      path: filePath,
      gitBlobSha: git(repositoryRoot, ['rev-parse', sourceCommitSha + ':' + filePath]),
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
    }));
  return {
    schemaVersion: 2,
    project: 'fixture-project',
    version: '1.0.0',
    algorithm: 'sha256',
    byteAuthority: 'git-blob-object',
    selectedTreeish: 'HEAD',
    sourceCommitSha,
    gitTreeSha,
    excludes: { directories: excludedDirectories, files: excludedFiles },
    fileCount: files.length,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
    files,
  };
}

async function createFixture(temporaryDirectory: string): Promise<Fixture> {
  const repositoryRoot = path.join(temporaryDirectory, 'repository');
  await mkdir(repositoryRoot);
  git(repositoryRoot, ['init', '--quiet']);
  git(repositoryRoot, ['config', 'user.name', 'Asset Forge Test']);
  git(repositoryRoot, ['config', 'user.email', 'asset-forge-test@example.invalid']);
  git(repositoryRoot, ['config', 'core.autocrlf', 'false']);

  const sourceFiles = new Map<string, Buffer>([
    ['README.md', Buffer.from('# Fixture\n', 'utf8')],
    ['package.json', Buffer.from('{"name":"fixture-project"}\n', 'utf8')],
  ]);
  for (const [filePath, bytes] of sourceFiles) {
    await writeFile(path.join(repositoryRoot, filePath), bytes);
  }
  git(repositoryRoot, ['add', '.']);
  git(repositoryRoot, ['commit', '--quiet', '-m', 'source']);
  const sourceCommitSha = git(repositoryRoot, ['rev-parse', 'HEAD']);
  const sourceTreeSha = git(repositoryRoot, ['rev-parse', 'HEAD^{tree}']);
  const manifest = createManifest(repositoryRoot, sourceFiles, sourceCommitSha, sourceTreeSha);
  await writeFile(
    path.join(repositoryRoot, 'SOURCE_MANIFEST.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  git(repositoryRoot, ['add', 'SOURCE_MANIFEST.json']);
  git(repositoryRoot, ['commit', '--quiet', '-m', 'manifest']);
  return {
    repositoryRoot,
    committedTree: git(repositoryRoot, ['rev-parse', 'HEAD^{tree}']),
    manifest,
    sourceFiles,
  };
}

async function writeFixtureZip(
  temporaryDirectory: string,
  fixture: Fixture,
  options: {
    manifest?: SourceManifest;
    includedFiles?: string[];
    duplicateCaseVariant?: boolean;
  } = {},
) {
  const manifest = options.manifest ?? fixture.manifest;
  const includedFiles = options.includedFiles ?? [...fixture.sourceFiles.keys()];
  const zip = new JSZip();
  for (const filePath of includedFiles) {
    zip.file(`fixture-project/${filePath}`, fixture.sourceFiles.get(filePath)!);
  }
  if (options.duplicateCaseVariant) {
    zip.file('fixture-project/PACKAGE.JSON', fixture.sourceFiles.get('package.json')!);
  }
  zip.file('fixture-project/SOURCE_MANIFEST.json', `${JSON.stringify(manifest, null, 2)}\n`);
  const zipPath = path.join(temporaryDirectory, `source-${randomUUID()}.zip`);
  await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  return zipPath;
}

async function writeAttestations(directory: string, requestTree: string, resultTree: string) {
  const requestPath = path.join(directory, `request-${randomUUID()}.json`);
  const resultPath = path.join(directory, `result-${randomUUID()}.json`);
  await writeFile(requestPath, JSON.stringify({
    externalSourceAttestation: {
      verificationScope: 'external',
      externalSourceTreeAttestation: requestTree,
    },
  }));
  await writeFile(resultPath, JSON.stringify({
    identity: {
      sourceAttestation: {
        verificationScope: 'external',
        externalSourceTreeAttestation: resultTree,
      },
    },
  }));
  return { requestPath, resultPath };
}

function runVerifier(
  fixture: Fixture,
  zipPath: string,
  attestations?: { requestPath: string; resultPath: string },
) {
  const arguments_ = [verifierPath, '--zip', zipPath, '--tree', 'HEAD'];
  if (attestations) {
    arguments_.push('--request', attestations.requestPath, '--result', attestations.resultPath);
  }
  const execution = spawnSync(
    process.execPath,
    arguments_,
    { cwd: fixture.repositoryRoot, encoding: 'utf8', windowsHide: true },
  );
  return {
    status: execution.status,
    stderr: execution.stderr,
    result: JSON.parse(execution.stdout) as {
      committedTree: string | null;
      manifestCoveredFileCount: number;
      matchingFiles: number;
      missingFiles: string[];
      extraFiles: string[];
      mismatchedFiles: Array<{
        path?: string | null;
        reason: string;
        detail?: string;
        expectedTree?: string;
        actualTree?: string;
      }>;
      retainedRequestSourceTreeAttestation: string | null;
      retainedResultSourceTreeAttestation: string | null;
      equivalent: boolean;
    },
  };
}

describe('source ZIP to Git tree equivalence verifier', () => {
  let temporaryDirectory: string;
  let fixture: Fixture;

  beforeEach(async () => {
    temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'asset-forge-source-tree-'));
    fixture = await createFixture(temporaryDirectory);
  });

  afterEach(async () => {
    await rm(temporaryDirectory, { recursive: true, force: true });
  });

  it('accepts complete manifest and ZIP coverage of the named Git tree', async () => {
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture);
    const execution = runVerifier(fixture, zipPath);

    expect(execution.stderr).toBe('');
    expect(execution.status).toBe(0);
    expect(execution.result).toMatchObject({
      committedTree: fixture.committedTree,
      manifestCoveredFileCount: 2,
      matchingFiles: 2,
      missingFiles: [],
      extraFiles: [],
      mismatchedFiles: [],
      retainedRequestSourceTreeAttestation: null,
      retainedResultSourceTreeAttestation: null,
      equivalent: true,
    });
  });

  it('rejects case-insensitive duplicate archive entries', async () => {
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture, { duplicateCaseVariant: true });
    const execution = runVerifier(fixture, zipPath);

    expect(execution.status).toBe(1);
    expect(execution.result.equivalent).toBe(false);
    expect(execution.result.mismatchedFiles).toEqual([
      expect.objectContaining({
        reason: 'verification-error',
        detail: expect.stringContaining('case-insensitive duplicate entries'),
      }),
    ]);
  });

  it('rejects a partial manifest that omits a Git-tree source file', async () => {
    const packageJson = fixture.sourceFiles.get('package.json')!;
    const partialManifest = createManifest(
      fixture.repositoryRoot,
      new Map([['package.json', packageJson]]),
      fixture.manifest.sourceCommitSha,
      fixture.manifest.gitTreeSha
    );
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture, {
      manifest: partialManifest,
    });
    const execution = runVerifier(fixture, zipPath);

    expect(execution.status).toBe(1);
    expect(execution.result.missingFiles).toContain('README.md');
    expect(execution.result.mismatchedFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'README.md', reason: 'missing-from-source-manifest' }),
      expect.objectContaining({
        path: 'SOURCE_MANIFEST.json',
        reason: 'source-manifest-raw-git-blob-mismatch',
      }),
    ]));
    expect(execution.result.equivalent).toBe(false);
  });

  it('rejects a partial ZIP even when its manifest declares the missing file', async () => {
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture, {
      includedFiles: ['package.json'],
    });
    const execution = runVerifier(fixture, zipPath);

    expect(execution.status).toBe(1);
    expect(execution.result.missingFiles).toContain('README.md');
    expect(execution.result.mismatchedFiles).toContainEqual(
      expect.objectContaining({ path: 'README.md', reason: 'missing-from-source-zip' }),
    );
    expect(execution.result.equivalent).toBe(false);
  });

  it('rejects a stale embedded manifest even when covered files are complete', async () => {
    const staleManifest = { ...fixture.manifest, project: 'stale-fixture-project' };
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture, { manifest: staleManifest });
    const execution = runVerifier(fixture, zipPath);

    expect(execution.status).toBe(1);
    expect(execution.result.matchingFiles).toBe(2);
    expect(execution.result.mismatchedFiles).toContainEqual(
      expect.objectContaining({
        path: 'SOURCE_MANIFEST.json',
        reason: 'source-manifest-raw-git-blob-mismatch',
      }),
    );
    expect(execution.result.equivalent).toBe(false);
  });

  it('requires supplied request and result attestations to match the committed tree', async () => {
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture);
    const attestations = await writeAttestations(
      temporaryDirectory,
      fixture.committedTree,
      fixture.committedTree,
    );
    const execution = runVerifier(fixture, zipPath, attestations);

    expect(execution.status).toBe(0);
    expect(execution.result).toMatchObject({
      committedTree: fixture.committedTree,
      retainedRequestSourceTreeAttestation: fixture.committedTree,
      retainedResultSourceTreeAttestation: fixture.committedTree,
      mismatchedFiles: [],
      equivalent: true,
    });
  });

  it('reports a valid but different retained tree attestation as non-equivalent', async () => {
    const zipPath = await writeFixtureZip(temporaryDirectory, fixture);
    const differentTree = `${fixture.committedTree[0] === '0' ? '1' : '0'}${fixture.committedTree.slice(1)}`;
    const attestations = await writeAttestations(
      temporaryDirectory,
      fixture.committedTree,
      differentTree,
    );
    const execution = runVerifier(fixture, zipPath, attestations);

    expect(execution.status).toBe(1);
    expect(execution.result).toMatchObject({
      committedTree: fixture.committedTree,
      retainedRequestSourceTreeAttestation: fixture.committedTree,
      retainedResultSourceTreeAttestation: differentTree,
      equivalent: false,
    });
    expect(execution.result.mismatchedFiles).toContainEqual({
      path: '<result-attestation>',
      reason: 'source-tree-attestation-mismatch',
      expectedTree: fixture.committedTree,
      actualTree: differentTree,
    });
  });
});
