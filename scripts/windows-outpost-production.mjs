// Invoked by windows-desktop-acceptance.mjs --outpost-production. All authoring,
// rendering, native checkpoints, cache writes and exports go through the real UI.
// This runner never substitutes a provider, injects application state or constructs
// a collection archive. Downloaded bytes and the native workspace are retained.
import assert from 'node:assert/strict';
import { mkdir, lstat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256File } from './windows-desktop-acceptance-lib.mjs';
import { waitUntil, clickButton, verifiedJsonFile, configureDownload, waitForArchive, runPythonVerifier } from './windows-production-acceptance.mjs';

const memberIds = ['axe', 'foundation', 'wall', 'beacon'];
const baselineSelections = [
  { construction: 'forged-iron', condition: 'used', assetState: 'complete' },
  { configuration: 'modular-foundation', assetState: 'complete' },
  { configuration: 'corner-assembly', assetState: 'complete' },
  { configuration: 'signal-beacon', assetState: 'complete' }
];
const steelSelection = { construction: 'forged-steel', condition: 'new', assetState: 'complete' };

export function assertOutpostIdentity(verified, expectedName, updated = false) {
  assert.equal(verified.source.name, expectedName, 'New collection attribution differs');
  assert.equal(verified.manifest.schemaVersion, '1.1');
  assert.deepEqual(verified.manifest.members.map(member => member.memberId), memberIds);
  assert.deepEqual(verified.source.members.map(member => member.id), memberIds);
  for (const [index, member] of verified.manifest.members.entries()) {
    assert.equal(member.targetProfile, 'unity-hdrp-realtime', `${member.memberId}: wrong target`);
    assert.equal(member.quality, 'game-ready', `${member.memberId}: wrong quality`);
    assert.deepEqual(member.selections, [updated && index === 0 ? steelSelection : baselineSelections[index]], `${member.memberId}: wrong production selection`);
  }
}

export function assertOutpostUpdate(baseline, update) {
  assert.equal(update.manifest.collectionId, baseline.manifest.collectionId, 'Update changed collection identity');
  assert.notEqual(update.archiveSha256, baseline.archiveSha256, 'Update reused baseline archive');
  const expectedSource = structuredClone(baseline.source);
  expectedSource.members[0].selections = [steelSelection];
  assert.deepEqual(update.source, expectedSource, 'Update changed source outside the axe selection');
  assert.deepEqual(update.manifest.members.slice(1), baseline.manifest.members.slice(1), 'Update rebuilt or changed another member');
  const oldAxe = baseline.manifest.members[0];
  const newAxe = update.manifest.members[0];
  for (const key of ['memberId', 'familyId', 'candidateId', 'familySourcePath', 'targetProfile', 'quality']) {
    assert.deepEqual(newAxe[key], oldAxe[key], `Update changed axe ${key}`);
  }
  assert.notEqual(newAxe.packageSha256, oldAxe.packageSha256, 'Axe update did not change package');
  return { changedMembers: ['axe'], byteIdenticalReusedMembers: memberIds.slice(1) };
}

export function assertOutpostRebuild(update, reopened) {
  assert.equal(reopened.archiveSha256, update.archiveSha256, 'Reopened cached delivery changed archive bytes');
  assert.deepEqual(reopened.manifest, update.manifest, 'Reopened cached manifest changed');
  assert.deepEqual(reopened.source, update.source, 'Reopened native collection source changed');
}

async function setAriaValue(client, label, value) {
  const changed = await client.execute(`
    const node = [...document.querySelectorAll('input,textarea,select')].find(element =>
      element.getAttribute('aria-label') === arguments[0] && !element.disabled);
    if (!node) return false;
    const proto = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
      node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, arguments[1]);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `, [label, value]);
  assert.ok(changed, `Editable ${label} field was unavailable`);
  await waitUntil(`${label} to show the chosen value`, () => client.execute(`
    return [...document.querySelectorAll('input,textarea,select')].some(element =>
      element.getAttribute('aria-label') === arguments[0] && element.value === arguments[1]);
  `, [label, value]));
}

async function navigateCollections(client) {
  await clickButton(client, 'Collections', 'nav button');
  await waitUntil('Collections page', () => client.execute("return !!document.querySelector('.collection-list');"));
}

async function selectionCheckbox(client, key, checked) {
  const changed = await client.execute(`
    const container = [...document.querySelectorAll('.collection-selections')].find(element =>
      element.getAttribute('aria-label') === 'Selections for axe');
    const label = [...(container?.querySelectorAll('label') || [])].find(element =>
      (element.textContent || '').trim() === arguments[0]);
    const input = label?.querySelector('input[type=checkbox]');
    if (!input || input.disabled) return false;
    if (input.checked !== arguments[1]) input.click();
    return true;
  `, [key, checked]);
  assert.ok(changed, `Axe selection ${key} was unavailable`);
  await waitUntil(`${key} selection change`, () => client.execute(`
    const container = [...document.querySelectorAll('.collection-selections')].find(element =>
      element.getAttribute('aria-label') === 'Selections for axe');
    const label = [...(container?.querySelectorAll('label') || [])].find(element =>
      (element.textContent || '').trim() === arguments[0]);
    return label?.querySelector('input')?.checked === arguments[1];
  `, [key, checked]));
}

async function inspectControls(client) {
  return client.execute(`
    const value = label => [...document.querySelectorAll('[aria-label]')]
      .find(element => element.getAttribute('aria-label') === label)?.value;
    return { name: value('Collection name'), members: ['axe','foundation','wall','beacon'].map(id => ({
      id, family: value('Family for ' + id), candidate: value('Exact candidate for ' + id),
      target: value('Target profile for ' + id), quality: value('Quality for ' + id),
      selections: [...document.querySelectorAll('.collection-selections')]
        .find(element => element.getAttribute('aria-label') === 'Selections for ' + id)
        ?.querySelectorAll('input:checked') ? [...[...document.querySelectorAll('.collection-selections')]
          .find(element => element.getAttribute('aria-label') === 'Selections for ' + id)
          .querySelectorAll('input:checked')].map(input => input.parentElement.textContent.trim()) : []
    })) };
  `);
}

async function nativeBindings(workspacePath, verified) {
  const index = await verifiedJsonFile(path.join(workspacePath, 'workspace.forgeworkspace.json'));
  assert.equal(index.value.sourceRootHash, verified.manifest.source.sourceRootHash, 'Native workspace source differs from exported source');
  assert.match(verified.manifest.collectionId, /^[A-Za-z0-9_-]+$/);
  const source = await verifiedJsonFile(path.join(workspacePath, 'source', 'collections', `${verified.manifest.collectionId}.forgecollection.json`));
  assert.equal(source.sha256, verified.manifest.source.sha256, 'Native saved collection differs from exported bytes');
  const records = [];
  for (const member of verified.manifest.members) {
    assert.match(member.build.buildId, /^[A-Za-z0-9_-]+$/);
    const record = await verifiedJsonFile(path.join(workspacePath, 'builds', 'records', `${member.build.buildId}.json`));
    assert.equal(record.value.binding.workspaceId, index.value.workspaceId, 'Build belongs to another workspace');
    for (const [key, value] of Object.entries(member.build)) assert.deepEqual(record.value.binding[key], value, `Native build ${member.memberId} differs at ${key}`);
    const revisionId = record.value.binding.revisionId;
    assert.match(revisionId, /^[a-f0-9]{64}$/);
    const revision = await verifiedJsonFile(path.join(workspacePath, 'revisions', 'records', `${revisionId}.json`));
    assert.equal(revision.value.sourceRootHash, record.value.binding.sourceRootHash, 'Build revision source root differs');
    records.push({ memberId: member.memberId, path: record.path, sha256: record.sha256, binding: record.value.binding, revisionPath: revision.path, revisionSha256: revision.sha256 });
  }
  return { workspacePath, workspaceId: index.value.workspaceId, indexSha256: index.sha256, sourcePath: source.path, sourceSha256: source.sha256, records };
}

async function verifyArchive(context, archive, directory, updated) {
  const output = path.join(directory, 'independent-verification.json');
  const args = ['-B', path.join(context.repoRoot, 'adapters', 'collections', 'asset_forge_collections.py'), archive, '--output', output];
  await runPythonVerifier(context, args, directory);
  const verified = (await verifiedJsonFile(output)).value;
  assert.equal(verified.archiveSha256, await sha256File(archive), 'Independent archive hash differs');
  assertOutpostIdentity(verified, context.collectionName, updated);
  const native = await nativeBindings(context.workspacePath, verified);
  return { archive, archiveBytes: (await lstat(archive)).size, verificationPath: output, verified, native };
}

async function buildAndDownload(context, label, updated) {
  const { client } = context;
  await clickButton(client, 'Save collection');
  await waitUntil('native collection source save', () => client.execute("return document.querySelector('.collection-message')?.textContent.includes('Collection source saved through the workspace backend.');"));
  const directory = path.join(context.evidenceDir, label);
  await mkdir(directory); // Never reuse or overwrite a prior stage's delivery.
  const downloadMethod = await configureDownload(client, directory);
  await clickButton(client, 'Build collection');
  let lastProgress = '';
  const build = await waitUntil('real production collection build', async () => {
    const observation = await client.execute(`
      return { message: document.querySelector('.collection-message')?.textContent || '',
        downloadable: [...document.querySelectorAll('button')].some(button =>
          button.textContent.trim() === 'Download verified collection' && !button.disabled),
        members: [...document.querySelectorAll('.collection-editor p')]
          .map(element => element.textContent).filter(text => /: (built-fresh|verified-cache-hit|blocked|failed|missing-selection|unsupported)/.test(text)) };
    `);
    if (observation.message !== lastProgress) {
      process.stdout.write(`[outpost:${label}] ${observation.message}\n`);
      lastProgress = observation.message;
    }
    if (observation.message.startsWith('Collection incomplete.')) throw new Error(JSON.stringify(observation));
    return observation.downloadable && observation.message.startsWith('Complete:') ? observation : false;
  }, 600_000);
  await writeFile(path.join(directory, 'ui-build.json'), JSON.stringify(build, null, 2), { flag: 'wx' });
  await client.screenshot(`outpost-${label}`);
  await clickButton(client, 'Download verified collection');
  const archive = await waitForArchive(directory, '.forgecollection.zip');
  const record = await verifyArchive(context, archive, directory, updated);
  assert.ok(build.message.includes(record.verified.archiveSha256), 'UI delivery SHA differs from downloaded bytes');
  return { ...record, ui: build, controls: await inspectControls(client), downloadMethod };
}

export async function createOutpostProduction(context) {
  await navigateCollections(context.client);
  const existing = await context.client.execute("return document.querySelectorAll('.collection-list button').length;");
  assert.equal(existing, 0, 'Fresh production workspace unexpectedly contains saved collections');
  await clickButton(context.client, 'New Outpost Starter');
  await waitUntil('four starter members', () => context.client.execute("return document.querySelectorAll('.collection-member').length === 4;"));
  await setAriaValue(context.client, 'Collection name', context.collectionName);
  await setAriaValue(context.client, 'Collection description', `New production collection generated from Asset Forge ${context.sourceTree ? `candidate tree ${context.sourceTree} (parent HEAD ${context.sourceHead})` : `source ${context.sourceHead}`}; run ${context.runId}. Fresh native workspace and production WebGL evidence. Historical Outpost archive identities are not claimed. Human art and consumer approval remain pending.`);
  for (const id of memberIds) await setAriaValue(context.client, `Target profile for ${id}`, 'unity-hdrp-realtime');
  const result = await buildAndDownload(context, 'baseline', false);
  assert.equal(result.ui.members.filter(text => text.includes(': built-fresh')).length, 4, 'Fresh workspace did not build all four members');
  return result;
}

export async function updateOutpostProduction(context, baseline) {
  await selectionCheckbox(context.client, 'forged-iron-used:complete', false);
  await selectionCheckbox(context.client, 'forged-steel-new:complete', true);
  const result = await buildAndDownload(context, 'update', true);
  result.isolation = assertOutpostUpdate(baseline.verified, result.verified);
  assert.equal(result.ui.members.filter(text => text.includes(': built-fresh')).length, 1, 'Update did not build exactly one member');
  assert.equal(result.ui.members.filter(text => text.includes(': verified-cache-hit')).length, 3, 'Update did not reuse the other three members');
  return result;
}

export async function reopenOutpostProduction(context, update) {
  await navigateCollections(context.client);
  const controls = await inspectControls(context.client);
  assert.deepEqual(controls, update.controls, 'Saved collection controls changed after native reopen');
  const result = await buildAndDownload(context, 'reopened', true);
  assertOutpostRebuild(update.verified, result.verified);
  assert.equal(result.ui.members.filter(text => text.includes(': verified-cache-hit')).length, 4, 'Reopened rebuild did not reuse all four members');
  result.byteIdenticalToUpdate = true;
  return result;
}
