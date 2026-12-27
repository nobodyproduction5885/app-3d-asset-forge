// Assertion-level proposal regressions only. These are not real exports/native evidence.
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { stableStringify } from '../src/core/hash.ts';
import { createInitialState } from '../src/state/initialState.ts';
import { normalizeWorkspace } from '../src/core/workspace.ts';
import { assertFamilyIdentity, assertFamilyNativeBinding, assertFamilyReopen, packageIdentityJson, expectedKeys, expectedSelections } from './windows-family-production.mjs';

function records() {
  const spec = { family: { familyId: 'family-test', familySlug: 'hafted-axe-single-bit-utility', classification: { archetype: 'axe' } } };
  const candidate = { id: 'candidate-test', seed: 123, parameters: { length: 1 }, selected: true };
  const manifest = {
    schemaVersion: '3.0', familyId: spec.family.familyId, familySlug: spec.family.familySlug,
    candidateId: candidate.id, candidateSeed: candidate.seed, buildId: 'build-test', recipeChecksum: 'recipe-hash',
    targetProfile: 'unity-hdrp-realtime', quality: 'game-ready', generatorStage: 'realtime-production',
    technicalEligibility: 'passed', approvalStatus: 'eligible-for-review', packageDisposition: 'ordinary-review',
    humanArtApproval: 'pending-human-review', nativeEngineAcceptance: 'pending', projectAcceptance: 'pending',
    renderEnvironment: { provider: 'asset-forge-browser-evidence' },
    familyReview: { board: { providerClassification: 'production-webgl', renderEnvironment: { provider: 'browser-family-board-webgl' } } },
    variants: expectedKeys.map((variantKey, index) => ({
      variantKey, selection: structuredClone(expectedSelections[index]), assetState: 'complete',
      lods: [0, 1, 2].map(level => ({ level, path: `models/${variantKey}/complete/lod${level}.glb` }))
    }))
  };
  const verified = { manifest, recipe: { spec, selectedCandidate: candidate }, archiveSha256: 'archive-hash', manifestSha256: 'manifest-hash' };
  const sourceSha256 = 'a'.repeat(64);
  const native = {
    index: { workspaceId: 'workspace-test' }, sourceSha256, sourceBytes: 444,
    source: { kind: 'asset-forge-family-source', family: { id: spec.family.familyId, spec, selectedCandidateId: candidate.id, candidates: [candidate] } },
    record: {
      binding: {
        workspaceId: 'workspace-test', buildId: manifest.buildId, recipeChecksum: manifest.recipeChecksum,
        manifestChecksum: verified.manifestSha256, packageChecksum: verified.archiveSha256,
        target: manifest.targetProfile, quality: manifest.quality, technicalEligibility: 'passed',
        humanApproval: 'pending-human-review', engineAcceptance: 'pending', projectAcceptance: 'pending',
        revisionId: 'revision-test', sourceRootHash: 'root-test'
      }, buildRecord: { manifest }
    },
    revision: { revisionId: 'revision-test', sourceRootHash: 'root-test', contentObjects: [{
      sourcePath: `source/families/${spec.family.familyId}.forgeasset.json`, kind: 'family', sha256: sourceSha256,
      byteLength: 444, objectPath: `revisions/objects/sha256/aa/${sourceSha256}.json`
    }] }
  };
  return structuredClone({ verified, native });
}

test('accepts explicit three-selection production record bound to saved native source', () => {
  const { verified, native } = records();
  assert.doesNotThrow(() => assertFamilyNativeBinding(verified, native));
});

for (const [label, mutation] of [
  ['duplicate selection', v => { v.manifest.variants[2] = structuredClone(v.manifest.variants[1]); }],
  ['missing variant', v => { v.manifest.variants.pop(); }],
  ['wrong state', v => { v.manifest.variants[0].selection.assetState = 'damaged'; }],
  ['missing LOD', v => { v.manifest.variants[0].lods.pop(); }],
  ['wrong target', v => { v.manifest.targetProfile = 'unreal-realtime'; }],
  ['diagnostic', v => { v.manifest.packageDisposition = 'blocked-diagnostic'; }],
  ['test renderer', v => { v.manifest.familyReview.board.providerClassification = 'deterministic-test'; }],
  ['candidate seed spoof', v => { v.recipe.selectedCandidate.seed++; }],
  ['false human approval', v => { v.manifest.humanArtApproval = 'approved'; }]
]) test(`rejects ${label}`, () => {
  const { verified } = records(); mutation(verified);
  assert.throws(() => assertFamilyIdentity(verified));
});

for (const [label, mutation] of [
  ['another package', n => { n.record.binding.packageChecksum = 'other'; }],
  ['another workspace', n => { n.record.binding.workspaceId = 'other'; }],
  ['changed saved candidate', n => { n.source.family.candidates[0].parameters.length++; }],
  ['different explicit selection', n => { n.source.family.selectedCandidateId = 'other'; }],
  ['unbound source bytes', n => { n.sourceSha256 = 'b'.repeat(64); }],
  ['missing revision family', n => { n.revision.contentObjects = []; }]
]) test(`rejects native ${label}`, () => {
  // Break fixture aliases so modifying native JSON cannot also modify recipe JSON.
  const { verified } = records(); const native = structuredClone(records().native); mutation(native);
  assert.throws(() => assertFamilyNativeBinding(verified, native));
});

test('reopen requires exact production archive bytes', () => {
  const { verified: fresh } = records(); const reopened = structuredClone(fresh);
  assert.doesNotThrow(() => assertFamilyReopen(fresh, reopened));
  reopened.archiveSha256 = 'different-archive';
  assert.throws(() => assertFamilyReopen(fresh, reopened), /archive bytes differ/);
});

test('package representation matches owning stableStringify without rounding native identity', () => {
  const value = { z: -0, a: [0.123456789, -0.123456789, 1.00000049, 1.00000051], skipped: undefined };
  assert.deepEqual(packageIdentityJson(value), JSON.parse(stableStringify(value)));
  assert.equal(value.a[0], 0.123456789);
});

test('binds full-precision native values to their existing six-decimal package representation', () => {
  const state = records();
  state.native.source.family.candidates[0].parameters.length = 1.123456789;
  state.native.source.family.spec.family.dimensionExample = 0.987654321;
  state.native.record.buildRecord.manifest.variants[0].lods[0].reductionRatio = 0.123456789;
  state.verified.recipe = packageIdentityJson(state.verified.recipe);
  state.verified.manifest = packageIdentityJson(state.verified.manifest);
  assert.doesNotThrow(() => assertFamilyNativeBinding(state.verified, state.native));
});

test('fresh native source normalization retains an unselected legacy production axe', () => {
  const state = normalizeWorkspace(createInitialState());
  const axe = state.families.find(family => family.spec.family.familySlug === 'hafted-axe-single-bit-utility');
  assert.ok(axe);
  assert.equal(axe.selectedCandidateId, undefined);
  assert.ok(axe.candidates.length > 0);
  assert.ok(axe.candidates.every(candidate => candidate.selected === false && candidate.grammar === undefined));
  assert.deepEqual(axe.spec.generation.representativeVariants, expectedKeys);
});
