import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { access, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

export function createAcceptanceRunId(now = new Date(), uuid = randomUUID()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `desktop-${stamp}-${uuid.replaceAll('-', '').slice(0, 12)}`;
}

export function normalizeRunId(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{7,79}$/.test(value)) {
    throw new Error('Acceptance run id must be 8-80 safe characters.');
  }
  return value;
}

export function isPathWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function assertSafeTempRoot(tempRoot, { repoRoot, userHome } = {}) {
  const resolved = path.resolve(tempRoot);
  const volumeRoot = path.parse(resolved).root;
  if (resolved === volumeRoot) throw new Error('Acceptance temp root may not be a filesystem root.');
  if (repoRoot) {
    const repo = path.resolve(repoRoot);
    if (resolved === repo || isPathWithin(repo, resolved)) {
      throw new Error('Acceptance temp root may not be the repository or a repository descendant.');
    }
  }
  if (userHome && resolved === path.resolve(userHome)) {
    throw new Error('Acceptance temp root may not be the user home directory.');
  }
  return resolved;
}

export async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function assertNewOwnedWorkspacePath(workspacePath, tempRoot) {
  const resolvedWorkspace = path.resolve(workspacePath);
  const resolvedTemp = path.resolve(tempRoot);
  if (!isPathWithin(resolvedTemp, resolvedWorkspace)) {
    throw new Error('Acceptance workspace must be inside the caller temp root.');
  }
  if (await pathExists(resolvedWorkspace)) {
    throw new Error('Acceptance workspace path already exists; refusing to delete or reuse it.');
  }

  const parent = path.dirname(resolvedWorkspace);
  if (!(await pathExists(parent))) {
    throw new Error('Acceptance workspace parent must already exist.');
  }
  const parentInfo = await lstat(parent);
  if (parentInfo.isSymbolicLink()) throw new Error('Acceptance workspace parent may not be a symlink/reparse link.');

  const tempInfo = await lstat(resolvedTemp);
  if (tempInfo.isSymbolicLink()) throw new Error('Acceptance temp root may not be a symlink/reparse link.');
  const [realTemp, realParent] = await Promise.all([realpath(resolvedTemp), realpath(parent)]);
  if (realParent !== realTemp && !isPathWithin(realTemp, realParent)) {
    throw new Error('Acceptance workspace parent resolves outside the caller temp root.');
  }
  return resolvedWorkspace;
}

export async function createEvidenceDirectory(artifactsRoot, runId) {
  const safeRunId = normalizeRunId(runId);
  await mkdir(artifactsRoot, { recursive: true });
  const rootInfo = await lstat(artifactsRoot);
  if (rootInfo.isSymbolicLink()) throw new Error('Acceptance evidence root may not be a symlink/reparse link.');

  const evidenceDir = path.join(path.resolve(artifactsRoot), safeRunId);
  if (await pathExists(evidenceDir)) {
    throw new Error('Acceptance evidence directory already exists for this run id.');
  }
  await mkdir(evidenceDir);
  return evidenceDir;
}

export async function sha256File(file) {
  const bytes = await readFile(file);
  return createHash('sha256').update(bytes).digest('hex');
}

export function parseFourPartVersion(text) {
  const match = String(text).match(/\b(\d+)\.(\d+)\.(\d+)\.(\d+)\b/);
  return match ? match.slice(1, 5).map(Number) : null;
}

export function driverMatchesRuntime(driverVersionText, runtimeVersionText) {
  const driver = parseFourPartVersion(driverVersionText);
  const runtime = parseFourPartVersion(runtimeVersionText);
  if (!driver || !runtime) return false;
  return driver.slice(0, 3).every((value, index) => value === runtime[index]);
}

export function assertCompatibleDriverVersion(driverVersionText, runtimeVersionText, source = 'EdgeDriver') {
  if (!driverMatchesRuntime(driverVersionText, runtimeVersionText)) {
    throw new Error(`${source} is incompatible with WebView2 runtime ${runtimeVersionText}: ${driverVersionText}`);
  }
  return driverVersionText;
}

export function preservePrimaryError(primaryError, nextError) {
  return primaryError ?? nextError;
}

export async function assertPortAvailable(port, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen({ port, host, exclusive: true }, () => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
  return port;
}

export async function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen({ port: 0, host, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate an ephemeral TCP port.'));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 5_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error(`HTTP request timed out after ${timeoutMs}ms`)), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let payload;
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text }; }
    return { ok: response.ok, status: response.status, payload };
  } finally {
    clearTimeout(timeout);
  }
}

export function boundedText(value, limit = 12_000) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`;
}

export function spawnOwnedProcess(file, args, options = {}) {
  const child = spawn(file, args, options);
  const startup = new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.off('error', onError);
      resolve();
    };
    const onError = (error) => {
      child.off('spawn', onSpawn);
      reject(error);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
  const exit = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, startup, exit };
}

export async function stopOwnedProcess(owned, timeoutMs = 5_000) {
  if (!owned?.child) return { stopped: false, reason: 'not-started' };
  if (owned.child.exitCode !== null || owned.child.signalCode !== null) {
    return { stopped: true, reason: 'already-exited', exit: await owned.exit };
  }
  const sent = owned.child.kill();
  if (!sent) throw new Error('Could not signal the owned acceptance process.');
  let timer;
  try {
    const outcome = await Promise.race([
      owned.exit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Owned process did not exit within ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      })
    ]);
    return { stopped: true, reason: 'signaled', exit: outcome };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function classifyStartupSnapshot(snapshot) {
  const bodyText = String(snapshot?.bodyText ?? '');
  const href = String(snapshot?.href ?? '');
  if (href === 'about:blank' && !snapshot?.tauriInternals) {
    return { state: 'webdriver-initial-blank', launcherReady: false };
  }
  if (!snapshot?.tauriInternals) {
    return { state: 'missing-tauri-runtime', launcherReady: false };
  }
  if (bodyText.includes('Open or create a workspace')) {
    return { state: 'native-launcher', launcherReady: true };
  }
  return { state: 'native-unexpected-surface', launcherReady: false };
}

export function startupSurfaceRank(snapshot) {
  const classification = classifyStartupSnapshot(snapshot);
  if (classification.launcherReady) return 4;
  if (snapshot?.tauriInternals) return 3;
  if (String(snapshot?.href ?? '').startsWith('http://tauri.localhost')) return 2;
  if (String(snapshot?.href ?? '') !== 'about:blank') return 1;
  return 0;
}

export function resolveAcceptanceMode(argv) {
  if (!Array.isArray(argv)) throw new Error('Acceptance arguments must be an array.');
  const modes = [
    ['--startup-probe', 'startup-probe'],
    ['--navigation-only', 'ux-navigation-only'],
    ['--outpost-production', 'outpost-production'],
    ['--family-production', 'family-production']
  ].filter(([flag]) => argv.includes(flag));
  if (modes.length > 1) {
    throw new Error('Choose at most one of --startup-probe, --navigation-only, --outpost-production, or --family-production.');
  }
  // --doctor changes execution, not the requested journey. It cannot bypass conflicts.
  return modes[0]?.[1] ?? 'full-native';
}

export function verifyCandidateTree(repoRoot, expectedTree) {
  // Only an absent optional environment value selects legacy HEAD-only identity.
  if (expectedTree === undefined) return null;
  if (typeof expectedTree !== 'string' || expectedTree.length !== 40 || !/^[a-f0-9]{40}$/i.test(expectedTree)) {
    throw new Error('Candidate tree identity requires an exact 40-character Git tree SHA.');
  }
  const expected = expectedTree.toLowerCase();
  const root = path.resolve(repoRoot);
  const gitEnvironment = { ...process.env };
  // -C must inspect this worktree's own index, never an inherited alternate index/repository.
  const routingOverrides = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']);
  for (const key of Object.keys(gitEnvironment)) {
    if (routingOverrides.has(key.toUpperCase())) delete gitEnvironment[key];
  }
  const git = (args, allowedExitCodes = [0]) => {
    const result = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
      env: gitEnvironment
    });
    if (result.error || !allowedExitCodes.includes(result.status)) {
      throw new Error(`Candidate tree Git check failed (${args[0]}): ${result.error?.message ?? result.stderr?.trim() ?? result.status}`);
    }
    return result;
  };
  const actualRoot = path.resolve(git(['rev-parse', '--show-toplevel']).stdout.trim());
  const comparePath = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (comparePath(actualRoot) !== comparePath(root)) {
    throw new Error('Candidate tree repository root does not match the supplied worktree.');
  }
  if (git(['ls-files', '--unmerged', '-z']).stdout.length !== 0) {
    throw new Error('Candidate tree has unresolved index conflicts.');
  }
  const hiddenEntries = git(['ls-files', '-v', '-z']).stdout.split('\0').filter(Boolean)
    .filter(entry => entry[0] === 'S' || /^[a-z]$/.test(entry[0]));
  if (hiddenEntries.length !== 0) {
    throw new Error('Candidate tree contains skip-worktree or assume-unchanged index entries.');
  }
  const actualTree = git(['write-tree']).stdout.trim();
  if (actualTree !== expected) throw new Error(`Candidate tree mismatch: expected ${expected}, observed ${actualTree}.`);
  if (git(['diff', '--quiet', '--no-ext-diff', '--no-textconv', '--'], [0, 1]).status !== 0) {
    throw new Error('Candidate tree has unstaged tracked worktree changes.');
  }
  if (git(['ls-files', '--others', '--exclude-standard', '-z']).stdout.length !== 0) {
    throw new Error('Candidate tree has untracked nonignored worktree paths.');
  }
  if (git(['write-tree']).stdout.trim() !== actualTree) {
    throw new Error('Candidate tree index changed during identity verification.');
  }
  // Git-normalized source identity only. External byte hashes separately bind CRLF/LF,
  // ignored builds, executable, Cargo override, Python, archives and retained evidence.
  return actualTree;
}
