/**
 * Bounded Edge browser-recovery navigation acceptance.
 * Uses an already installed Playwright module and Edge binary supplied by the caller.
 * Launches a private headless Edge context and a loopback-only Vite preview.
 * Does not create, edit, or assert native workspace durability.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';

const repoRoot = process.cwd();
const playwrightPath = process.env.PLAYWRIGHT_PATH;
const edgePath = process.env.PERF_BROWSER_EXECUTABLE;
const expectedHead = process.env.FORGE_BROWSER_EXPECTED_HEAD;
const expectedBranch = process.env.FORGE_BROWSER_EXPECTED_BRANCH;
const runId = 'edge-ux-' + new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + randomBytes(4).toString('hex');
const evidenceDir = path.join(repoRoot, 'artifacts', 'edge-navigation', runId);
const url = 'http://127.0.0.1:3140/';
const report = {
  runId,
  mode: 'edge-browser-recovery-navigation',
  expectedHead,
  expectedBranch,
  url,
  checks: {},
  cleanup: {},
  ok: false,
  startedAt: new Date().toISOString()
};
let server;
let serverExit;
let serverOutput = '';
let browser;
let primaryError;

function git(args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error('Git preflight failed: ' + args.join(' '));
  return result.stdout.trim();
}

async function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      probe.close(error => error ? reject(error) : resolve());
    });
  });
}

async function waitFor(condition, description, duration = 15000) {
  const deadline = Date.now() + duration;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await condition();
      if (last) return last;
    } catch (error) { last = String(error); }
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  throw new Error('Timed out waiting for ' + description + ': ' + JSON.stringify(last));
}

async function closeServer() {
  if (!server) return;
  if (server.exitCode === null && server.signalCode === null && !server.kill('SIGTERM')) {
    throw new Error('Could not signal the owned Vite preview process.');
  }
  let timer;
  try {
    await Promise.race([
      serverExit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Owned Vite preview did not exit')), 7000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
  await assertPortFree(3140);
  report.cleanup.previewStopped = true;
}

async function checkOpen(page, expected, label) {
  await waitFor(
    () => page.locator('.sidebar__more').evaluate((element, open) => element.open === open, expected),
    label
  );
}

async function main() {
  assert(playwrightPath && path.isAbsolute(playwrightPath), 'PLAYWRIGHT_PATH must be an installed absolute Playwright module path.');
  assert(edgePath && path.isAbsolute(edgePath), 'PERF_BROWSER_EXECUTABLE must be the absolute Edge executable path.');
  assert(expectedHead && /^[a-f0-9]{40}$/.test(expectedHead), 'An exact expected Git head is required.');
  assert(expectedBranch, 'An expected Git branch is required.');
  await stat(edgePath);
  const origin = git(['remote', 'get-url', 'origin']);
  assert.match(origin, /^(?:https:\/\/github\.com\/|git@github\.com:)nobodyproduction5885\/app-3d-asset-forge(?:\.git)?$/i,
    'Expected the public Asset Forge repository as origin.');
  assert.equal(git(['rev-parse', 'HEAD']), expectedHead);
  assert.equal(git(['branch', '--show-current']), expectedBranch);
  await assertPortFree(3140);
  const { chromium } = createRequire(import.meta.url)(playwrightPath);
  assert(chromium?.launch, 'Supplied Playwright module has no Chromium launcher.');

  const vite = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  await stat(vite);
  server = spawn(process.execPath, [vite, 'preview', '--host', '127.0.0.1', '--port', '3140', '--strictPort'], {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  serverExit = new Promise(resolve => server.once('close', (code, signal) => resolve({ code, signal })));
  server.stdout.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-4000); });
  server.stderr.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-4000); });
  await waitFor(async () => {
    if (server.exitCode !== null) throw new Error('Preview exited early: ' + serverOutput);
    const response = await fetch(url);
    return response.ok ? response : false;
  }, 'owned Vite preview');

  browser = await chromium.launch({ headless: true, executablePath: edgePath, args: ['--no-first-run'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.locator('.app-shell').waitFor({ timeout: 15000 });
  assert((await page.locator('.titlebar__status').innerText()).includes('Browser Recovery / Sandbox'));
  report.checks.browserRecovery = true;
  report.browserVersion = browser.version();

  const labels = ['Library', 'Create', 'Family Studio', 'Validate & Export', 'Collections', 'Settings'];
  const actual = await page.locator('.sidebar__nav > button span').allTextContents();
  assert.deepEqual(actual.map(label => label.trim()), labels);
  const disclosure = page.locator('.sidebar__more');
  await checkOpen(page, false, 'initially closed More tools');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  for (const label of labels) {
    const button = nav.getByRole('button', { name: label, exact: true });
    await button.click();
    await waitFor(async () => (await button.getAttribute('aria-current')) === 'page', 'active ' + label);
  }
  report.checks.primaryNavigation = labels;

  const summary = page.locator('.sidebar__more summary');
  await summary.click();
  await checkOpen(page, true, 'pointer open');
  await summary.focus();
  await page.keyboard.press('Enter');
  await checkOpen(page, false, 'keyboard close');
  await page.keyboard.press('Enter');
  await checkOpen(page, true, 'keyboard reopen');
  await page.keyboard.press('Enter');
  await checkOpen(page, false, 'collapse before specialist context');
  report.checks.pointerKeyboardDisclosure = true;

  const contextLink = page.locator('.sidebar__context .sidebar__label').filter({ hasText: 'Active project' })
    .locator('xpath=following-sibling::button[1]');
  await contextLink.click();
  const catalog = page.locator('.sidebar__more-links button').filter({ hasText: 'Catalog Intake' });
  await waitFor(async () => (await disclosure.evaluate(element => element.open)) &&
    (await catalog.getAttribute('aria-current')) === 'page', 'auto-revealed Catalog Intake');
  const revision = page.locator('.sidebar__more-links button').filter({ hasText: 'Revision History' });
  await revision.click();
  await waitFor(async () => (await revision.getAttribute('aria-current')) === 'page' &&
    (await disclosure.evaluate(element => element.open)), 'Revision History');
  await nav.getByRole('button', { name: 'Create', exact: true }).click();
  await checkOpen(page, false, 'collapsed More tools after primary navigation');
  await page.getByRole('heading', { name: 'Create an asset family' }).waitFor({ timeout: 15000 });
  report.checks.specialistAutoReveal = true;
  await page.screenshot({ path: path.join(evidenceDir, 'edge-desktop.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => ({
    viewport: window.innerWidth,
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));
  assert.equal(overflow.viewport, 390);
  assert(overflow.scrollWidth <= overflow.clientWidth + 1, JSON.stringify(overflow));
  const menu = page.getByRole('button', { name: 'Toggle navigation' });
  assert(await menu.isVisible());
  await menu.click();
  await waitFor(() => page.locator('.sidebar.is-open').isVisible(), 'mobile drawer open');
  await page.screenshot({ path: path.join(evidenceDir, 'edge-mobile-open.png') });
  // The fixed backdrop spans the viewport but is intentionally behind the
  // 250px sidebar. Clicking its geometric center targets the sidebar, not the
  // visible overlay. Require a real pointer hit in the uncovered area.
  await waitFor(() => page.locator('.sidebar.is-open').evaluate(
    element => Math.abs(element.getBoundingClientRect().left) < 1
  ), 'fully opened mobile sidebar');
  const backdropPoint = await page.evaluate(() => {
    const backdrop = document.querySelector('button.sidebar-backdrop');
    const sidebar = document.querySelector('aside.sidebar.is-open');
    if (!(backdrop instanceof HTMLButtonElement) || !(sidebar instanceof HTMLElement)) {
      return { valid: false, reason: 'mobile backdrop or open sidebar missing' };
    }
    const overlay = backdrop.getBoundingClientRect();
    const panel = sidebar.getBoundingClientRect();
    const exposedLeft = Math.max(overlay.left, panel.right);
    const visibleWidth = overlay.right - exposedLeft;
    if (visibleWidth < 20 || overlay.height < 20) {
      return { valid: false, reason: 'backdrop has no usable exposed area', visibleWidth };
    }
    const x = (exposedLeft + overlay.right) / 2;
    const y = overlay.top + overlay.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { valid: hit === backdrop, x, y, visibleWidth,
      hitTag: hit?.tagName ?? null, hitClass: typeof hit?.className === 'string' ? hit.className : null };
  });
  assert(backdropPoint?.valid, 'Visible backdrop cannot receive a genuine pointer click: ' + JSON.stringify(backdropPoint));
  await page.mouse.click(backdropPoint.x, backdropPoint.y);
  await waitFor(async () => !(await page.locator('.sidebar').evaluate(element => element.classList.contains('is-open'))), 'mobile drawer close');
  await page.screenshot({ path: path.join(evidenceDir, 'edge-mobile-closed.png') });
  assert.deepEqual(errors, [], 'Browser page errors observed');
  report.checks.mobile = { ...overflow, openClose: true, backdropHitTest: true, visibleBackdropWidth: backdropPoint.visibleWidth };
  report.checks.pageErrors = errors;
  await context.close();
  await browser.close();
  browser = null;
}

try {
  await mkdir(path.dirname(evidenceDir), { recursive: true });
  await mkdir(evidenceDir);
  await main();
} catch (error) {
  primaryError = error;
  report.error = error instanceof Error ? error.stack ?? error.message : String(error);
} finally {
  if (browser) {
    try { await browser.close(); } catch (error) {
      report.cleanup.browserError = String(error);
      primaryError ??= error;
    }
  }
  try { await closeServer(); } catch (error) {
    report.cleanup.previewError = String(error);
    primaryError ??= error;
  }
  report.ok = !primaryError;
  if (!report.ok) report.previewOutput = serverOutput;
  report.finishedAt = new Date().toISOString();
  await writeFile(path.join(evidenceDir, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (primaryError) process.exitCode = 1;
}
