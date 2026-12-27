// Synthetic filesystem boundary tests only, never producer/native acceptance evidence.
import assert from 'node:assert/strict';
import { it as test, afterAll } from 'vitest';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { readFamilyNativeBinding, canonicalHash, packageIdentityJson, expectedKeys, expectedSelections } from './windows-family-production.mjs';

const here = path.resolve(tmpdir());
const ownedFixtures = [];
afterAll(async () => {
  for (const root of ownedFixtures) {
    assert.equal(path.dirname(path.resolve(root)), here);
    assert.ok(path.basename(root).startsWith('asset-forge-family-binding-'));
    const info = await lstat(root);
    assert.ok(info.isDirectory() && !info.isSymbolicLink());
    await rm(root, { recursive: true });
  }
});
const hash = value => createHash('sha256').update(value).digest('hex');
async function fixture() {
  const root = await mkdtemp(path.join(here, 'asset-forge-family-binding-'));
  ownedFixtures.push(root);
  const spec = { family: { familyId: 'family-test', familySlug: 'hafted-axe-single-bit-utility', classification: { archetype: 'axe' } } };
  const candidate = { id: 'candidate-test', seed: 123, name: 'Test candidate', parameters: { length: 1.123456789 }, selected: true };
  const manifest = {
    schemaVersion: '3.0', familyId: spec.family.familyId, familySlug: spec.family.familySlug,
    candidateId: candidate.id, candidateSeed: candidate.seed, buildId: 'build-test', recipeChecksum: 'recipe-hash',
    targetProfile: 'unity-hdrp-realtime', quality: 'game-ready', generatorStage: 'realtime-production',
    technicalEligibility: 'passed', approvalStatus: 'eligible-for-review', packageDisposition: 'ordinary-review',
    humanArtApproval: 'pending-human-review', nativeEngineAcceptance: 'pending', projectAcceptance: 'pending',
    renderEnvironment: { provider: 'asset-forge-browser-evidence' },
    familyReview: { board: { providerClassification: 'production-webgl', renderEnvironment: { provider: 'browser-family-board-webgl' } } },
    variants: expectedKeys.map((variantKey, index) => ({ variantKey, selection: structuredClone(expectedSelections[index]), assetState: 'complete',
      lods: [0, 1, 2].map(level => ({ level, path: `models/${variantKey}/complete/lod${level}.glb` })) }))
  };
  const verified = { manifest, recipe: { spec, selectedCandidate: candidate }, archiveSha256: 'archive-hash', manifestSha256: 'manifest-hash' };
  const source = { schemaVersion: '1.0', kind: 'asset-forge-family-source', family: { id: spec.family.familyId, spec, selectedCandidateId: candidate.id, candidates: [candidate] } };
  const sourceBytes = Buffer.from(JSON.stringify(source));
  const sourceHash = hash(sourceBytes);
  const sourcePath = `source/families/${spec.family.familyId}.forgeasset.json`;
  const objectPath = `revisions/objects/sha256/${sourceHash.slice(0, 2)}/${sourceHash}.json`;
  const contentObjects = [{ sourcePath, kind: 'family', sha256: sourceHash, byteLength: sourceBytes.length, objectPath }];
  const sourceRootHash = canonicalHash({ schemaVersion: '2.0', canonicalization: 'asset-forge-canonical-json-v1', entries: contentObjects });
  const identity = { schemaVersion: '2.0', parentRevisionIds: [], activeLine: 'main', sourceRootHash, contentObjects,
    authorKind: 'system-pre-build', reason: 'pre-build-checkpoint', versions: {}, labels: [], restoredFromRevisionId: null, forkedFrom: null, migration: null };
  const revisionId = canonicalHash(identity);
  const revision = { ...identity, revisionId, identityCanonicalSha256: revisionId, createdAt: '2026-11-06T00:00:00.000Z' };
  const record = { binding: {
    workspaceId: 'workspace-test', buildId: manifest.buildId, recipeChecksum: manifest.recipeChecksum,
    manifestChecksum: verified.manifestSha256, packageChecksum: verified.archiveSha256,
    target: manifest.targetProfile, quality: manifest.quality, technicalEligibility: 'passed',
    humanApproval: 'pending-human-review', engineAcceptance: 'pending', projectAcceptance: 'pending', revisionId, sourceRootHash
  }, buildRecord: { manifest } };
  const save = async (relative, value) => {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, Buffer.isBuffer(value) ? value : JSON.stringify(value), { flag: 'wx' });
    return target;
  };
  await save('workspace.forgeworkspace.json', { workspaceId: 'workspace-test', sourceRootHash });
  const sourceFile = await save(sourcePath, sourceBytes);
  const objectFile = await save(objectPath, sourceBytes);
  const recordFile = await save('builds/records/build-test.json', record);
  const revisionFile = await save(`revisions/records/${revisionId}.json`, revision);
  return { root, verified: { ...verified, manifest: packageIdentityJson(verified.manifest), recipe: packageIdentityJson(verified.recipe) }, sourceFile, objectFile, recordFile, revisionFile, sourceHash };
}

test('canonical identity follows sorted JSON keys, arrays, unicode and normalized zero', () => {
  assert.equal(canonicalHash({ z: -0, a: ['é', { b: 2, a: 1 }] }), hash('{"a":["é",{"a":1,"b":2}],"z":0}'));
  assert.throws(() => canonicalHash({ invalid: undefined }));
});

test('binds actual ordinary source, build record, revision and immutable object bytes', async () => {
  const state = await fixture();
  const result = await readFamilyNativeBinding(state.root, state.verified);
  assert.equal(result.sourceSha256, state.sourceHash);
  assert.equal(result.immutableSourceSha256, state.sourceHash);
  assert.equal(result.selectedCandidateId, 'candidate-test');
});

for (const [label, field, mutate, pattern] of [
  ['source candidate corruption', 'sourceFile', value => { value.family.candidates[0].parameters.length = 2; }, /candidate differs/],
  ['build package substitution', 'recordFile', value => { value.binding.packageChecksum = 'other'; }, /packageChecksum/],
  ['revision parent substitution', 'revisionFile', value => { value.parentRevisionIds = ['b'.repeat(64)]; }, /canonical identity mismatch/],
  ['immutable object corruption', 'objectFile', value => { value.family.candidates[0].seed = 999; }, /Immutable family object differs/]
]) test(`rejects ${label}`, async () => {
  const state = await fixture();
  const file = state[field]; const value = JSON.parse(await readFile(file, 'utf8')); mutate(value);
  await writeFile(file, JSON.stringify(value));
  await assert.rejects(() => readFamilyNativeBinding(state.root, state.verified), pattern);
});

test('rejects archive identity path traversal before reading outside owned workspace', async () => {
  const state = await fixture();
  state.verified.manifest.buildId = '../outside';
  await assert.rejects(() => readFamilyNativeBinding(state.root, state.verified));
});
