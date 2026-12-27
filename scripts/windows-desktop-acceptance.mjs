import { spawnSync } from 'node:child_process';
import { access, lstat, readdir, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  allocateFreePort,
  assertCompatibleDriverVersion,
  assertNewOwnedWorkspacePath,
  assertPortAvailable,
  assertSafeTempRoot,
  boundedText,
  classifyStartupSnapshot,
  createAcceptanceRunId,
  createEvidenceDirectory,
  fetchJsonWithTimeout,
  normalizeRunId,
  preservePrimaryError,
  resolveAcceptanceMode,
  verifyCandidateTree,
  pathExists,
  sha256File,
  spawnOwnedProcess,
  startupSurfaceRank,
  stopOwnedProcess
} from './windows-desktop-acceptance-lib.mjs';
import { captureCheckpoint } from './photoshoot-checkpoint-client.mjs';

const repoRoot = process.cwd();
const isDoctor = process.argv.includes('--doctor');
const mode = resolveAcceptanceMode(process.argv.slice(2));
const isStartupProbe = mode === 'startup-probe';
const isNavigationOnly = mode === 'ux-navigation-only';
const isOutpostProduction = mode === 'outpost-production';
const isFamilyProduction = mode === 'family-production';
const requestedRunId = process.env.ASSET_FORGE_ACCEPTANCE_RUN_ID;
const runId = normalizeRunId(requestedRunId ?? createAcceptanceRunId());
const appExe = path.resolve(process.env.ASSET_FORGE_APP_EXE ?? path.join('src-tauri', 'target', 'debug', 'app-3d-asset-forge.exe'));
const cargoPath = path.resolve('src-tauri', 'Cargo.toml');
const explicitTauriDriver = process.env.ASSET_FORGE_TAURI_DRIVER;
const explicitNativeDriver = process.env.ASSET_FORGE_MSEDGEDRIVER;
const edgeDriverCacheRoot = path.resolve(process.env.ASSET_FORGE_DRIVER_CACHE ?? path.join(process.env.LOCALAPPDATA ?? tmpdir(), 'Nobodyworld', 'AssetForge', 'drivers', 'msedgedriver'));
const tempRoot = assertSafeTempRoot(path.resolve(process.env.ASSET_FORGE_ACCEPTANCE_TEMP_ROOT ?? tmpdir()), {
  repoRoot,
  userHome: homedir()
});
const workspacePath = path.resolve(process.env.ASSET_FORGE_ACCEPTANCE_WORKSPACE ?? path.join(tempRoot, `asset-forge-${runId}.forgeworkspace`));
const workspaceMarker = path.basename(workspacePath);
const artifactsRoot = path.resolve(process.env.ASSET_FORGE_ACCEPTANCE_ARTIFACTS ?? path.join('artifacts', 'desktop-acceptance'));
const expectedBranch = process.env.ASSET_FORGE_EXPECTED_BRANCH;
const expectedHead = process.env.ASSET_FORGE_EXPECTED_HEAD;
const expectedTree = process.env.ASSET_FORGE_EXPECTED_TREE;
const expectedAppSha256 = process.env.ASSET_FORGE_EXPECTED_APP_SHA256?.toLowerCase();
const expectedCargoSha256 = process.env.ASSET_FORGE_EXPECTED_CARGO_SHA256?.toLowerCase();
const photoshootOrigin = process.env.ASSET_FORGE_PHOTOSHOOT_ORIGIN;
const photoshootSessionId = process.env.ASSET_FORGE_PHOTOSHOOT_SESSION_ID;
const photoshootToken = process.env.ASSET_FORGE_PHOTOSHOOT_TOKEN;
const photoshootInstanceId = process.env.ASSET_FORGE_PHOTOSHOOT_INSTANCE_ID;
const photoshootConfigured = Boolean(photoshootOrigin || photoshootSessionId || photoshootToken || photoshootInstanceId);
const productionPython = process.env.ASSET_FORGE_PYTHON ?? process.env.FORGE_PYTHON;

const stageNames = [
  'evidence-init',
  'preflight',
  'driver-start',
  'startup-probe',
  'workspace-create',
  'navigation-probe',
  'template-flow',
  'narrow-probe',
  'guided-save',
  ...(isOutpostProduction ? ['outpost-baseline', 'outpost-update', 'outpost-reopen'] : []),
  ...(isFamilyProduction ? ['family-fresh', 'family-reopened'] : []),
  'first-close',
  'relaunch',
  'cleanup',
  'final-identity',
  'evidence-write'
];

const result = {
  schemaVersion: '2.0',
  runId,
  mode,
  platform: process.platform,
  appExe,
  workspacePath,
  artifactsRoot,
  startedAt: new Date().toISOString(),
  stages: Object.fromEntries(stageNames.map((name) => [name, { status: 'not-run' }])),
  checks: {},
  cleanup: {},
  secondaryErrors: []
};

let evidenceDir = null;
let driverPort = null;
let nativePort = null;
let webdriverBase = null;
let ownedDriver = null;
let firstSession = null;
let secondSession = null;
let driverStdout = '';
let driverStderr = '';
let primaryError = null;

function errorText(error) {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

async function runStage(name, operation) {
  const stage = result.stages[name];
  stage.status = 'running';
  stage.startedAt = new Date().toISOString();
  try {
    const value = await operation();
    stage.status = 'completed';
    return value;
  } catch (error) {
    stage.status = 'failed';
    stage.error = errorText(error);
    throw error;
  } finally {
    stage.finishedAt = new Date().toISOString();
  }
}

function commandCandidates(command) {
  if (path.isAbsolute(command)) return [command];
  const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
  const probe = spawnSync(lookup, [command], { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 5_000 });
  if (probe.status !== 0) return [];
  return probe.stdout.trim().split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
}

function resolveCommand(command) {
  const candidates = commandCandidates(command);
  return candidates[0] ?? null;
}

function runText(file, args, timeout = 5_000) {
  const probe = spawnSync(file, args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) {
    throw new Error(`${file} ${args.join(' ')} failed with exit ${probe.status}: ${boundedText(probe.stderr || probe.stdout)}`);
  }
  return probe.stdout.trim();
}

function gitText(args) {
  return runText('git', args);
}

function branchIdentity() {
  // A detached acceptance checkout must still bind the caller's exact HEAD.
  return gitText(['branch', '--show-current']) || 'DETACHED';
}

async function exists(file) {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function compareVersionText(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (b[index] ?? 0) - (a[index] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

async function latestVersionDirectory(root) {
  if (!root || !(await exists(root))) return null;
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareVersionText)[0] ?? null;
}

async function installedWebViewRuntime() {
  const webViewRoots = [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'EdgeWebView', 'Application'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'EdgeWebView', 'Application')
  ].filter(Boolean);
  for (const root of webViewRoots) {
    const version = await latestVersionDirectory(root);
    if (version) return { version, root, kind: 'webview2' };
  }

  const edgeRoots = [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application')
  ].filter(Boolean);
  for (const root of edgeRoots) {
    const version = await latestVersionDirectory(root);
    if (version) return { version, root, kind: 'edge' };
  }
  return null;
}

function probeEdgeDriver(driver) {
  const text = runText(driver, ['--version']);
  return { path: driver, versionText: text };
}

async function resolveCompatibleEdgeDriver(runtime) {
  if (!runtime) return { path: null, reason: 'runtime-missing' };

  if (explicitNativeDriver) {
    const resolved = path.resolve(explicitNativeDriver);
    if (!(await exists(resolved))) throw new Error(`Explicit EdgeDriver does not exist: ${resolved}`);
    const probe = probeEdgeDriver(resolved);
    assertCompatibleDriverVersion(probe.versionText, runtime.version, 'Explicit EdgeDriver');
    return { ...probe, source: 'explicit' };
  }

  const cached = path.join(edgeDriverCacheRoot, runtime.version, 'msedgedriver.exe');
  if (await exists(cached)) {
    const probe = probeEdgeDriver(cached);
    assertCompatibleDriverVersion(probe.versionText, runtime.version, 'Cached EdgeDriver');
    return { ...probe, source: 'cache' };
  }

  const pathCandidates = commandCandidates('msedgedriver.exe').length
    ? commandCandidates('msedgedriver.exe')
    : commandCandidates('msedgedriver');
  const mismatches = [];
  for (const candidate of pathCandidates) {
    const probe = probeEdgeDriver(candidate);
    try {
      assertCompatibleDriverVersion(probe.versionText, runtime.version, 'PATH EdgeDriver');
      return { ...probe, source: 'path' };
    } catch {
      // Keep mismatches as evidence; do not silently treat them as compatible.
    }
    mismatches.push(probe);
  }
  return { path: null, reason: mismatches.length ? 'path-version-mismatch' : 'missing', mismatches };
}

async function doctor() {
  const runtime = await installedWebViewRuntime();
  let edgeDriver;
  try {
    edgeDriver = await resolveCompatibleEdgeDriver(runtime);
  } catch (error) {
    edgeDriver = { path: null, reason: 'invalid-explicit-or-cache', error: errorText(error) };
  }
  const tauriDriver = explicitTauriDriver
    ? (path.isAbsolute(explicitTauriDriver) ? explicitTauriDriver : resolveCommand(explicitTauriDriver))
    : resolveCommand('tauri-driver');

  result.checks = {
    windows: process.platform === 'win32',
    appBinary: await exists(appExe),
    tauriDriver,
    webViewRuntime: runtime,
    edgeDriver,
    identityInputsPresent: Boolean(expectedBranch && expectedHead && expectedAppSha256 && expectedCargoSha256 && requestedRunId)
  };

  const ok = Boolean(result.checks.windows && result.checks.appBinary && result.checks.tauriDriver && result.checks.edgeDriver?.path);
  process.stdout.write(JSON.stringify({ ...result, ok }, null, 2) + '\n');
  if (!ok) {
    if (!result.checks.appBinary) console.error('Build the exact debug desktop binary before acceptance.');
    if (!result.checks.tauriDriver) console.error('tauri-driver is missing.');
    if (!result.checks.webViewRuntime) console.error('WebView2/Edge runtime version could not be resolved.');
    if (!result.checks.edgeDriver?.path) console.error('A compatible EdgeDriver is unavailable or invalid.');
    process.exitCode = 2;
  }
}

async function preflightIdentity() {
  if (!expectedBranch || !expectedHead || !expectedAppSha256 || !expectedCargoSha256 || !requestedRunId) {
    throw new Error('Full acceptance requires caller-owned run id, expected branch/head, app SHA-256, and Cargo.toml SHA-256.');
  }
  if (process.platform !== 'win32') throw new Error('Windows desktop acceptance requires Windows.');
  if (photoshootConfigured && (!photoshootOrigin || !photoshootSessionId || !photoshootToken || !photoshootInstanceId)) {
    throw new Error('Photoshoot checkpoints require the origin, session, private token and pinned authority instance together.');
  }
  if (!(await exists(appExe))) throw new Error(`Expected app executable is missing: ${appExe}`);
  if (!(await exists(cargoPath))) throw new Error('src-tauri/Cargo.toml is missing.');

  const actualBranch = branchIdentity();
  const actualHead = gitText(['rev-parse', 'HEAD']);
  const actualAppSha256 = await sha256File(appExe);
  const actualCargoSha256 = await sha256File(cargoPath);
  if (actualBranch !== expectedBranch) throw new Error(`Unexpected branch: ${actualBranch}`);
  if (actualHead !== expectedHead) throw new Error(`Unexpected HEAD: ${actualHead}`);
  if (actualAppSha256 !== expectedAppSha256) throw new Error('Debug app executable hash does not match the caller-provided build identity.');
  if (actualCargoSha256 !== expectedCargoSha256) throw new Error('Cargo.toml hash changed before acceptance.');

  const sourceTree = verifyCandidateTree(repoRoot, expectedTree);
  const appInfo = await stat(appExe);
  result.identity = {
    expectedBranch,
    expectedHead,
    actualBranch,
    actualHead,
    sourceTree,
    appSha256: actualAppSha256,
    appBytes: appInfo.size,
    appModifiedAt: appInfo.mtime.toISOString(),
    cargoSha256: actualCargoSha256
  };

  await assertNewOwnedWorkspacePath(workspacePath, tempRoot);
  if (process.env.ASSET_FORGE_ACCEPTANCE_WORKSPACE && !workspaceMarker.includes(runId)) {
    throw new Error('Explicit acceptance workspace must include the caller-owned run id in its folder name.');
  }
  if (isOutpostProduction) {
    if (!productionPython || !path.isAbsolute(productionPython) || !(await exists(productionPython))) {
      throw new Error('Outpost production requires an explicit absolute ASSET_FORGE_PYTHON or FORGE_PYTHON executable.');
    }
    runText(productionPython, ['-B', '-c', 'import jsonschema; print("ARCHIVE_VERIFIER_PREREQUISITES_PASS")']);
    result.checks.outpostProduction = {
      scope: 'New native production collection; historical archive identities and human art/consumer acceptance are not claimed.',
      collectionName: `Outpost Starter - ${runId}`,
      sourceHead: actualHead,
      sourceTree,
      python: productionPython,
      pythonSha256: await sha256File(productionPython),
      webViewProfile: path.join(evidenceDir, 'webview-profile'),
      harnessSha256: {
        runner: await sha256File(path.join(repoRoot, 'scripts', 'windows-desktop-acceptance.mjs')),
        production: await sha256File(path.join(repoRoot, 'scripts', 'windows-outpost-production.mjs')),
        helpers: await sha256File(path.join(repoRoot, 'scripts', 'windows-production-acceptance.mjs')),
        library: await sha256File(path.join(repoRoot, 'scripts', 'windows-desktop-acceptance-lib.mjs'))
      }
    };
  }
  if (isFamilyProduction) {
    if (!productionPython || !path.isAbsolute(productionPython) || !(await exists(productionPython))) {
      throw new Error('Family production requires an explicit absolute ASSET_FORGE_PYTHON or FORGE_PYTHON executable.');
    }
    runText(productionPython, ['-B', path.join(repoRoot, 'adapters', 'unity', 'asset_forge_family.py'), '--help']);
    result.checks.familyProduction = {
      scope: 'One real native three-variant Unity HDRP family export; human art, engine and consumer acceptance remain separate.',
      sourceHead: actualHead, sourceTree, python: productionPython,
      pythonSha256: await sha256File(productionPython),
      webViewProfile: path.join(evidenceDir, 'webview-profile'),
      harnessSha256: await familyHarnessIdentity()
    };
  }
}

async function familyHarnessIdentity() {
  const files = [
    'scripts/windows-desktop-acceptance.mjs', 'scripts/windows-desktop-acceptance-lib.mjs',
    'scripts/windows-family-production.mjs', 'scripts/windows-production-acceptance.mjs',
    'adapters/unity/asset_forge_family.py', 'adapters/unreal/asset_forge_contracts.py',
    'adapters/collections/asset_forge_collections.py',
    ...(await readdir(path.join(repoRoot, 'schemas'))).filter(name => name.endsWith('.schema.json')).map(name => `schemas/${name}`)
  ].sort();
  const hashes = {};
  for (const relative of files) {
    const file = path.join(repoRoot, relative);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Expected ordinary production harness file: ${relative}`);
    hashes[relative] = await sha256File(file);
  }
  return hashes;
}

async function finalIdentity() {
  const final = {
    branch: branchIdentity(),
    head: gitText(['rev-parse', 'HEAD']),
    sourceTree: verifyCandidateTree(repoRoot, expectedTree),
    appSha256: await sha256File(appExe),
    cargoSha256: await sha256File(cargoPath)
  };
  result.finalIdentity = final;
  if (final.branch !== expectedBranch || final.head !== expectedHead) throw new Error('Repository identity changed during acceptance.');
  if (final.appSha256 !== expectedAppSha256) throw new Error('Debug app executable changed during acceptance.');
  if (final.cargoSha256 !== expectedCargoSha256) throw new Error('Cargo.toml changed during acceptance.');
  if (isOutpostProduction && result.checks.outpostProduction) {
    final.pythonSha256 = await sha256File(productionPython);
    if (final.pythonSha256 !== result.checks.outpostProduction.pythonSha256) throw new Error('Archive verifier Python changed during production.');
    final.harnessSha256 = {};
    for (const [name, file] of Object.entries({
      runner: 'windows-desktop-acceptance.mjs',
      production: 'windows-outpost-production.mjs',
      helpers: 'windows-production-acceptance.mjs',
      library: 'windows-desktop-acceptance-lib.mjs'
    })) {
      final.harnessSha256[name] = await sha256File(path.join(repoRoot, 'scripts', file));
      if (final.harnessSha256[name] !== result.checks.outpostProduction.harnessSha256[name]) {
        throw new Error(`Production acceptance harness changed during the run: ${name}`);
      }
    }
  }
  if (isFamilyProduction && result.checks.familyProduction) {
    final.pythonSha256 = await sha256File(productionPython);
    if (final.pythonSha256 !== result.checks.familyProduction.pythonSha256) throw new Error('Archive verifier Python changed during family production.');
    final.harnessSha256 = await familyHarnessIdentity();
    if (JSON.stringify(final.harnessSha256) !== JSON.stringify(result.checks.familyProduction.harnessSha256)) {
      throw new Error('Family production harness or verifier/schema inventory changed during acceptance.');
    }
  }
}

async function choosePorts() {
  const requestedDriverPort = process.env.ASSET_FORGE_DRIVER_PORT ? Number(process.env.ASSET_FORGE_DRIVER_PORT) : null;
  const requestedNativePort = process.env.ASSET_FORGE_NATIVE_DRIVER_PORT ? Number(process.env.ASSET_FORGE_NATIVE_DRIVER_PORT) : null;
  if (requestedDriverPort && (!Number.isInteger(requestedDriverPort) || requestedDriverPort < 1024 || requestedDriverPort > 65535)) {
    throw new Error('ASSET_FORGE_DRIVER_PORT is invalid.');
  }
  if (requestedNativePort && (!Number.isInteger(requestedNativePort) || requestedNativePort < 1024 || requestedNativePort > 65535)) {
    throw new Error('ASSET_FORGE_NATIVE_DRIVER_PORT is invalid.');
  }
  driverPort = requestedDriverPort ?? await allocateFreePort();
  nativePort = requestedNativePort ?? await allocateFreePort();
  if (driverPort === nativePort) throw new Error('Driver and native driver ports must differ.');
  await assertPortAvailable(driverPort);
  await assertPortAvailable(nativePort);
  webdriverBase = `http://127.0.0.1:${driverPort}`;
  result.ports = { driverPort, nativePort };
}

async function request(route, init = {}, allowFailure = false, timeoutMs = 5_000) {
  const response = await fetchJsonWithTimeout(`${webdriverBase}${route}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) }
  }, timeoutMs);
  if (!response.ok && !allowFailure) {
    throw new Error(`WebDriver ${init.method ?? 'GET'} ${route} failed (${response.status}): ${JSON.stringify(response.payload)}`);
  }
  return response;
}

async function waitForDriver(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (!ownedDriver || ownedDriver.child.exitCode !== null || ownedDriver.child.signalCode !== null) {
      const exit = ownedDriver ? await ownedDriver.exit : null;
      throw new Error(`Owned tauri-driver exited before readiness: ${JSON.stringify(exit)}\n${boundedText(driverStderr)}`);
    }
    try {
      const status = await request('/status', {}, true, 1_000);
      if (status.ok) {
        result.driver = { pid: ownedDriver.child.pid, stdout: boundedText(driverStdout), stderr: boundedText(driverStderr) };
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Owned tauri-driver did not become ready on ${webdriverBase}: ${errorText(lastError ?? 'timeout')}`);
}

async function startDriver() {
  const runtime = await installedWebViewRuntime();
  if (!runtime) throw new Error('WebView2 runtime could not be resolved.');
  const edgeDriver = await resolveCompatibleEdgeDriver(runtime);
  if (!edgeDriver.path) throw new Error(`Compatible EdgeDriver is unavailable: ${edgeDriver.reason}`);

  const tauriDriver = explicitTauriDriver
    ? (path.isAbsolute(explicitTauriDriver) ? explicitTauriDriver : resolveCommand(explicitTauriDriver))
    : resolveCommand('tauri-driver');
  if (!tauriDriver || !(await exists(tauriDriver))) throw new Error('tauri-driver is unavailable.');

  await choosePorts();
  const args = ['--port', String(driverPort), '--native-port', String(nativePort), '--native-driver', edgeDriver.path];
  ownedDriver = spawnOwnedProcess(tauriDriver, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...(isOutpostProduction || isFamilyProduction ? { env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER:
      (isOutpostProduction ? result.checks.outpostProduction : result.checks.familyProduction).webViewProfile } } : {})
  });
  ownedDriver.child.stdout.on('data', (chunk) => { driverStdout = boundedText(driverStdout + chunk); });
  ownedDriver.child.stderr.on('data', (chunk) => { driverStderr = boundedText(driverStderr + chunk); });
  await ownedDriver.startup;
  if (!ownedDriver.child.pid) throw new Error('tauri-driver did not report an owned child PID.');
  result.driverRuntime = { runtime, edgeDriver, tauriDriver };
  await waitForDriver();
}

async function createSession() {
  const response = await request('/session', {
    method: 'POST',
    body: JSON.stringify({
      capabilities: {
        alwaysMatch: {
          browserName: 'wry',
          'tauri:options': {
            application: appExe,
            webviewOptions: {}
          }
        }
      }
    })
  }, false, 15_000);
  const value = response.payload.value ?? response.payload;
  const sessionId = value.sessionId ?? response.payload.sessionId;
  if (!sessionId) throw new Error(`WebDriver did not return a session id: ${JSON.stringify(response.payload)}`);
  return sessionId;
}

function sessionClient(sessionId) {
  const prefix = `/session/${sessionId}`;
  return {
    sessionId,
    async execute(script, args = []) {
      const response = await request(`${prefix}/execute/sync`, {
        method: 'POST',
        body: JSON.stringify({ script, args })
      }, false, 8_000);
      return response.payload.value;
    },
    async executeAsync(script, args = []) {
      const response = await request(`${prefix}/execute/async`, {
        method: 'POST',
        body: JSON.stringify({ script, args })
      }, false, 10_000);
      return response.payload.value;
    },
    async browserLogs() {
      const primary = await request(`${prefix}/se/log`, {
        method: 'POST',
        body: JSON.stringify({ type: 'browser' })
      }, true, 5_000);
      if (primary.ok) return { endpoint: 'se/log', value: primary.payload.value ?? primary.payload };
      const fallback = await request(`${prefix}/log`, {
        method: 'POST',
        body: JSON.stringify({ type: 'browser' })
      }, true, 5_000);
      return fallback.ok
        ? { endpoint: 'log', value: fallback.payload.value ?? fallback.payload }
        : { endpoint: null, unsupported: true, status: [primary.status, fallback.status] };
    },
    async windowHandles() {
      const response = await request(`${prefix}/window/handles`, {}, false, 5_000);
      return response.payload.value ?? [];
    },
    async currentWindowHandle() {
      const response = await request(`${prefix}/window`, {}, false, 5_000);
      return response.payload.value;
    },
    async switchToWindow(handle) {
      await request(`${prefix}/window`, {
        method: 'POST',
        body: JSON.stringify({ handle })
      }, false, 5_000);
    },
    async pressEnter() {
      await request(`${prefix}/actions`, {
        method: 'POST',
        body: JSON.stringify({
          actions: [{
            type: 'key',
            id: 'asset-forge-native-navigation',
            actions: [
              { type: 'keyDown', value: '\uE007' },
              { type: 'keyUp', value: '\uE007' }
            ]
          }]
        })
      }, false, 5_000);
      await request(`${prefix}/actions`, { method: 'DELETE' }, true, 5_000);
    },
    async screenshot(name) {
      const response = await request(`${prefix}/screenshot`, {}, false, 10_000);
      const bytes = Buffer.from(response.payload.value, 'base64');
      const file = path.join(evidenceDir, `${name}.png`);
      await writeFile(file, bytes);
      return file;
    },
    async cdp(command, params) {
      return request(`${prefix}/ms/cdp/execute`, {
        method: 'POST',
        body: JSON.stringify({ cmd: command, params })
      }, true, 5_000);
    },
    async close() {
      await request(prefix, { method: 'DELETE' }, true, 10_000);
    }
  };
}

async function waitFor(description, probe, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${description}. Last value: ${JSON.stringify(last)}`);
}

async function readStartupSnapshot(client) {
  return client.execute(`
    const scripts = [...document.scripts].map((script) => ({
      src: script.src || null,
      type: script.type || null,
      async: script.async === true,
      defer: script.defer === true
    }));
    const resources = performance.getEntriesByType('resource')
      .filter((entry) => ['script', 'link', 'fetch', 'xmlhttprequest'].includes(entry.initiatorType))
      .slice(0, 50)
      .map((entry) => ({
        name: entry.name,
        initiatorType: entry.initiatorType,
        duration: Math.round(entry.duration * 100) / 100,
        transferSize: entry.transferSize ?? null,
        encodedBodySize: entry.encodedBodySize ?? null,
        decodedBodySize: entry.decodedBodySize ?? null,
        responseStatus: entry.responseStatus ?? null
      }));
    return {
      readyState: document.readyState,
      title: document.title,
      href: location.href,
      bodyText: (document.body?.innerText ?? '').slice(0, 4000),
      htmlSnippet: (document.documentElement?.outerHTML ?? '').slice(0, 6000),
      userAgent: navigator.userAgent,
      scripts,
      resources,
      rootPresent: Boolean(document.getElementById('root')),
      rootChildCount: document.getElementById('root')?.childElementCount ?? null,
      tauriInternals: '__TAURI_INTERNALS__' in window,
      tauriInternalKeys: '__TAURI_INTERNALS__' in window ? Object.keys(window.__TAURI_INTERNALS__ ?? {}).sort() : [],
      tauriGlobals: Object.keys(window).filter((key) => key.startsWith('__TAURI')).sort()
    };
  `);
}

async function captureStartupSnapshot(client) {
  const deadline = Date.now() + 15_000;
  const observations = [];
  let best = null;

  while (Date.now() < deadline) {
    const handles = await client.windowHandles();
    for (const handle of handles) {
      try {
        await client.switchToWindow(handle);
        const snapshot = await readStartupSnapshot(client);
        const classification = classifyStartupSnapshot(snapshot);
        const candidate = {
          handle,
          observedAt: new Date().toISOString(),
          ...snapshot,
          ...classification
        };
        observations.push({
          handle,
          observedAt: candidate.observedAt,
          href: candidate.href,
          title: candidate.title,
          readyState: candidate.readyState,
          tauriInternals: candidate.tauriInternals,
          rootPresent: candidate.rootPresent,
          rootChildCount: candidate.rootChildCount,
          bodyTextPrefix: String(candidate.bodyText ?? '').slice(0, 400),
          state: candidate.state
        });
        if (!best || startupSurfaceRank(candidate) > startupSurfaceRank(best)) best = candidate;
        if (candidate.launcherReady) {
          best = candidate;
          break;
        }
      } catch (error) {
        observations.push({
          handle,
          observedAt: new Date().toISOString(),
          error: errorText(error)
        });
      }
    }
    if (best?.launcherReady) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (!best) {
    best = {
      handle: null,
      readyState: null,
      title: '',
      href: '',
      bodyText: '',
      htmlSnippet: '',
      userAgent: '',
      scripts: [],
      resources: [],
      rootPresent: false,
      rootChildCount: null,
      tauriInternals: false,
      tauriInternalKeys: [],
      tauriGlobals: [],
      ...classifyStartupSnapshot({ href: '', tauriInternals: false, bodyText: '' })
    };
  } else if (best.handle) {
    await client.switchToWindow(best.handle);
  }

  best.windowHandles = await client.windowHandles();
  best.currentWindowHandle = await client.currentWindowHandle();
  best.observations = observations.slice(-80);

  const moduleScript = best.scripts?.find((script) => script.type === 'module' && script.src);
  if (moduleScript?.src) {
    best.moduleFetch = await client.executeAsync(`
      const url = arguments[0];
      const done = arguments[arguments.length - 1];
      fetch(url, { cache: 'no-store' })
        .then(async (response) => {
          const text = await response.text();
          done({
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            contentType: response.headers.get('content-type'),
            bytes: text.length,
            prefix: text.slice(0, 500)
          });
        })
        .catch((error) => done({ ok: false, fetchError: String(error) }));
    `, [moduleScript.src]);
  } else {
    best.moduleFetch = { ok: false, reason: 'no-module-script' };
  }

  best.browserLogs = await client.browserLogs();
  const classification = classifyStartupSnapshot(best);
  const record = { ...best, ...classification };
  result.checks.startup = record;
  await client.screenshot('startup');
  return record;
}

async function visualCheckpoint(name, shotId = name) {
  if (!photoshootConfigured) return null;
  const captured = await captureCheckpoint({
    origin: photoshootOrigin,
    token: photoshootToken,
    instanceId: photoshootInstanceId,
    sessionId: photoshootSessionId,
    checkpoint: name,
    shotId
  });
  const report = captured.report;
  result.checks.photoshoot ??= {
    enabled: true,
    origin: photoshootOrigin,
    sessionId: photoshootSessionId,
    instanceId: photoshootInstanceId,
    checkpoints: []
  };
  result.checks.photoshoot.checkpoints.push({
    name,
    shotId,
    sequence: captured.sequence,
    runId: report.id,
    status: report.status,
    baselineExists: Boolean(report.comparison?.baselineExists),
    changedPixels: report.comparison?.changedPixels ?? null,
    changedRatio: report.comparison?.changedRatio ?? null,
    artifacts: report.artifactUrls ?? report.artifacts ?? null
  });
  if (report.status === 'failed') throw new Error(`Photoshoot checkpoint ${name} failed: ${report.error ?? 'capture failed'}`);
  if (!report.comparison?.baselineExists) throw new Error(`Photoshoot checkpoint ${name} has no approved baseline.`);
  if (report.status !== 'passed' || report.comparison.changedPixels !== 0) {
    throw new Error(`Photoshoot checkpoint ${name} changed: ${report.comparison?.changedPixels ?? 'unknown'} pixels.`);
  }
  return captured;
}

const dom = {
  bodyText: 'return document.body?.innerText ?? "";',
  clickText: (text, selector = 'button') => `
    const text = ${JSON.stringify(text)};
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((element) => (element.textContent || '').trim().includes(text) && !element.disabled);
    if (!node) return false;
    node.click();
    return true;
  `,
  setInputById: (id, value) => `
    const node = document.getElementById(${JSON.stringify(id)});
    if (!node) return false;
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, ${JSON.stringify(value)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `,
  setLabeledInput: (label, value) => `
    const label = [...document.querySelectorAll('label')].find((node) => (node.textContent || '').includes(${JSON.stringify(label)}));
    const node = label?.querySelector('input, textarea');
    if (!node) return false;
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(node, ${JSON.stringify(value)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `
};

async function assertNoHorizontalOverflow(client) {
  return client.execute('return document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1;');
}

async function createDisposableWorkspace(client) {
  const startup = result.checks.startup ?? await captureStartupSnapshot(client);
  if (!startup.launcherReady) {
    throw new Error(`Expected native workspace launcher but startup was ${startup.state}. Title=${JSON.stringify(startup.title)} href=${JSON.stringify(startup.href)} body=${JSON.stringify(startup.bodyText)}`);
  }
  await client.execute(`
    const details = [...document.querySelectorAll('details')].find((node) => (node.querySelector('summary')?.textContent || '').includes('Advanced / browser recovery'));
    if (!details) return false;
    details.open = true;
    return true;
  `);
  if (!(await client.execute(dom.setLabeledInput('Full workspace folder path', workspacePath)))) {
    throw new Error('Could not populate the advanced workspace path field.');
  }
  if (!(await client.execute(dom.clickText('Create at typed path')))) {
    throw new Error('Could not start disposable workspace creation.');
  }
  await waitFor('app shell after workspace creation', async () => (await client.execute(dom.bodyText)).includes('Library'));
}

async function openRecentWorkspace(client) {
  await waitFor('workspace launcher after relaunch', async () => (await client.execute(dom.bodyText)).includes('Open or create a workspace'));
  await waitFor('disposable workspace in recent list', async () => client.execute(`
    return [...document.querySelectorAll('.launcher-recent-item')].some((node) => (node.textContent || '').includes(${JSON.stringify(workspaceMarker)}));
  `));
  const clicked = await client.execute(`
    const node = [...document.querySelectorAll('.launcher-recent-item')].find((item) => (item.textContent || '').includes(${JSON.stringify(workspaceMarker)}));
    if (!node) return false;
    node.click();
    return true;
  `);
  if (!clicked) throw new Error('Could not reopen the disposable workspace from recents.');
  await waitFor('app shell after reopen', async () => (await client.execute(dom.bodyText)).includes('Library'));
}

async function navigateCreate(client) {
  if (!(await client.execute(dom.clickText('Create')))) throw new Error('Create navigation button was not available.');
  await waitFor('Create page', async () => (await client.execute(dom.bodyText)).includes('Create an asset family'));
}

async function verifyPrimaryNavigation(client) {
  const labels = ['Library', 'Create', 'Family Studio', 'Validate & Export', 'Collections', 'Settings'];
  const actual = await client.execute(`
    return [...document.querySelectorAll('.sidebar__nav > button')]
      .map((button) => button.querySelector('span')?.textContent?.trim() ?? '');
  `);
  if (JSON.stringify(actual) !== JSON.stringify(labels)) {
    throw new Error(`Primary navigation order changed: ${JSON.stringify(actual)}`);
  }

  const initiallyClosed = await client.execute("return document.querySelector('.sidebar__more')?.open === false;");
  if (!initiallyClosed) throw new Error('More tools must start collapsed on a primary page.');

  for (const label of labels) {
    const clicked = await client.execute(`
      const label = arguments[0];
      const matches = [...document.querySelectorAll('.sidebar__nav > button')]
        .filter((button) => button.querySelector('span')?.textContent?.trim() === label);
      if (matches.length !== 1 || matches[0].disabled) return false;
      matches[0].click();
      return true;
    `, [label]);
    if (!clicked) throw new Error(`Primary navigation link missing: ${label}`);
    await waitFor(`active navigation ${label}`, () => client.execute(`
      const label = arguments[0];
      const node = [...document.querySelectorAll('.sidebar__nav > button')]
        .find((button) => button.querySelector('span')?.textContent?.trim() === label);
      return node?.getAttribute('aria-current') === 'page' && node.classList.contains('is-active');
    `, [label]), 10_000);
  }

  if (!(await client.execute(`
    const summary = document.querySelector('.sidebar__more summary');
    if (!(summary instanceof HTMLElement)) return false;
    summary.click();
    return true;
  `))) throw new Error('More tools could not be expanded by pointer interaction.');
  await waitFor('More tools open by click', () => client.execute("return document.querySelector('.sidebar__more')?.open === true;"));

  if (!(await client.execute(`
    const summary = document.querySelector('.sidebar__more summary');
    if (!(summary instanceof HTMLElement)) return false;
    summary.focus();
    return document.activeElement === summary;
  `))) throw new Error('More tools summary could not receive keyboard focus.');
  await client.pressEnter();
  await waitFor('More tools closed by Enter', () => client.execute("return document.querySelector('.sidebar__more')?.open === false;"));
  await client.pressEnter();
  await waitFor('More tools opened by Enter', () => client.execute("return document.querySelector('.sidebar__more')?.open === true;"));
  await client.pressEnter();
  await waitFor('More tools closed before external navigation', () => client.execute("return document.querySelector('.sidebar__more')?.open === false;"));

  if (!(await client.execute(`
    const label = [...document.querySelectorAll('.sidebar__label')]
      .find((item) => item.textContent?.trim() === 'Active project');
    const link = label?.nextElementSibling;
    if (!(link instanceof HTMLButtonElement) || link.disabled) return false;
    link.click();
    return true;
  `))) throw new Error('Active project context navigation was not available.');

  await waitFor('catalog highlighted and specialist disclosure revealed', () => client.execute(`
    const details = document.querySelector('.sidebar__more');
    const catalog = [...document.querySelectorAll('.sidebar__more-links button')]
      .find((button) => button.querySelector('span')?.textContent?.trim() === 'Catalog Intake');
    return details?.open === true && catalog?.getAttribute('aria-current') === 'page';
  `), 10_000);

  if (!(await client.execute(`
    const button = [...document.querySelectorAll('.sidebar__more-links button')]
      .find((node) => node.querySelector('span')?.textContent?.trim() === 'Revision History');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  `))) throw new Error('Revision History specialist navigation was not available.');
  await waitFor('Revision History highlighted and revealed', () => client.execute(`
    const button = [...document.querySelectorAll('.sidebar__more-links button')]
      .find((node) => node.querySelector('span')?.textContent?.trim() === 'Revision History');
    return document.querySelector('.sidebar__more')?.open === true &&
      button?.getAttribute('aria-current') === 'page';
  `), 10_000);

  await navigateCreate(client);
  await waitFor('primary Create restored with collapsed More tools', () => client.execute(`
    const button = [...document.querySelectorAll('.sidebar__nav > button')]
      .find((node) => node.querySelector('span')?.textContent?.trim() === 'Create');
    const heading = document.querySelector('.page-header h1')?.textContent?.trim();
    return button?.getAttribute('aria-current') === 'page' &&
      document.querySelector('.sidebar__more')?.open === false &&
      heading === 'Create an asset family';
  `), 10_000);

  await client.screenshot('ux-navigation-desktop');
  result.checks.navigation = {
    primaryLabels: labels,
    pointerDisclosure: true,
    keyboardDisclosure: true,
    activeSpecialistAutoRevealed: true,
    specialistNavigation: true,
    createRestored: true
  };
}

async function verifyNarrowNavigation(client) {
  const buttonVisible = await client.execute(`
    const menu = document.querySelector('.titlebar__menu');
    return menu instanceof HTMLButtonElement && getComputedStyle(menu).display !== 'none';
  `);
  if (!buttonVisible) throw new Error('390px navigation menu is not visible.');

  if (!(await client.execute(`
    const menu = document.querySelector('.titlebar__menu');
    if (!(menu instanceof HTMLButtonElement)) return false;
    menu.click();
    return true;
  `))) throw new Error('390px navigation menu could not be opened.');

  await waitFor('390px sidebar open', () => client.execute(`
    return document.querySelector('.sidebar')?.classList.contains('is-open') === true &&
      document.querySelector('.sidebar-backdrop') !== null;
  `));
  await client.screenshot('ux-navigation-mobile-open');

  if (!(await client.execute(`
    const backdrop = document.querySelector('.sidebar-backdrop');
    if (!(backdrop instanceof HTMLButtonElement)) return false;
    backdrop.click();
    return true;
  `))) throw new Error('390px sidebar backdrop cannot close the menu.');

  await waitFor('390px sidebar closed', () => client.execute(`
    return document.querySelector('.sidebar')?.classList.contains('is-open') === false &&
      document.querySelector('.sidebar-backdrop') === null;
  `));
  result.checks.narrowNavigation = { menuVisible: true, open: true, close: true };
}

async function openTemplateBrowser(client, context) {
  const opened = await client.execute(`
    const node = document.querySelector('.template-picker__change');
    if (!(node instanceof HTMLButtonElement) || node.disabled || (node.textContent || '').trim() !== 'Change') return false;
    node.click();
    return true;
  `);
  if (!opened) throw new Error(`Template Change button was not available ${context}.`);
  await waitFor('template browser', async () => client.execute("return document.querySelector('.template-picker__browser')?.hidden === false;"));
}

async function selectExactTemplateCard(client, label) {
  const selection = await client.execute(`
    const label = arguments[0];
    const browser = document.querySelector('.template-picker__browser');
    if (!browser || browser.hidden) return { clicked: false, reason: 'template browser is closed' };
    const cards = [...browser.querySelectorAll('.template-picker__grid > button')];
    const matches = cards.filter((button) =>
      button.querySelector('.template-picker__card-top strong')?.textContent?.trim() === label
    );
    if (matches.length !== 1) {
      return { clicked: false, reason: 'expected one exact template card', matches: matches.length,
        available: cards.map((button) => button.querySelector('.template-picker__card-top strong')?.textContent?.trim()) };
    }
    if (matches[0].disabled) return { clicked: false, reason: 'matching template is disabled' };
    matches[0].click();
    return { clicked: true, label };
  `, [label]);
  if (!selection?.clicked) throw new Error(`Could not select exact template: ${JSON.stringify(selection)}`);
}

async function verifySelectedTemplateDraft(client, label) {
  try {
    await waitFor(`${label} current draft`, async () => client.execute(`
      const label = arguments[0];
      const selected = document.querySelector('.template-picker__identity strong')?.textContent?.trim();
      const draft = document.querySelector('.create-preview .panel-heading strong')?.textContent?.trim();
      return selected === label && draft === label;
    `, [label]));
  } catch (error) {
    let diagnostic;
    try {
      diagnostic = await client.execute(`
        return {
          selectedTemplate: document.querySelector('.template-picker__identity strong')?.textContent?.trim() ?? null,
          currentDraft: document.querySelector('.create-preview .panel-heading strong')?.textContent?.trim() ?? null,
          templateBrowserOpen: document.querySelector('.template-picker__browser')?.hidden === false,
          templateSearch: document.querySelector('#template-search')?.value ?? null,
          currentMessage: document.querySelector('.create-primary .message-line')?.textContent?.trim() ?? null,
          templateLabels: [...document.querySelectorAll('.template-picker__grid > button')]
            .map((button) => button.querySelector('.template-picker__card-top strong')?.textContent?.trim()),
          pageHeading: document.querySelector('.page-header h1')?.textContent?.trim() ?? null
        };
      `);
    } catch (diagnosticError) {
      diagnostic = { readError: errorText(diagnosticError) };
    }
    result.checks.templateFlowDiagnostic = { expected: label, ...diagnostic };
    try {
      result.checks.templateFailureScreenshot = await client.screenshot('template-flow-failure');
    } catch (screenshotError) {
      result.checks.templateFailureScreenshotError = errorText(screenshotError);
    }
    throw new Error(`Template selection did not produce the expected draft: ${JSON.stringify(result.checks.templateFlowDiagnostic)}. ${errorText(error)}`);
  }
}

async function verifyTemplateFlow(client) {
  const collapsed = await client.execute("return document.querySelector('.template-picker__browser')?.hidden === true;");
  if (!collapsed) throw new Error('Template browser is not collapsed by default.');

  await openTemplateBrowser(client, 'before sword selection');

  if (!(await client.execute(dom.setInputById('template-search', 'sword')))) throw new Error('Template search field was not available.');
  await selectExactTemplateCard(client, 'Straight-Blade Sword');
  await verifySelectedTemplateDraft(client, 'Straight-Blade Sword');

  const localAction = await client.execute(dom.bodyText);
  if (!localAction.includes('Create family & open Studio')) throw new Error('Local template primary action is not task-oriented.');

  await openTemplateBrowser(client, 'after sword selection');
  if (!(await client.execute(dom.setInputById('template-search', 'axe')))) throw new Error('Template search field was not available for axe selection.');
  await selectExactTemplateCard(client, 'Single-Bit Utility Axe');
  await verifySelectedTemplateDraft(client, 'Single-Bit Utility Axe');
  if (!(await client.execute(dom.clickText('Continue')))) throw new Error('Guided Continue button was not available.');
  await waitFor('Generate directions action', async () => (await client.execute(dom.bodyText)).includes('Generate directions'));

  result.checks.templateFlow = true;
  result.checks.desktopOverflow = await assertNoHorizontalOverflow(client);
  if (!result.checks.desktopOverflow) throw new Error('Desktop Create page has horizontal overflow.');
}

async function runGuidedSave(client) {
  if (!(await client.execute(dom.clickText('Generate directions')))) throw new Error('Generate directions button was not available.');
  await waitFor('direction cards', async () => client.execute("return document.querySelectorAll('.direction-card').length >= 2;"), 30_000);

  const rated = await client.execute(`
    const card = document.querySelector('.direction-card');
    const star = card?.querySelector('button[aria-label="5 stars"]');
    if (!star || star.disabled) return false;
    star.click();
    return true;
  `);
  if (!rated) throw new Error('Could not rate the first direction.');

  await waitFor('enabled Use this direction', async () => client.execute(`
    return [...document.querySelectorAll('.direction-card button')].some((node) => (node.textContent || '').includes('Use this direction') && !node.disabled);
  `));
  if (!(await client.execute(dom.clickText('Use this direction')))) throw new Error('Could not accept a direction.');
  await waitFor('chosen direction', async () => (await client.execute(dom.bodyText)).includes('Chosen direction'));

  const previewRefinement = await client.execute(`
    const node = [...document.querySelectorAll('button')].find((button) => (button.textContent || '').trim().startsWith('Preview:') && !button.disabled);
    if (!node) return false;
    node.click();
    return true;
  `);
  if (previewRefinement) {
    await waitFor('Accept refinement', async () => (await client.execute(dom.bodyText)).includes('Accept refinement'));
    if (!(await client.execute(dom.clickText('Accept refinement')))) throw new Error('Could not accept the refinement.');
  }

  await waitFor('Review & Save', async () => client.execute(`
    return [...document.querySelectorAll('button')].some((node) => (node.textContent || '').includes('Review & Save') && !node.disabled);
  `));
  if (!(await client.execute(dom.clickText('Review & Save')))) throw new Error('Could not open final review.');
  await waitFor('Save family & open Studio', async () => (await client.execute(dom.bodyText)).includes('Save family & open Studio'));
  if (!(await client.execute(dom.clickText('Save family & open Studio')))) throw new Error('Could not save the guided family.');
  await waitFor('Family Studio after save', async () => (await client.execute(dom.bodyText)).includes('Family Studio'), 30_000);

  const studioText = await client.execute(dom.bodyText);
  if (!studioText.includes('Single-Bit Utility Axe')) throw new Error('Saved axe family is not visible in Studio.');
  await waitFor('native workspace autosave', async () => (await client.execute(dom.bodyText)).includes('ready clean'), 15_000);
  result.checks.guidedSave = true;
}

async function tryNarrowEmulation(client, verifyNavigation = false) {
  const response = await client.cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false
  });
  if (!response.ok) {
    result.checks.narrow = { supported: false, status: response.status };
    return;
  }

  const viewport = await client.execute(`
    const root = document.documentElement;
    const viewportWidth = root.clientWidth;
    const describe = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const classes = [...element.classList].slice(0, 3).join('.');
      return {
        selector: element.id ? '#' + element.id : element.tagName.toLowerCase() + (classes ? '.' + classes : ''),
        left: Math.round(rect.left * 100) / 100,
        right: Math.round(rect.right * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflowX: style.overflowX,
        position: style.position
      };
    };
    const offenders = [...document.querySelectorAll('body *')]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.right > viewportWidth + 1 || rect.left < -1;
      })
      .map(describe)
      .sort((a, b) => Math.max(b.right - viewportWidth, -b.left) - Math.max(a.right - viewportWidth, -a.left))
      .slice(0, 20);
    return {
      width: window.innerWidth,
      clientWidth: viewportWidth,
      scrollWidth: root.scrollWidth,
      overflow: root.scrollWidth > viewportWidth + 1,
      offenders
    };
  `);

  result.checks.narrow = { supported: true, ...viewport };
  await client.screenshot('create-narrow');
  try {
    if (viewport.width > 410 || viewport.overflow) {
      throw new Error(`Narrow emulation failed: ${JSON.stringify(viewport)}`);
    }
    if (verifyNavigation) await verifyNarrowNavigation(client);
    await visualCheckpoint('create-narrow-390');
  } finally {
    await client.cdp('Emulation.clearDeviceMetricsOverride', {});
  }
}

async function cleanupOwnedResources() {
  const cleanup = { firstSession: 'not-run', secondSession: 'not-run', driver: 'not-run', portsFree: false };
  if (firstSession) {
    try {
      await firstSession.close();
      cleanup.firstSession = 'closed';
    } catch (error) {
      cleanup.firstSession = 'failed';
      cleanup.firstSessionError = errorText(error);
    }
    firstSession = null;
  }
  if (secondSession) {
    try {
      await secondSession.close();
      cleanup.secondSession = 'closed';
    } catch (error) {
      cleanup.secondSession = 'failed';
      cleanup.secondSessionError = errorText(error);
    }
    secondSession = null;
  }
  if (ownedDriver) {
    try {
      cleanup.driver = await stopOwnedProcess(ownedDriver, 5_000);
      await assertPortAvailable(driverPort);
      await assertPortAvailable(nativePort);
      cleanup.portsFree = true;
    } catch (error) {
      cleanup.driver = 'failed';
      cleanup.driverError = errorText(error);
    }
    ownedDriver = null;
  }
  result.cleanup = cleanup;
  const cleanupFailures = [cleanup.firstSession, cleanup.secondSession, cleanup.driver]
    .some((value) => value === 'failed');
  if (cleanupFailures || (driverPort && !cleanup.portsFree)) throw new Error('Owned acceptance cleanup did not verify successfully.');
}

async function writeEvidence() {
  if (!evidenceDir) throw new Error('Evidence directory was not initialized.');
  result.finishedAt = new Date().toISOString();
  result.driver = {
    ...(result.driver ?? {}),
    stdout: boundedText(driverStdout),
    stderr: boundedText(driverStderr)
  };
  result.workspaceRetained = await exists(workspacePath);
  result.evidenceDir = evidenceDir;
  const stage = result.stages['evidence-write'];
  if (stage) {
    stage.status = 'completed';
    stage.finishedAt = result.finishedAt;
  }
  await writeFile(path.join(evidenceDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
}

async function main() {
  if (isDoctor) return doctor();

  try {
    evidenceDir = await runStage('evidence-init', () => createEvidenceDirectory(artifactsRoot, runId));
    await runStage('preflight', preflightIdentity);

    await runStage('driver-start', startDriver);

    firstSession = sessionClient(await createSession());
    await runStage('startup-probe', async () => {
      const snapshot = await captureStartupSnapshot(firstSession);
      await visualCheckpoint('native-launcher');
      return snapshot;
    });

    if (isStartupProbe) {
      result.ok = true;
    } else if (isNavigationOnly) {
      await runStage('workspace-create', () => createDisposableWorkspace(firstSession));
      await runStage('navigation-probe', () => verifyPrimaryNavigation(firstSession));
      await runStage('narrow-probe', async () => {
        await tryNarrowEmulation(firstSession, true);
        if (result.checks.narrow?.supported !== true ||
            result.checks.narrow.overflow !== false ||
            result.checks.narrow.width > 410 ||
            result.checks.narrowNavigation?.open !== true ||
            result.checks.narrowNavigation?.close !== true) {
          throw new Error('Navigation-only acceptance requires real 390px CDP emulation and an opening/closing sidebar.');
        }
      });
      result.ok = true;
    } else if (isOutpostProduction) {
      const { createOutpostProduction, updateOutpostProduction, reopenOutpostProduction } = await import('./windows-outpost-production.mjs');
      const evidence = result.checks.outpostProduction;
      const context = {
        client: firstSession, evidenceDir, repoRoot, workspacePath, runId,
        sourceHead: expectedHead, sourceTree: evidence.sourceTree, collectionName: evidence.collectionName, python: productionPython
      };
      await runStage('workspace-create', () => createDisposableWorkspace(firstSession));
      evidence.baseline = await runStage('outpost-baseline', () => createOutpostProduction(context));
      evidence.update = await runStage('outpost-update', () => updateOutpostProduction(context, evidence.baseline));
      await runStage('first-close', async () => {
        await firstSession.close();
        firstSession = null;
        await new Promise(resolve => setTimeout(resolve, 500));
      });
      await runStage('relaunch', async () => {
        secondSession = sessionClient(await createSession());
        await openRecentWorkspace(secondSession);
      });
      evidence.reopened = await runStage('outpost-reopen', () => reopenOutpostProduction({ ...context, client: secondSession }, evidence.update));
      result.ok = true;
    } else if (isFamilyProduction) {
      const { createFamilyProduction, reopenFamilyProduction } = await import('./windows-family-production.mjs');
      const evidence = result.checks.familyProduction;
      const context = {
        client: firstSession, evidenceDir, repoRoot, workspacePath, runId,
        sourceHead: expectedHead, sourceTree: evidence.sourceTree,
        appSha256: result.identity.appSha256, python: productionPython
      };
      await runStage('workspace-create', () => createDisposableWorkspace(firstSession));
      evidence.fresh = await runStage('family-fresh', () => createFamilyProduction(context));
      await runStage('first-close', async () => {
        await firstSession.close(); firstSession = null;
        await new Promise(resolve => setTimeout(resolve, 500));
      });
      await runStage('relaunch', async () => {
        secondSession = sessionClient(await createSession());
        await openRecentWorkspace(secondSession);
      });
      evidence.reopened = await runStage('family-reopened', () => reopenFamilyProduction({ ...context, client: secondSession }, evidence.fresh));
      result.ok = true;
    } else {
      await runStage('workspace-create', () => createDisposableWorkspace(firstSession));
    await navigateCreate(firstSession);
    await runStage('template-flow', async () => {
      await verifyTemplateFlow(firstSession);
      await visualCheckpoint('create-template');
    });
    await firstSession.screenshot('create-desktop');
    await runStage('narrow-probe', () => tryNarrowEmulation(firstSession));
    await firstSession.screenshot('create-after-narrow');
    await runStage('guided-save', async () => {
      await runGuidedSave(firstSession);
      await visualCheckpoint('studio-after-save');
    });
    await firstSession.screenshot('studio-before-relaunch');

    await runStage('first-close', async () => {
      await firstSession.close();
      firstSession = null;
      await new Promise((resolve) => setTimeout(resolve, 500));
    });

    await runStage('relaunch', async () => {
      secondSession = sessionClient(await createSession());
      await openRecentWorkspace(secondSession);

      // activeFamilyId is transient navigation state and is intentionally excluded
      // from native source identity. Re-select the persisted family from Library
      // instead of assuming the same in-memory active family survives reopen.
      if (!(await secondSession.execute(dom.clickText('Library')))) throw new Error('Library navigation was not available after reopen.');
      await waitFor('persisted selected family in Library', async () => secondSession.execute(`
        return [...document.querySelectorAll('.family-row')].some((row) => {
          const text = row.textContent || '';
          const status = row.querySelector('.status-pill')?.textContent || '';
          return text.includes('Single-Bit Utility Axe') && status.trim() === 'family selected';
        });
      `));
      await visualCheckpoint('library-after-relaunch');
      const openedPersistedFamily = await secondSession.execute(`
        const row = [...document.querySelectorAll('.family-row')].find((entry) => {
          const text = entry.textContent || '';
          const status = entry.querySelector('.status-pill')?.textContent || '';
          return text.includes('Single-Bit Utility Axe') && status.trim() === 'family selected';
        });
        const button = row?.querySelector('.family-row__actions .text-button');
        if (!(button instanceof HTMLButtonElement)) return false;
        button.click();
        return true;
      `);
      if (!openedPersistedFamily) throw new Error('Persisted selected family could not be reopened from Library.');

      await waitFor('saved family after reopen', async () => {
        const text = await secondSession.execute(dom.bodyText);
        return text.includes('Family Studio') && text.includes('Single-Bit Utility Axe');
      });
      const persistedRating = await secondSession.execute(`
        return [...document.querySelectorAll('.candidate-card')].some((card) =>
          card.querySelector('.candidate-card__selected') &&
          card.querySelector('button[aria-label="5 stars"][aria-checked="true"]')
        );
      `);
      result.checks.reopen = {
        familyVisible: true,
        selectedFamilyReopenedFromLibrary: true,
        selectedFiveStarCandidateVisible: Boolean(persistedRating)
      };
      if (!persistedRating) throw new Error('Reopened selected family did not show the persisted five-star candidate.');
      await visualCheckpoint('studio-persisted-selection');
      await secondSession.screenshot('studio-after-relaunch');
    });

      result.ok = true;
    }
  } catch (error) {
    primaryError = error;
    result.ok = false;
    result.primaryError = errorText(error);
  }

  try {
    await runStage('cleanup', cleanupOwnedResources);
  } catch (error) {
    result.secondaryErrors.push({ stage: 'cleanup', error: errorText(error) });
    if (!primaryError) {
      primaryError = preservePrimaryError(primaryError, error);
      result.ok = false;
      result.primaryError = errorText(error);
    }
  }

  try {
    await runStage('final-identity', finalIdentity);
  } catch (error) {
    result.secondaryErrors.push({ stage: 'final-identity', error: errorText(error) });
    if (!primaryError) {
      primaryError = preservePrimaryError(primaryError, error);
      result.ok = false;
      result.primaryError = errorText(error);
    }
  }

  try {
    await runStage('evidence-write', writeEvidence);
  } catch (error) {
    result.secondaryErrors.push({ stage: 'evidence-write', error: errorText(error) });
    if (!primaryError) {
      primaryError = preservePrimaryError(primaryError, error);
      result.ok = false;
      result.primaryError = errorText(error);
    }
  }

  result.finishedAt ??= new Date().toISOString();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (primaryError) process.exitCode = 1;
}

await main();
