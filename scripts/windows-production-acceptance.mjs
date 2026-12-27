// Shared native production acceptance mechanics; no application state/API injection.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnOwnedProcess, stopOwnedProcess } from './windows-desktop-acceptance-lib.mjs';

export async function waitUntil(description, probe, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${description}. Last observation: ${JSON.stringify(last)}`);
}

export async function clickButton(client, text, selector = 'button') {
  const clicked = await client.execute(`
    const node = [...document.querySelectorAll(arguments[1])].find(element =>
      (element.textContent || '').trim() === arguments[0] && !element.disabled);
    if (!node) return false;
    node.click(); return true;
  `, [text, selector]);
  assert.ok(clicked, `Enabled ${text} button was unavailable`);
}

export async function verifiedJsonFile(file) {
  const info = await lstat(file);
  assert.ok(info.isFile() && !info.isSymbolicLink(), `Expected ordinary evidence file: ${file}`);
  const bytes = await readFile(file);
  assert.equal(bytes.byteLength, info.size, `Evidence file changed while reading: ${file}`);
  return { path: file, bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), value: JSON.parse(bytes.toString('utf8')) };
}

export async function configureDownload(client, directory) {
  let downloadMethod = null;
  const attempts = [];
  for (const method of ['Browser.setDownloadBehavior', 'Page.setDownloadBehavior']) {
    const response = await client.cdp(method, { behavior: 'allow', downloadPath: directory });
    attempts.push({ method, response });
    if (response.ok && !response.payload?.value?.error) { downloadMethod = method; break; }
  }
  await writeFile(path.join(directory, 'download-setup.json'), JSON.stringify(attempts, null, 2), { flag: 'wx' });
  assert.ok(downloadMethod, 'Native WebView2 download routing is unavailable; no export was attempted');
  return downloadMethod;
}

export async function waitForArchive(directory, suffix) {
  return waitUntil('native production download', async () => {
    const files = await readdir(directory);
    if (files.some(name => name.endsWith('.crdownload') || name.endsWith('.tmp'))) return false;
    const archives = files.filter(name => name.endsWith(suffix));
    assert.ok(archives.length <= 1, 'More than one archive was downloaded');
    return archives.length === 1 ? path.join(directory, archives[0]) : false;
  }, 60_000);
}

export async function runPythonVerifier(context, args, directory) {
  const owned = spawnOwnedProcess(context.python, args, { cwd: context.repoRoot, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  let stdout = ''; let stderr = ''; let timer; let exit; let failure;
  owned.child.stdout.on('data', chunk => { stdout += chunk; });
  owned.child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    await owned.startup;
    exit = await Promise.race([owned.exit, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Independent archive verification exceeded 120 seconds')), 120_000);
    })]);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    clearTimeout(timer);
    try {
      if (owned.child.exitCode === null && owned.child.signalCode === null) await stopOwnedProcess(owned);
    } finally {
      await writeFile(path.join(directory, 'verification-process.json'), JSON.stringify({
        python: context.python, args, pid: owned.child.pid, exit, stdout, stderr,
        ...(failure ? { error: String(failure) } : {})
      }, null, 2), { flag: 'wx' });
    }
  }
  assert.equal(exit.code, 0, `Independent production archive verification failed: ${stderr}`);
  return { stdout, stderr, exit };
}
