import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const MANIFEST_NAME = 'SOURCE_MANIFEST.json';
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const PACKAGE_SOURCE_EXCLUDED_DIRECTORIES = Object.freeze([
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
]);
const PACKAGE_SOURCE_EXCLUDED_FILES = Object.freeze([
  '.DS_Store',
  MANIFEST_NAME,
  'Thumbs.db',
]);

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function runGit(repositoryRoot, args, input) {
  const result = spawnSync('git', args, {
    cwd: repositoryRoot,
    input,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
  return String(result.stdout).trim();
}

function readGitBlob(repositoryRoot, objectId) {
  const result = spawnSync('git', ['cat-file', 'blob', objectId], {
    cwd: repositoryRoot,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Unable to read Git blob ' + objectId + '.');
  return Buffer.from(result.stdout);
}

function findRepositoryRoot(cwd) {
  const root = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error('The command must be run from a Git repository.');
  return path.resolve(root);
}

function resolveTree(repositoryRoot, treeish) {
  const requested = treeish || 'HEAD^{tree}';
  const committedTree = runGit(repositoryRoot, ['rev-parse', '--verify', `${requested}^{tree}`]);
  if (!/^[0-9a-f]{40}$/i.test(committedTree)) {
    throw new Error(`Git did not resolve ${requested} to a tree object.`);
  }
  return committedTree.toLowerCase();
}

function listTree(repositoryRoot, committedTree) {
  const result = spawnSync('git', ['ls-tree', '-r', '-z', '--full-tree', committedTree], {
    cwd: repositoryRoot,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = Buffer.from(result.stderr || []).toString('utf8').trim();
    throw new Error(`Unable to read Git tree ${committedTree}${detail ? `: ${detail}` : ''}`);
  }

  const entries = new Map();
  for (const record of Buffer.from(result.stdout).toString('utf8').split('\0')) {
    if (!record) continue;
    const separator = record.indexOf('\t');
    const header = record.slice(0, separator).split(' ');
    const filePath = record.slice(separator + 1);
    if (separator < 0 || header.length !== 3 || !filePath) {
      throw new Error(`Git returned an invalid tree record for ${committedTree}.`);
    }
    entries.set(filePath, { mode: header[0], type: header[1], objectId: header[2] });
  }
  return entries;
}

function readCentralDirectoryNames(archive) {
  const minimumEocdBytes = 22;
  const maximumCommentBytes = 0xffff;
  const firstCandidate = Math.max(0, archive.length - minimumEocdBytes - maximumCommentBytes);
  let eocdOffset = -1;
  for (let offset = archive.length - minimumEocdBytes; offset >= firstCandidate; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('The source ZIP has no valid end-of-central-directory record.');

  const diskNumber = archive.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = archive.readUInt16LE(eocdOffset + 6);
  const entryCount = archive.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = archive.readUInt32LE(eocdOffset + 16);
  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entryCount === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    throw new Error('Multi-disk and ZIP64 source archives are unsupported.');
  }
  if (centralDirectoryOffset + centralDirectorySize > archive.length) {
    throw new Error('The source ZIP central directory lies outside the archive.');
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const names = [];
  let offset = centralDirectoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`The source ZIP has an invalid central-directory entry at index ${index}.`);
    }
    const fileNameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLength;
    if (nameEnd > archive.length) throw new Error('The source ZIP contains a truncated entry name.');
    names.push(decoder.decode(archive.subarray(nameStart, nameEnd)));
    offset = nameEnd + extraLength + commentLength;
  }
  if (offset !== centralDirectoryOffset + centralDirectorySize) {
    throw new Error('The source ZIP central-directory size does not match its entries.');
  }
  return names;
}

function validateArchivePath(filePath, directory) {
  if (
    !filePath ||
    filePath.includes('\\') ||
    filePath.includes('\0') ||
    filePath.startsWith('/') ||
    /^[A-Za-z]:/.test(filePath)
  ) {
    throw new Error(`Unsafe source ZIP entry path: ${JSON.stringify(filePath)}`);
  }
  const pathWithoutTrailingSlash = directory ? filePath.slice(0, -1) : filePath;
  const segments = pathWithoutTrailingSlash.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe source ZIP entry path: ${JSON.stringify(filePath)}`);
  }
  return segments;
}

function validateManifest(manifest) {
  if (
    !manifest ||
    manifest.schemaVersion !== 2 ||
    manifest.algorithm !== 'sha256' ||
    manifest.byteAuthority !== 'git-blob-object' ||
    typeof manifest.sourceCommitSha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(manifest.sourceCommitSha) ||
    typeof manifest.gitTreeSha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(manifest.gitTreeSha) ||
    !Array.isArray(manifest.files)
  ) {
    throw new Error(`${MANIFEST_NAME} has an unsupported contract.`);
  }
  if (!Number.isSafeInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length) {
    throw new Error(`${MANIFEST_NAME} fileCount does not match its files array.`);
  }
  const excludedDirectories = manifest.excludes?.directories;
  const excludedFiles = manifest.excludes?.files;
  if (
    !Array.isArray(excludedDirectories) ||
    !Array.isArray(excludedFiles) ||
    JSON.stringify([...excludedDirectories].sort(compareText)) !==
      JSON.stringify(PACKAGE_SOURCE_EXCLUDED_DIRECTORIES) ||
    JSON.stringify([...excludedFiles].sort(compareText)) !==
      JSON.stringify(PACKAGE_SOURCE_EXCLUDED_FILES)
  ) {
    throw new Error(`${MANIFEST_NAME} exclusions do not match the package-source contract.`);
  }

  const seen = new Map();
  let totalBytes = 0;
  for (const file of manifest.files) {
    if (
      !file ||
      typeof file.path !== 'string' ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      typeof file.sha256 !== 'string' ||
      !SHA256_PATTERN.test(file.sha256) ||
      typeof file.gitBlobSha !== 'string' ||
      !/^[0-9a-f]{40}$/.test(file.gitBlobSha)
    ) {
      throw new Error(`${MANIFEST_NAME} contains an invalid file record.`);
    }
    validateArchivePath(file.path, false);
    if (file.path === MANIFEST_NAME) {
      throw new Error(`${MANIFEST_NAME} must not include itself in its covered files.`);
    }
    const key = file.path.toLowerCase();
    if (seen.has(key)) {
      throw new Error(
        `${MANIFEST_NAME} has case-insensitive duplicate paths: ${seen.get(key)} and ${file.path}.`,
      );
    }
    seen.set(key, file.path);
    totalBytes += file.bytes;
  }
  if (!Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes !== totalBytes) {
    throw new Error(`${MANIFEST_NAME} totalBytes does not match its file records.`);
  }
}

function isPackageSourceExcluded(filePath) {
  const segments = filePath.split('/');
  const fileName = segments.at(-1);
  return (
    PACKAGE_SOURCE_EXCLUDED_FILES.includes(fileName) ||
    segments.slice(0, -1).some((segment) => PACKAGE_SOURCE_EXCLUDED_DIRECTORIES.includes(segment))
  );
}

function baseResult() {
  return {
    committedTree: null,
    sourceZipSha256: null,
    sourceManifestSha256: null,
    manifestCoveredFileCount: 0,
    matchingFiles: 0,
    missingFiles: [],
    extraFiles: [],
    mismatchedFiles: [],
    retainedRequestSourceTreeAttestation: null,
    retainedResultSourceTreeAttestation: null,
    equivalent: false,
  };
}

async function readTreeAttestation(cwd, inputPath, kind) {
  if (!inputPath) return null;
  const resolvedPath = path.resolve(cwd, inputPath);
  let document;
  try {
    document = JSON.parse(await readFile(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to parse the supplied ${kind} JSON: ${error.message}`);
  }
  const attestation = kind === 'request'
    ? document?.externalSourceAttestation?.externalSourceTreeAttestation
    : document?.identity?.sourceAttestation?.externalSourceTreeAttestation;
  if (typeof attestation !== 'string' || !/^[0-9a-f]{40}$/i.test(attestation)) {
    throw new Error(
      `The supplied ${kind} JSON is missing a 40-hex externalSourceTreeAttestation.`,
    );
  }
  return attestation.toLowerCase();
}

export async function verifySourceTreeEquivalence({
  zipPath,
  tree = 'HEAD^{tree}',
  requestPath,
  resultPath,
  cwd = process.cwd(),
}) {
  if (!zipPath) throw new Error('--zip is required.');
  const repositoryRoot = findRepositoryRoot(cwd);
  const committedTree = resolveTree(repositoryRoot, tree);
  const retainedRequestSourceTreeAttestation = await readTreeAttestation(cwd, requestPath, 'request');
  const retainedResultSourceTreeAttestation = await readTreeAttestation(cwd, resultPath, 'result');
  const resolvedZipPath = path.resolve(cwd, zipPath);
  const archive = await readFile(resolvedZipPath);
  const result = {
    ...baseResult(),
    committedTree,
    sourceZipSha256: sha256(archive),
    retainedRequestSourceTreeAttestation,
    retainedResultSourceTreeAttestation,
  };

  const centralDirectoryNames = readCentralDirectoryNames(archive);
  const archivePathKeys = new Map();
  const roots = new Set();
  for (const entryName of centralDirectoryNames) {
    const directory = entryName.endsWith('/');
    const segments = validateArchivePath(entryName, directory);
    roots.add(segments[0]);
    const key = entryName.replace(/\/$/, '').toLowerCase();
    if (archivePathKeys.has(key)) {
      throw new Error(
        `The source ZIP has case-insensitive duplicate entries: ${archivePathKeys.get(key)} and ${entryName}.`,
      );
    }
    archivePathKeys.set(key, entryName);
  }
  if (roots.size !== 1) {
    throw new Error(`The source ZIP must contain exactly one top-level project root; found ${roots.size}.`);
  }
  const [projectRoot] = roots;
  const projectPrefix = `${projectRoot}/`;

  const zip = await JSZip.loadAsync(archive, { checkCRC32: true, createFolders: false });
  const zipFiles = new Map();
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const originalName = entry.unsafeOriginalName || entry.name;
    if (entry.name !== originalName) {
      throw new Error(`JSZip sanitized an unsafe source ZIP entry: ${JSON.stringify(originalName)}.`);
    }
    if (!entry.name.startsWith(projectPrefix)) {
      throw new Error(`The source ZIP file ${entry.name} is outside ${projectRoot}.`);
    }
    const relativePath = entry.name.slice(projectPrefix.length);
    validateArchivePath(relativePath, false);
    zipFiles.set(relativePath, entry);
  }

  const manifestEntry = zipFiles.get(MANIFEST_NAME);
  if (!manifestEntry) throw new Error(`The source ZIP does not contain ${projectPrefix}${MANIFEST_NAME}.`);
  const manifestBytes = await manifestEntry.async('nodebuffer');
  result.sourceManifestSha256 = sha256(manifestBytes);
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  } catch (error) {
    throw new Error(`${MANIFEST_NAME} is not valid UTF-8 JSON: ${error.message}`);
  }
  validateManifest(manifest);
  result.manifestCoveredFileCount = manifest.files.length;

  const gitTree = listTree(repositoryRoot, committedTree);
  const gitPathKeys = new Map();
  for (const filePath of gitTree.keys()) {
    const key = filePath.toLowerCase();
    if (gitPathKeys.has(key)) {
      throw new Error(
        `The Git tree has case-insensitive duplicate paths: ${gitPathKeys.get(key)} and ${filePath}.`,
      );
    }
    gitPathKeys.set(key, filePath);
  }

  const expectedCoveredPaths = [...gitTree.entries()]
    .filter(([filePath, entry]) => entry.type === 'blob' && !isPackageSourceExcluded(filePath))
    .map(([filePath]) => filePath)
    .sort(compareText);
  const expectedCoveredSet = new Set(expectedCoveredPaths);
  const expectedZipSet = new Set([...expectedCoveredPaths, MANIFEST_NAME]);
  const manifestPaths = new Map(manifest.files.map((file) => [file.path, file]));
  const missingFiles = new Set();
  const extraFiles = new Set();

  for (const filePath of manifestPaths.keys()) {
    if (!expectedCoveredSet.has(filePath)) {
      extraFiles.add(filePath);
      result.mismatchedFiles.push({ path: filePath, reason: 'unexpected-source-manifest-entry' });
    }
  }
  for (const filePath of zipFiles.keys()) {
    if (!expectedZipSet.has(filePath)) {
      extraFiles.add(filePath);
      result.mismatchedFiles.push({ path: filePath, reason: 'unexpected-source-zip-entry' });
    }
  }

  const manifestTreeEntry = gitTree.get(MANIFEST_NAME);
  if (!manifestTreeEntry || manifestTreeEntry.type !== 'blob') {
    missingFiles.add(MANIFEST_NAME);
    result.mismatchedFiles.push({ path: MANIFEST_NAME, reason: 'source-manifest-not-tracked-in-git-tree' });
  } else {
    const committedManifestBytes = readGitBlob(repositoryRoot, manifestTreeEntry.objectId);
    if (!committedManifestBytes.equals(manifestBytes)) {
      result.mismatchedFiles.push({
        path: MANIFEST_NAME,
        reason: 'source-manifest-raw-git-blob-mismatch',
        expectedObjectId: manifestTreeEntry.objectId,
      });
    }
  }

  for (const filePath of expectedCoveredPaths) {
    const expected = manifestPaths.get(filePath);
    if (!expected) {
      missingFiles.add(filePath);
      result.mismatchedFiles.push({ path: filePath, reason: 'missing-from-source-manifest' });
      continue;
    }
    const entry = zipFiles.get(filePath);
    if (!entry) {
      missingFiles.add(filePath);
      result.mismatchedFiles.push({ path: filePath, reason: 'missing-from-source-zip' });
      continue;
    }

    const bytes = await entry.async('nodebuffer');
    const rawSha256 = sha256(bytes);
    if (bytes.length !== expected.bytes || rawSha256 !== expected.sha256) {
      result.mismatchedFiles.push({
        path: filePath,
        reason: 'source-manifest-mismatch',
        expectedBytes: expected.bytes,
        actualBytes: bytes.length,
        expectedSha256: expected.sha256,
        actualSha256: rawSha256,
      });
      continue;
    }

    const treeEntry = gitTree.get(filePath);
    if (!treeEntry || treeEntry.type !== 'blob') {
      result.mismatchedFiles.push({ path: filePath, reason: 'not-tracked-in-git-tree' });
      continue;
    }
    if (expected.gitBlobSha !== treeEntry.objectId) {
      result.mismatchedFiles.push({
        path: filePath,
        reason: 'manifest-git-blob-identity-mismatch',
        expectedObjectId: treeEntry.objectId,
        actualObjectId: expected.gitBlobSha,
      });
      continue;
    }
    const committedBytes = readGitBlob(repositoryRoot, treeEntry.objectId);
    if (!committedBytes.equals(bytes)) {
      result.mismatchedFiles.push({ path: filePath, reason: 'raw-git-blob-byte-mismatch', expectedObjectId: treeEntry.objectId });
      continue;
    }
    result.matchingFiles += 1;
  }

  result.missingFiles = [...missingFiles].sort(compareText);
  result.extraFiles = [...extraFiles].sort(compareText);
  if (
    retainedRequestSourceTreeAttestation &&
    retainedRequestSourceTreeAttestation !== committedTree
  ) {
    result.mismatchedFiles.push({
      path: '<request-attestation>',
      reason: 'source-tree-attestation-mismatch',
      expectedTree: committedTree,
      actualTree: retainedRequestSourceTreeAttestation,
    });
  }
  if (
    retainedResultSourceTreeAttestation &&
    retainedResultSourceTreeAttestation !== committedTree
  ) {
    result.mismatchedFiles.push({
      path: '<result-attestation>',
      reason: 'source-tree-attestation-mismatch',
      expectedTree: committedTree,
      actualTree: retainedResultSourceTreeAttestation,
    });
  }
  result.mismatchedFiles.sort((left, right) =>
    compareText(left.path, right.path) || compareText(left.reason, right.reason),
  );
  result.equivalent =
    result.matchingFiles === result.manifestCoveredFileCount &&
    result.missingFiles.length === 0 &&
    result.extraFiles.length === 0 &&
    result.mismatchedFiles.length === 0;
  return result;
}

function parseArguments(argv) {
  let zipPath;
  let tree = 'HEAD^{tree}';
  let requestPath;
  let resultPath;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--zip') {
      if (zipPath || index + 1 >= argv.length) throw new Error('--zip must be supplied exactly once.');
      zipPath = argv[++index];
    } else if (argument === '--tree') {
      if (index + 1 >= argv.length) throw new Error('--tree requires a Git tree-ish.');
      tree = argv[++index];
    } else if (argument === '--request') {
      if (requestPath || index + 1 >= argv.length) {
        throw new Error('--request must be supplied at most once with a JSON path.');
      }
      requestPath = argv[++index];
    } else if (argument === '--result') {
      if (resultPath || index + 1 >= argv.length) {
        throw new Error('--result must be supplied at most once with a JSON path.');
      }
      resultPath = argv[++index];
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!zipPath) throw new Error('--zip is required.');
  return { zipPath, tree, requestPath, resultPath };
}

async function main() {
  let result;
  try {
    result = await verifySourceTreeEquivalence(parseArguments(process.argv.slice(2)));
  } catch (error) {
    result = baseResult();
    result.mismatchedFiles = [{
      path: null,
      reason: 'verification-error',
      detail: error instanceof Error ? error.message : String(error),
    }];
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.equivalent) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
