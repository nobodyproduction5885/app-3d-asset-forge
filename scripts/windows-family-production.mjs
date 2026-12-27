// Invoked by windows-desktop-acceptance.mjs --family-production.
// Real native UI authoring/rendering/export only; immutable receipts are read afterward.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, lstat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256File } from './windows-desktop-acceptance-lib.mjs';
import { clickButton, waitUntil, verifiedJsonFile, configureDownload, waitForArchive, runPythonVerifier } from './windows-production-acceptance.mjs';
export const expectedKeys = ['bound-stone-used', 'forged-iron-used', 'forged-steel-new'];
export const expectedSelections = [
  { construction: 'bound-stone', condition: 'used', assetState: 'complete' },
  { construction: 'forged-iron', condition: 'used', assetState: 'complete' },
  { construction: 'forged-steel', condition: 'new', assetState: 'complete' }
];

// Family packages deliberately round finite numbers to six decimals in core/hash.ts.
// Native revision identity keeps full precision; never use this for native byte hashes.
export function packageIdentityJson(value) {
  return JSON.parse(JSON.stringify(value, (_key, entry) =>
    typeof entry === 'number' && Number.isFinite(entry) ? Math.round(entry * 1_000_000) / 1_000_000 : entry));
}

export function assertFamilyIdentity(verified) {
  const { manifest: manifest, recipe } = verified;
  assert.equal(manifest.schemaVersion, '3.0', 'Expected production v3 manifest');
  assert.equal(manifest.familySlug, 'hafted-axe-single-bit-utility', 'Wrong production family');
  assert.equal(recipe.spec.family.classification.archetype, 'axe', 'Wrong family archetype');
  assert.equal(recipe.spec.family.familySlug, manifest.familySlug, 'Recipe family slug differs');
  assert.equal(recipe.spec.family.familyId, manifest.familyId, 'Recipe family identity differs');
  assert.equal(recipe.selectedCandidate.id, manifest.candidateId, 'Recipe candidate differs');
  assert.equal(recipe.selectedCandidate.seed, manifest.candidateSeed, 'Recipe candidate seed differs');
  assert.equal(recipe.selectedCandidate.grammar, undefined, 'Grammar candidate exceeds production ceiling');
  assert.equal(manifest.targetProfile, 'unity-hdrp-realtime', 'Wrong production target');
  assert.equal(manifest.quality, 'game-ready', 'Wrong production quality');
  assert.equal(manifest.generatorStage, 'realtime-production');
  assert.equal(manifest.technicalEligibility, 'passed');
  assert.equal(manifest.approvalStatus, 'eligible-for-review');
  assert.equal(manifest.packageDisposition, 'ordinary-review', 'Diagnostic package is not eligible');
  assert.equal(manifest.requiredFileNameSuffix, undefined);
  assert.equal(manifest.humanArtApproval, 'pending-human-review');
  assert.equal(manifest.nativeEngineAcceptance, 'pending');
  assert.equal(manifest.projectAcceptance, 'pending');
  assert.equal(manifest.renderEnvironment.provider, 'asset-forge-browser-evidence');
  assert.equal(manifest.familyReview.board.providerClassification, 'production-webgl');
  assert.equal(manifest.familyReview.board.renderEnvironment.provider, 'browser-family-board-webgl');
  assert.deepEqual(manifest.variants.map(v => v.variantKey), expectedKeys, 'Wrong exact variant keys/order');
  assert.deepEqual(manifest.variants.map(v => v.selection), expectedSelections, 'Wrong exact selections');
  for (const variant of manifest.variants) {
    assert.equal(variant.assetState, 'complete');
    assert.deepEqual(variant.lods.map(lod => lod.level), [0, 1, 2], 'Expected exact three LODs');
    assert.deepEqual(variant.lods.map(lod => lod.path), [0, 1, 2].map(level =>
      `models/${variant.variantKey}/complete/lod${level}.glb`), 'Unexpected model path');
  }
}

export function assertFamilyNativeBinding(verified, native) {
  assertFamilyIdentity(verified);
  const { manifest, recipe } = verified;
  const { index, source, record, revision, sourceSha256, sourceBytes } = native;
  const binding = record.binding;
  assert.equal(source.kind, 'asset-forge-family-source');
  assert.equal(source.family.id, manifest.familyId);
  assert.equal(source.family.selectedCandidateId, manifest.candidateId, 'Native selected candidate differs');
  assert.deepEqual(packageIdentityJson(source.family.spec), recipe.spec, 'Native spec differs from exported recipe');
  const candidates = source.family.candidates.filter(candidate => candidate.id === manifest.candidateId);
  assert.equal(candidates.length, 1, 'Native candidate is absent or duplicated');
  assert.deepEqual(packageIdentityJson(candidates[0]), recipe.selectedCandidate, 'Native candidate differs from recipe');
  assert.equal(binding.workspaceId, index.workspaceId, 'Build belongs to another workspace');
  for (const [key, expected] of Object.entries({
    buildId: manifest.buildId, recipeChecksum: manifest.recipeChecksum,
    manifestChecksum: verified.manifestSha256, packageChecksum: verified.archiveSha256,
    target: manifest.targetProfile, quality: manifest.quality, technicalEligibility: 'passed',
    humanApproval: 'pending-human-review', engineAcceptance: 'pending', projectAcceptance: 'pending'
  })) assert.deepEqual(binding[key], expected, `Native build binding differs: ${key}`);
  assert.deepEqual(packageIdentityJson(record.buildRecord.manifest), manifest, 'Native build manifest differs');
  assert.equal(revision.revisionId, binding.revisionId, 'Build revision differs');
  assert.equal(revision.sourceRootHash, binding.sourceRootHash, 'Build source root differs');
  const sourcePath = `source/families/${manifest.familyId}.forgeasset.json`;
  const objects = revision.contentObjects.filter(object => object.sourcePath === sourcePath);
  assert.equal(objects.length, 1, 'Revision family object is absent or duplicated');
  assert.deepEqual(objects[0], {
    sourcePath, kind: 'family', sha256: sourceSha256, byteLength: sourceBytes,
    objectPath: `revisions/objects/sha256/${sourceSha256.slice(0, 2)}/${sourceSha256}.json`
  }, 'Revision does not bind saved family bytes');
}

export function assertFamilyReopen(fresh, reopened) {
  assertFamilyIdentity(reopened);
  assert.equal(reopened.archiveSha256, fresh.archiveSha256, 'Reopened cached archive bytes differ');
  assert.deepEqual(reopened.manifest, fresh.manifest, 'Reopened manifest differs');
  assert.deepEqual(reopened.recipe, fresh.recipe, 'Reopened recipe differs');
}

const familySlug = 'hafted-axe-single-bit-utility';
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2), { flag: 'wx' });

export function canonicalHash(value) {
  const normalize = input => {
    if (input === null || typeof input === 'string' || typeof input === 'boolean') return input;
    if (typeof input === 'number') { assert.ok(Number.isFinite(input)); return Object.is(input, -0) ? 0 : input; }
    if (Array.isArray(input)) return input.map(normalize);
    assert.equal(typeof input, 'object', 'Unsupported canonical value');
    return Object.fromEntries(Object.keys(input).sort().map(key => [key, normalize(input[key])]));
  };
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}

async function workspaceJson(workspacePath, relative) {
  assert.ok(!path.isAbsolute(relative) && !relative.includes('\\'), 'Expected portable relative native path');
  const segments = relative.split('/');
  for (const segment of segments) assert.match(segment, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Unsafe native path');
  let current = workspacePath;
  for (const segment of ['', ...segments.slice(0, -1)]) {
    if (segment) current = path.join(current, segment);
    const info = await lstat(current);
    assert.ok(info.isDirectory() && !info.isSymbolicLink(), `Expected ordinary workspace directory: ${current}`);
  }
  return verifiedJsonFile(path.join(workspacePath, ...segments));
}

export async function readFamilyNativeBinding(workspacePath, verified) {
  assertFamilyIdentity(verified);
  for (const id of [verified.manifest.familyId, verified.manifest.buildId]) assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
  const index = await workspaceJson(workspacePath, 'workspace.forgeworkspace.json');
  const sourcePath = `source/families/${verified.manifest.familyId}.forgeasset.json`;
  const source = await workspaceJson(workspacePath, sourcePath);
  const record = await workspaceJson(workspacePath, `builds/records/${verified.manifest.buildId}.json`);
  const binding = record.value.binding;
  assert.match(binding.revisionId, /^[a-f0-9]{64}$/);
  const revision = await workspaceJson(workspacePath, `revisions/records/${binding.revisionId}.json`);
  const native = { index: index.value, source: source.value, record: record.value, revision: revision.value,
    sourceSha256: source.sha256, sourceBytes: source.bytes };
  assertFamilyNativeBinding(verified, native);
  const rev = revision.value;
  assert.equal(rev.identityCanonicalSha256, rev.revisionId);
  assert.equal(canonicalHash({ schemaVersion: rev.schemaVersion, canonicalization: 'asset-forge-canonical-json-v1',
    entries: rev.contentObjects }), rev.sourceRootHash, 'Revision source root hash mismatch');
  const identityFields = ['schemaVersion', 'parentRevisionIds', 'activeLine', 'sourceRootHash', 'contentObjects',
    'authorKind', 'reason', 'versions', 'labels', 'restoredFromRevisionId', 'forkedFrom', 'migration'];
  assert.equal(canonicalHash(Object.fromEntries(identityFields.map(key => [key, rev[key]]))), rev.revisionId,
    'Revision canonical identity mismatch');
  const objects = rev.contentObjects.filter(entry => entry.sourcePath === sourcePath);
  const immutableSource = await workspaceJson(workspacePath, objects[0].objectPath);
  assert.equal(immutableSource.sha256, source.sha256, 'Immutable family object differs from saved source');
  assert.equal(immutableSource.bytes, source.bytes);
  assert.deepEqual(immutableSource.value, source.value);
  // This journey performs no catalog mutation, unlike general ensureBuildRevision reuse.
  assert.equal(index.value.sourceRootHash, binding.sourceRootHash, 'Fresh journey changed source after its build checkpoint');
  return { workspacePath, workspaceId: index.value.workspaceId, indexSha256: index.sha256,
    sourcePath: source.path, sourceSha256: source.sha256, sourceBytes: source.bytes,
    selectedCandidateId: source.value.family.selectedCandidateId,
    selectedCandidate: source.value.family.candidates.find(candidate => candidate.id === verified.manifest.candidateId),
    recordPath: record.path, recordSha256: record.sha256, binding,
    revisionPath: revision.path, revisionSha256: revision.sha256,
    immutableSourcePath: immutableSource.path, immutableSourceSha256: immutableSource.sha256 };
}

async function openAxeStudio(client, fresh, previous) {
  await clickButton(client, 'Library', 'nav button');
  await waitUntil('native axe library row', () => client.execute(`
    return [...document.querySelectorAll('.family-row')].filter(row =>
      row.querySelector('.family-row__title code')?.textContent.trim() === arguments[0]).length === 1;
  `, [familySlug]));
  const opened = await client.execute(`
    const rows = [...document.querySelectorAll('.family-row')].filter(row =>
      row.querySelector('.family-row__title code')?.textContent.trim() === arguments[0]);
    const button = [...rows[0].querySelectorAll('.family-row__actions button')].find(node =>
      node.textContent.trim() === 'Open studio' && !node.disabled);
    if (!button) return false; button.click(); return true;
  `, [familySlug]);
  assert.ok(opened, 'Axe Open studio action unavailable');
  await waitUntil('axe candidates', () => client.execute("return document.querySelectorAll('.candidate-card').length > 0;"));
  const before = await client.execute(`return [...document.querySelectorAll('.candidate-card')].map(card => ({
    name: card.querySelector('h3')?.textContent.trim(), selected: card.classList.contains('is-selected'),
    action: card.querySelector('.candidate-card__action')?.textContent.trim() }));`);
  if (fresh) {
    assert.equal(before.filter(card => card.selected).length, 0, 'Fresh workspace already has a selected axe candidate');
    assert.equal(before[0].action, 'Use this direction');
    const clicked = await client.execute(`const button = document.querySelector('.candidate-card .candidate-card__action');
      if (!button || button.disabled || button.textContent.trim() !== 'Use this direction') return false;
      button.click(); return true;`);
    assert.ok(clicked, 'Candidate selection was unavailable');
  } else {
    assert.deepEqual(before.filter(card => card.selected).map(card => card.name), [previous.candidateName], 'Saved selected candidate changed');
  }
  const candidateName = fresh ? before[0].name : previous.candidateName;
  await waitUntil('explicit selected family base', () => client.execute(`
    const selected = [...document.querySelectorAll('.candidate-card.is-selected')];
    return selected.length === 1 && selected[0].querySelector('h3')?.textContent.trim() === arguments[0]
      && selected[0].querySelector('.candidate-card__action')?.textContent.trim() === 'Selected base';
  `, [candidateName]));
  return { candidateName, candidatesBefore: before };
}

async function setBuildChoice(client, label, value) {
  const changed = await client.execute(`
    const field = [...document.querySelectorAll('.build-config label.form-field')]
      .find(node => node.querySelector('span')?.textContent.trim() === arguments[0]);
    const select = field?.querySelector('select');
    if (!select || select.disabled || ![...select.options].some(option => option.value === arguments[1] && !option.disabled)) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, arguments[1]);
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true })); return true;
  `, [label, value]);
  assert.ok(changed, `Enabled build choice unavailable: ${label}=${value}`);
  await waitUntil(`${label} choice`, () => client.execute(`return [...document.querySelectorAll('.build-config label.form-field')]
    .find(node => node.querySelector('span')?.textContent.trim() === arguments[0])?.querySelector('select')?.value === arguments[1];`, [label, value]));
}

export async function inspectFamilyControls(client) {
  return client.execute(`
    const choice = label => [...document.querySelectorAll('.build-config label.form-field')]
      .find(node => node.querySelector('span')?.textContent.trim() === label)?.querySelector('select')?.value;
    return { candidateName: document.querySelector('.validation-preview .panel-heading strong')?.textContent.trim(),
      seed: document.querySelector('.validation-preview .status-pill')?.textContent.trim(),
      target: choice('Target profile'), quality: choice('Quality claim'),
      selections: [...document.querySelectorAll('.build-variant-list label')]
        .filter(label => label.querySelector('input')?.checked).map(label => label.querySelector('span')?.textContent.trim()) };
  `);
}

async function configureFamily(client, fresh, previous) {
  const studio = await openAxeStudio(client, fresh, previous);
  await clickButton(client, 'Validate & Export', 'nav button');
  await waitUntil('family build configuration', () => client.execute("return !!document.querySelector('.build-config');"));
  await setBuildChoice(client, 'Target profile', 'unity-hdrp-realtime');
  await setBuildChoice(client, 'Quality claim', 'game-ready');
  const initial = await inspectFamilyControls(client);
  assert.equal(initial.candidateName, studio.candidateName, 'Validate selected another direction');
  assert.deepEqual(initial.selections, expectedKeys, 'Fresh Validate defaults drifted');
  const transitions = [];
  // First click initializes explicit selection state; subsequent clicks add exact keys.
  for (const [index, key] of expectedKeys.entries()) {
    const clicked = await client.execute(`
      const label = [...document.querySelectorAll('.build-variant-list label')]
        .find(node => node.querySelector('span')?.textContent.trim() === arguments[0]);
      const input = label?.querySelector('input[type=checkbox]');
      if (!input || input.disabled) return false; input.click(); return true;
    `, [key]);
    assert.ok(clicked, `Explicit family variant unavailable: ${key}`);
    const expected = expectedKeys.slice(0, index + 1);
    const controls = await waitUntil(`explicit variants ${expected.join(',')}`, async () => {
      const observed = await inspectFamilyControls(client);
      return JSON.stringify(observed.selections) === JSON.stringify(expected) ? observed : false;
    });
    transitions.push(controls);
  }
  return { ...studio, controls: await inspectFamilyControls(client), selectionTransitions: transitions };
}

async function produceFamily(context, fresh, previous) {
  const label = fresh ? 'family-fresh' : 'family-reopened';
  const directory = path.join(context.evidenceDir, label);
  await mkdir(directory); // Exclusive stage, never replace earlier exports.
  const configuration = await configureFamily(context.client, fresh, previous?.configuration);
  await writeJson(path.join(directory, 'ui-selection.json'), configuration);
  await context.client.screenshot(`${label}-selected`);
  const downloadMethod = await configureDownload(context.client, directory);
  await clickButton(context.client, 'Build forge package');
  let lastMessage = '';
  const progress = [];
  let ui;
  try {
    ui = await waitUntil('real native family forgepack export', async () => {
      const observation = await context.client.execute(`return {
        message: document.querySelector('.message-line')?.textContent.trim() || '',
        busy: [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Build forge package')?.disabled,
        builds: [...document.querySelectorAll('.build-history__item')].map(item => ({
          buildId: item.querySelector('strong')?.textContent.trim(), text: item.textContent.trim(),
          recipeChecksum: item.querySelector('code')?.textContent.trim() })),
        gallery: [...document.querySelectorAll('.review-gallery img')].map(image => ({ alt: image.alt, width: image.naturalWidth, height: image.naturalHeight }))
      };`);
      if (observation.message !== lastMessage) {
        lastMessage = observation.message; progress.push({ at: new Date().toISOString(), ...observation });
        process.stdout.write(`[${label}] ${observation.message}\n`);
      }
      if (/^Build failed:|is BLOCKED|Diagnostic package|Build failed unexpectedly/.test(observation.message)) throw new Error(observation.message);
      if (observation.busy) return false;
      if (observation.message.startsWith('Verified cache hit ')) {
        assert.equal(fresh, false, 'Fresh native workspace unexpectedly reused a cache entry');
        assert.ok(observation.message.includes('identical package bytes downloaded with no rendering.'));
        return observation;
      }
      if (observation.message.startsWith('AssetBuildManifest v3.0 ') && observation.message.includes(' was built fresh')) {
        assert.equal(fresh, true, 'Reopened exact-source build did not reuse verified cache');
        assert.ok(observation.message.includes(' was built fresh after a cache miss.'), 'Fresh native export was not source-bound/cacheable');
        return observation;
      }
      return false;
    }, 600_000);
  } finally {
    await writeJson(path.join(directory, 'ui-progress.json'), progress);
  }
  if (fresh) {
    ui.gallery = await waitUntil('loaded production family-board image', () => context.client.execute(`
      const images = [...document.querySelectorAll('.review-gallery img')].map(image => ({ alt: image.alt, width: image.naturalWidth, height: image.naturalHeight }));
      return images.some(image => image.alt === 'final-GLB-family-board evidence' && image.width > 0 && image.height > 0) ? images : false;
    `));
  }
  await writeJson(path.join(directory, 'ui-build.json'), ui);
  await context.client.screenshot(`${label}-exported`);
  const archive = await waitForArchive(directory, '.forgepack.zip');
  assert.ok(!path.basename(archive).includes('__blocked-diagnostic'), 'Diagnostic archive was downloaded');
  const args = ['-B', path.join(context.repoRoot, 'adapters', 'unity', 'asset_forge_family.py'), 'verify', archive, '--json'];
  const verification = await runPythonVerifier(context, args, directory);
  const verified = JSON.parse(verification.stdout);
  assert.equal(verified.status, 'accepted');
  assert.equal(verified.schemaVersion, 'asset-forge.unity-family-verification/1.0');
  assert.equal(verified.archiveSha256, await sha256File(archive), 'Verifier archive SHA differs');
  assertFamilyIdentity(verified);
  assert.equal(verified.recipe.selectedCandidate.name, configuration.candidateName, 'Exported candidate differs from UI');
  assert.equal(configuration.controls.seed, `seed ${verified.manifest.candidateSeed}`, 'Exported candidate seed differs from UI');
  assert.equal(ui.builds[0]?.buildId, verified.manifest.buildId, 'UI build ID differs from downloaded archive');
  assert.equal(ui.builds[0]?.recipeChecksum, verified.manifest.recipeChecksum, 'UI recipe checksum differs');
  if (fresh) assert.ok(ui.gallery.some(image => image.alt === 'final-GLB-family-board evidence' && image.width > 0 && image.height > 0), 'No actual rendered family-board image loaded');
  const verificationPath = path.join(directory, 'independent-verification.json');
  await writeJson(verificationPath, verified);
  const native = await readFamilyNativeBinding(context.workspacePath, verified);
  await writeJson(path.join(directory, 'native-binding.json'), native);
  const result = { archive, archiveBytes: (await lstat(archive)).size, verificationPath, verified, native, ui,
    configuration, downloadMethod, attribution: { runId: context.runId, sourceHead: context.sourceHead,
      sourceTree: context.sourceTree ?? null, appSha256: context.appSha256 } };
  if (!fresh) {
    assertFamilyReopen(previous.verified, verified);
    assert.equal(native.sourceSha256, previous.native.sourceSha256, 'Reopen changed saved family source');
    assert.deepEqual(native.binding, previous.native.binding, 'Reopen changed native immutable build binding');
    assert.deepEqual(configuration.controls, previous.configuration.controls, 'Reopen changed selected build controls');
    result.byteIdenticalToFresh = true;
  }
  return result;
}

export const createFamilyProduction = context => produceFamily(context, true);
export const reopenFamilyProduction = (context, fresh) => produceFamily(context, false, fresh);
