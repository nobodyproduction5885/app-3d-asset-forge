import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetCandidate, AssetFamilySpec } from '../src/types';
import { generateCandidates, generateLegacyCandidates } from '../src/core/candidates';
import { candidateRecipeIdentity, recipeIdentityVersion, assertAcceptedProductionCandidate } from '../src/core/candidateRecipeIdentity';
import { identifyHandheldCandidate, refinementForParameters } from '../src/core/handheldGrammar';
import { recipeChecksumFor, compileBuild, createForgePackage } from '../src/core/exporter';
import { compileProductionBuild } from '../src/core/productionPack';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { normalizeWorkspace } from '../src/core/workspace';
import { BROWSER_WORKSPACE_STORAGE_KEY, clearState, loadState, saveState } from '../src/core/storage';
import { canonicalJsonSha256 } from '../src/workspace/contracts';
import { createCandidateCacheKey, createProductionCacheIdentity } from '../src/workspace/buildCache';
import { compareWorkspaceSemantically, createNativeSourceSnapshot, createRevisionRecord, restoreAppStateFromDocuments } from '../src/workspace/sourceSnapshot';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import type { WorkspaceSessionController } from '../src/workspace/sessionController';
import JSZip from 'jszip';

const templates = ['single-bit-utility-axe', 'straight-blade-sword', 'hafted-pickaxe', 'hafted-hammer', 'shafted-spear', 'round-shield'];
function stateFor(spec: AssetFamilySpec, candidates: AssetCandidate[]) {
  return normalizeWorkspace({ schemaVersion: 1, families: [{ id: spec.family.familyId, spec, candidates, selectedCandidateId: candidates[0]?.id, buildIds: [], status: 'directions-ready', createdAt: spec.createdAt, updatedAt: spec.updatedAt }] });
}
function altered(candidate: AssetCandidate, mutate: (copy: AssetCandidate) => void): AssetCandidate {
  const copy = structuredClone(candidate);
  mutate(copy);
  copy.id = identifyHandheldCandidate(copy);
  return copy;
}
async function sourceKey(spec: AssetFamilySpec, candidate: AssetCandidate) {
  const state = stateFor(spec, [candidate]);
  const source = await createNativeSourceSnapshot(state);
  const revision = await createRevisionRecord(source, { parentRevisionIds: [], activeLine: 'main', createdAt: '2026-01-01T00:00:00.000Z', authorKind: 'user', reason: 'Grammar identity' });
  const cache = await createCandidateCacheKey(spec, candidate, { revisionId: revision.record.revisionId, sourceRootHash: source.sourceRootHash }, spec.generation.representativeVariants, 'unity-hdrp-realtime', 'prototype-ready', 'geometry-material', null);
  return { ...cache, state, source };
}

afterEach(() => { if (typeof localStorage !== 'undefined') clearState(); vi.unstubAllGlobals(); });

describe('handheld grammar recipe, cache and historical compatibility', () => {
  it('preserves historical candidate bytes, IDs, recipe domain and numeric-only identity', async () => {
    const spec = createFamilySpecFromDescription('Historical accepted axe', templates[0]);
    const candidate = generateLegacyCandidates(spec, 1, 1)[0]!;
    candidate.id = 'cand_historical_native_revision';
    const bytes = JSON.stringify(candidate);
    expect(recipeIdentityVersion(candidate)).toBe('2.0.0');
    expect(candidateRecipeIdentity(spec, candidate)).toEqual({ id: candidate.id, familyId: candidate.familyId, seed: candidate.seed, parameters: candidate.parameters });
    expect(() => assertAcceptedProductionCandidate(spec, candidate)).not.toThrow();
    const state = stateFor(spec, [candidate]);
    expect(JSON.stringify(state.families[0]!.candidates[0])).toBe(bytes);
    const source = await createNativeSourceSnapshot(state);
    const restored = restoreAppStateFromDocuments(source.documents);
    expect(restored.families[0]!.candidates[0]).toEqual(candidate);
    expect(restored.families[0]!.candidates[0]).not.toHaveProperty('grammar');
    expect((await createNativeSourceSnapshot(restored)).sourceRootHash).toBe(source.sourceRootHash);
  });

  it.each(templates)('binds all six %s structural directions to distinct recipe, source and cache identities', async (template) => {
    const spec = createFamilySpecFromDescription('Project-neutral grammar identity', template);
    const candidates = generateCandidates(spec, 1, 6);
    const keys = await Promise.all(candidates.map((candidate) => sourceKey(spec, candidate)));
    const recipes = await Promise.all(candidates.map((candidate) => recipeChecksumFor(spec, candidate, spec.generation.representativeVariants, 'unity-hdrp-realtime', 'prototype-ready')));
    expect(new Set(candidates.map((candidate) => candidate.id)).size).toBe(6);
    expect(new Set(keys.map((entry) => entry.keyHash)).size).toBe(6);
    expect(new Set(keys.map((entry) => entry.source.sourceRootHash)).size).toBe(6);
    expect(new Set(recipes).size).toBe(6);
    for (const [index, candidate] of candidates.entries()) {
      expect(recipeIdentityVersion(candidate)).toBe('3.0.0');
      expect(candidateRecipeIdentity(spec, candidate)).toMatchObject({ candidateContractVersion: '2.0', grammar: candidate.grammar });
      expect(keys[index]!.key.candidateParametersHash).toBe(await canonicalJsonSha256(candidate.parameters));
      expect(keys[index]!.key.schemaVersion).toBe('1.0');
    }
  });

  it('changes cache and recipe identity for bound semantics while keeping the old numeric hash meaning', async () => {
    const spec = createFamilySpecFromDescription('Round and refinement cache identity', templates[1]);
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const variants = [candidate,
      altered(candidate, (copy) => { copy.grammar!.round.index += 1; }),
      altered(candidate, (copy) => { copy.seed += 1; copy.grammar!.seed = copy.seed; }),
      altered(candidate, (copy) => { copy.generationRound += 1; copy.grammar!.round.number += 1; }),
      altered(candidate, (copy) => { copy.grammar!.round.parentSemanticFingerprint = 'b'.repeat(32); }),
      altered(candidate, (copy) => { copy.parameters.length *= 1.01; copy.grammar!.refinement = refinementForParameters(copy.grammar!.archetype, copy.grammar!.directionId, copy.parameters); })
    ];
    const entries = await Promise.all(variants.map((copy) => sourceKey(spec, copy)));
    const recipes = await Promise.all(variants.map((copy) => recipeChecksumFor(spec, copy, spec.generation.representativeVariants, 'unity-hdrp-realtime', 'prototype-ready')));
    expect(new Set(entries.map((entry) => entry.keyHash)).size).toBe(variants.length);
    expect(new Set(recipes).size).toBe(variants.length);
    expect(new Set(entries.slice(0, -1).map((entry) => entry.key.candidateParametersHash)).size).toBe(1);
    expect(entries.at(-1)!.key.candidateParametersHash).not.toBe(entries[0]!.key.candidateParametersHash);
    const comparison = await compareWorkspaceSemantically(entries[0]!.state, entries[1]!.state, entries[0]!.source.sourceRootHash, entries[1]!.source.sourceRootHash);
    expect(comparison.groups.find((group) => group.category === 'candidate parameters')?.disposition).toBe('changed');
  });

  it('round-trips mixed legacy/current candidates without a workspace or native revision rewrite', async () => {
    const spec = createFamilySpecFromDescription('Mixed revisions', templates[0]);
    const candidates = [...generateLegacyCandidates(spec, 1, 1), ...generateCandidates(spec, 1, 2)];
    const state = stateFor(spec, candidates);
    const source = await createNativeSourceSnapshot(state);
    const restored = restoreAppStateFromDocuments(source.documents);
    expect(restored.schemaVersion).toBe(1);
    expect(restored.families[0]!.candidates).toEqual(candidates);
    expect((await createNativeSourceSnapshot(restored)).sourceRootHash).toBe(source.sourceRootHash);
  });

  it('rejects unsupported future grammar versions and retains protected recovery bytes', () => {
    const spec = createFamilySpecFromDescription('Future grammar recovery', templates[0]);
    const state = stateFor(spec, generateCandidates(spec, 1, 1));
    const future = JSON.parse(JSON.stringify(state));
    future.families[0].candidates[0].grammar.grammarVersion = '99.0.0';
    expect(() => normalizeWorkspace(future)).toThrow(/Unsupported handheld grammar version/);
    const bytes = JSON.stringify(future);
    const stored = new Map([[BROWSER_WORKSPACE_STORAGE_KEY, bytes]]);
    vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) });
    expect(loadState()).toBeUndefined();
    expect(saveState(state)).toMatchObject({ ok: false, code: 'recovery-required', retainedPrevious: true });
    expect(stored.get(BROWSER_WORKSPACE_STORAGE_KEY)).toBe(bytes);
  });

  it('rejects production compile/cache before side effects for unaccepted grammar geometry', async () => {
    const spec = createFamilySpecFromDescription('Prototype ceiling', templates[0]);
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const provider = new DeterministicTestEvidenceProvider();
    const renderer = new DeterministicTestFamilyBoardRenderer();
    const render = vi.spyOn(provider, 'render');
    const requests = [{ selection: productionSelectionForRepresentative('axe', 'forged-iron-used') }];
    const ensureBuildRevision = vi.fn();
    const controller = { ensureBuildRevision } as unknown as WorkspaceSessionController;
    await expect(compileProductionBuild(spec, candidate, requests, 'unity-hdrp-realtime', provider, renderer)).rejects.toThrow(/prototype-ready quality ceiling/);
    await expect(createProductionCacheIdentity(controller, stateFor(spec, [candidate]), spec, candidate, requests, 'unity-hdrp-realtime', 'a'.repeat(64))).rejects.toThrow(/prototype-ready quality ceiling/);
    expect(render).not.toHaveBeenCalled();
    expect(ensureBuildRevision).not.toHaveBeenCalled();
    provider.dispose();
  });

  it('produces deterministic grammar build IDs and records the recipe identity version in the existing prototype package', async () => {
    const spec = createFamilySpecFromDescription('Deterministic grammar prototype package', templates[1]);
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const provider = new DeterministicTestEvidenceProvider();
    try {
      const build = () => compileBuild(spec, candidate, [spec.generation.representativeVariants[0]!], 'unity-hdrp-realtime', 'prototype-ready', provider);
      const first = await build();
      const second = await build();
      expect(first.record.id).toBe(second.record.id);
      expect(first.record.id).toBe(`build_${first.record.manifest.recipeChecksum.slice(0, 20)}`);
      expect(first.variants[0]!.manifest.id).toBe(second.variants[0]!.manifest.id);
      expect(first.variants[0]!.lods.map((lod) => lod.manifest.checksum)).toEqual(second.variants[0]!.lods.map((lod) => lod.manifest.checksum));
      const archive = await JSZip.loadAsync(await (await createForgePackage(spec, candidate, first.record, first.variants)).arrayBuffer());
      const recipe = JSON.parse(await archive.file('recipe.json')!.async('text'));
      expect(recipe.selectedCandidate).toEqual(candidate);
      expect(stateFor(recipe.spec, [recipe.selectedCandidate]).families[0]!.candidates[0]).toEqual(candidate);
      const lock = JSON.parse(await archive.file('recipe.lock.json')!.async('text'));
      expect(lock).toMatchObject({ recipeIdentityVersion: '3.0.0', candidateContractVersion: '2.0', candidateGrammar: candidate.grammar });
      expect(first.record.manifest).toMatchObject({ schemaVersion: '2.0', supportedQualityCeiling: 'prototype-ready' });
    } finally { provider.dispose(); }
  });
});
