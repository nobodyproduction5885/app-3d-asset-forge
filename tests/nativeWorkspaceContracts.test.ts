import { describe, expect, it, vi } from 'vitest';
import type { AppState, AssetCandidate, AssetFamilySpec } from '../src/types';
import { createInitialState } from '../src/state/initialState';
import { createOutpostStarter } from '../src/core/collections';
import { generateLegacyCandidates } from '../src/core/candidates';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { createEmptyCatalogIntake } from '../src/core/catalogContracts';
import {
  CANONICAL_JSON_CONTRACT,
  type NativeCacheEntry,
  type NativeCacheKey,
  type NativeBuildBinding,
  canonicalJson,
  canonicalJsonPretty,
  canonicalJsonSha256,
  createCanonicalDocument,
  validateNativeCacheEntry,
  validateNativeCacheKey,
  validateNativeBuildBinding,
  validateNativeCommandResult,
  validateNativeRevisionRecord,
  validateNativeRevisionRefs,
  validateNativeSourceInventory,
  validateNativeWorkspaceIndex,
  validateNativeTransactionJournal,
  validatePortableWorkspaceManifest,
  verifyCanonicalDocument
} from '../src/workspace/contracts';
import { createProductionCacheIdentity, readProductionCachePayloadPair } from '../src/workspace/buildCache';
import { hasOnlyCatalogIntakeChanges, workspaceShortcut, type WorkspaceSessionController } from '../src/workspace/sessionController';
import {
  CURRENT_WORKSPACE_VERSIONS,
  compareWorkspaceSemantically,
  createNativeSourceSnapshot,
  nativeBuildSourceIdentity,
  createRevisionRecord,
  createWorkspaceIndex,
  restoreAppStateFromDocuments
} from '../src/workspace/sourceSnapshot';

const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);
const H3 = '3'.repeat(64);
const H4 = '4'.repeat(64);

function fixture(): { state: AppState; spec: AssetFamilySpec; candidate: AssetCandidate } {
  const spec = createFamilySpecFromDescription('A deterministic native workspace axe fixture', 'single-bit-utility-axe');
  const candidate = generateLegacyCandidates(spec, 1, 42)[0]!;
  const state: AppState = {
    schemaVersion: 1,
    families: [{ id: spec.family.familyId, spec, candidates: [candidate], selectedCandidateId: candidate.id, buildIds: [], status: 'family-selected', createdAt: spec.createdAt, updatedAt: spec.updatedAt }],
    builds: [], ratings: [], pairwiseEvents: [], catalogRecords: [], catalogIntake: createEmptyCatalogIntake(), activeFamilyId: spec.family.familyId,
    settings: { workspaceName: 'Native test', activeProject: 'fixture', defaultTarget: 'unreal-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
  };
  return { state, spec, candidate };
}

function cacheKey(scope: NativeCacheKey['scope'] = 'package-assembly'): NativeCacheKey {
  return {
    schemaVersion: '1.0', contract: 'asset-forge-cache-key', scope, sourceRevisionId: H1, sourceRootHash: H2,
    familyId: 'fam_axe', candidateId: 'candidate_iron', candidateSeed: 42, candidateParametersHash: H3,
    selectionsHash: H4, target: 'unreal-realtime', quality: 'game-ready', versions: CURRENT_WORKSPACE_VERSIONS,
    renderEnvironmentFingerprint: scope === 'visual-evidence' || scope === 'package-assembly' ? H1 : null
  };
}

function cacheEntry(): NativeCacheEntry {
  const key = cacheKey();
  return {
    schemaVersion: '1.0', cacheKey: key, cacheKeyHash: H4, artifactKind: key.scope, dependencyKeys: [],
    sourceRevisionId: key.sourceRevisionId, sourceRootHash: key.sourceRootHash,
    createdAt: '2026-01-01T00:00:00.000Z', lastVerifiedAt: '2026-01-01T00:00:00.000Z', lastAccessedAt: '2026-01-01T00:00:00.000Z',
    byteSize: 4, payloads: [{ path: 'package.zip', sha256: H3, byteLength: 4, mediaType: 'application/zip' }],
    versions: CURRENT_WORKSPACE_VERSIONS, validationDisposition: 'technically-eligible', status: 'verified'
  };
}

describe('native workspace canonical contracts', () => {
  it('canonicalizes object keys, negative zero, and nested values exactly', () => {
    expect(canonicalJson({ z: -0, a: { y: 2, x: 1 } })).toBe('{"a":{"x":1,"y":2},"z":0}');
    expect(canonicalJsonPretty({ b: 2, a: 1 })).toBe('{\n  "a": 1,\n  "b": 2\n}\n');
    expect(() => canonicalJson({ bad: Number.NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson({ bad: undefined })).toThrow(/undefined/);
  });

  it('creates and verifies exact canonical document bytes', async () => {
    const document = await createCanonicalDocument('source/catalog.json', 'catalog', { schemaVersion: '1.0', records: [] });
    await expect(verifyCanonicalDocument(document)).resolves.toBeUndefined();
    await expect(verifyCanonicalDocument({ ...document, byteLength: document.byteLength + 1 })).rejects.toThrow(/byte length/);
  });

  it('rejects unknown root and nested schema fields', () => {
    const key = cacheKey() as NativeCacheKey & { future?: boolean };
    key.future = true;
    expect(validateNativeCacheKey(key)).toMatchObject({ accepted: false, category: 'schema' });
    const entry = cacheEntry() as NativeCacheEntry & { payloads: Array<NativeCacheEntry['payloads'][number] & { future?: boolean }> };
    entry.payloads[0]!.future = true;
    expect(validateNativeCacheEntry(entry)).toMatchObject({ accepted: false, category: 'schema' });
  });

  it('requires environment identity for visual and complete package cache scopes only', () => {
    expect(validateNativeCacheKey(cacheKey('package-assembly')).accepted).toBe(true);
    expect(validateNativeCacheKey(cacheKey('visual-evidence')).accepted).toBe(true);
    expect(validateNativeCacheKey({ ...cacheKey('package-assembly'), renderEnvironmentFingerprint: null })).toMatchObject({ accepted: false });
    expect(validateNativeCacheKey({ ...cacheKey('geometry-material'), renderEnvironmentFingerprint: H1 })).toMatchObject({ accepted: false });
    expect(validateNativeCacheKey(cacheKey('target-adapter')).accepted).toBe(true);
  });

  it('rejects cache inventory size, scope, source, and path relationships', () => {
    expect(validateNativeCacheEntry({ ...cacheEntry(), byteSize: 5 })).toMatchObject({ accepted: false, category: 'relationship' });
    expect(validateNativeCacheEntry({ ...cacheEntry(), artifactKind: 'visual-evidence' })).toMatchObject({ accepted: false, category: 'relationship' });
    expect(validateNativeCacheEntry({ ...cacheEntry(), sourceRootHash: H1 })).toMatchObject({ accepted: false, category: 'relationship' });
    const duplicate = cacheEntry();
    duplicate.payloads.push({ ...duplicate.payloads[0]!, path: 'PACKAGE.ZIP' });
    duplicate.byteSize = 8;
    expect(validateNativeCacheEntry(duplicate)).toMatchObject({ accepted: false, category: 'path' });
  });

  it('keeps source-root identity stable across transient navigation', async () => {
    const { state } = fixture();
    const first = await createNativeSourceSnapshot(state);
    const second = await createNativeSourceSnapshot({ ...state, activeFamilyId: undefined, lastSavedAt: '2099-01-01T00:00:00.000Z' });
    expect(second.sourceRootHash).toBe(first.sourceRootHash);
    expect(second.sourceRootIdentityCanonicalJson).toBe(first.sourceRootIdentityCanonicalJson);
  });

  it('orders source inventory and rejects case-insensitive collisions', async () => {
    const source = await createNativeSourceSnapshot(fixture().state);
    expect(source.inventory.entries.map((entry) => entry.sourcePath)).toEqual([...source.inventory.entries.map((entry) => entry.sourcePath)].sort());
    const collision = structuredClone(source.inventory);
    collision.entries.push({ ...collision.entries[0]!, sourcePath: collision.entries[0]!.sourcePath.toUpperCase() });
    expect(validateNativeSourceInventory(collision)).toMatchObject({ accepted: false, category: 'path' });
  });

  it('excludes revision timestamps from immutable identity while retaining reason and parentage', async () => {
    const source = await createNativeSourceSnapshot(fixture().state);
    const base = { parentRevisionIds: [] as string[], activeLine: 'main', authorKind: 'user' as const, reason: 'Checkpoint' };
    const first = await createRevisionRecord(source, { ...base, createdAt: '2026-01-01T00:00:00.000Z' });
    const second = await createRevisionRecord(source, { ...base, createdAt: '2026-02-01T00:00:00.000Z' });
    const changed = await createRevisionRecord(source, { ...base, reason: 'Different checkpoint', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(second.record.revisionId).toBe(first.record.revisionId);
    expect(changed.record.revisionId).not.toBe(first.record.revisionId);
  });

  it('enforces migration and restore provenance relationships', async () => {
    const source = await createNativeSourceSnapshot(fixture().state);
    const created = await createRevisionRecord(source, { parentRevisionIds: [], activeLine: 'main', createdAt: '2026-01-01T00:00:00.000Z', authorKind: 'user', reason: 'Checkpoint' });
    expect(validateNativeRevisionRecord({ ...created.record, authorKind: 'migration' })).toMatchObject({ accepted: false, category: 'relationship' });
    expect(validateNativeRevisionRecord({ ...created.record, authorKind: 'restore' })).toMatchObject({ accepted: false, category: 'relationship' });
    expect(validateNativeRevisionRecord({ ...created.record, parentRevisionIds: [created.record.revisionId] })).toMatchObject({ accepted: false, category: 'relationship' });
  });

  it('keeps workspace index strict and source-bound', async () => {
    const source = await createNativeSourceSnapshot(fixture().state);
    const created = await createWorkspaceIndex(H1, 'Fixture', source, '2026-01-01T00:00:00.000Z');
    expect(validateNativeWorkspaceIndex(created.index).accepted).toBe(true);
    expect(validateNativeWorkspaceIndex({ ...created.index, future: true })).toMatchObject({ accepted: false, category: 'schema' });
  });

  it('validates strict refs, transaction, and immutable build binding schemas', () => {
    expect(validateNativeRevisionRefs({ schemaVersion: '1.0', activeLine: 'main', lines: [{ name: 'main', headRevisionId: H1 }], labels: [] }).accepted).toBe(true);
    expect(validateNativeRevisionRefs({ schemaVersion: '1.0', activeLine: 'main', lines: [{ name: 'main', headRevisionId: H1 }, { name: 'MAIN', headRevisionId: H2 }], labels: [] })).toMatchObject({ accepted: false, category: 'relationship' });
    const binding: NativeBuildBinding = {
      schemaVersion: '1.0', recordKind: 'build', workspaceId: H1, revisionId: H2, sourceRootHash: H3, cacheKey: H4,
      dependencyKeys: [H1, H2], buildId: 'build_fixture', recipeChecksum: H1, manifestChecksum: H2, packageChecksum: H3,
      target: 'unreal-realtime', quality: 'game-ready', technicalEligibility: 'passed', humanApproval: 'pending-human-review',
      engineAcceptance: 'pending', projectAcceptance: 'pending', createdAt: '2026-01-01T00:00:00.000Z'
    };
    expect(validateNativeBuildBinding(binding).accepted).toBe(true);
    expect(validateNativeBuildBinding({ ...binding, dependencyKeys: [H2, H1] })).toMatchObject({ accepted: false, category: 'relationship' });
    expect(validateNativeBuildBinding({ ...binding, buildId: '../escape' })).toMatchObject({ accepted: false, category: 'path' });
    const journal = {
      schemaVersion: '1.0', transactionId: H1, operation: 'checkpoint', phase: 'staged', createdAt: '2026-01-01T00:00:00.000Z', workspaceId: H2,
      operations: [{ sequence: 0, path: 'source/catalog.json', priorSha256: null, intendedSha256: H3, stagedPath: '.assetforge/journal/' + H1 + '/staged/000000.json', backupPath: '.assetforge/journal/' + H1 + '/backup/000000.json', promoted: false }]
    };
    expect(validateNativeTransactionJournal(journal).accepted).toBe(true);
    expect(validateNativeTransactionJournal({ ...journal, future: true })).toMatchObject({ accepted: false, category: 'schema' });
  });

  it('restores inspectable source documents and keeps build records separate', async () => {
    const { state } = fixture();
    const source = await createNativeSourceSnapshot(state);
    const build = { id: 'build_fixture', familyId: state.families[0]!.id } as AppState['builds'][number];
    const restored = restoreAppStateFromDocuments(source.documents, [build]);
    expect(restored.families).toEqual(state.families);
    expect(restored.builds).toEqual([build]);
  });

  it('groups semantic revision differences instead of returning a raw text diff', async () => {
    const { state } = fixture();
    const changed = structuredClone(state);
    changed.families[0]!.candidates[0]!.parameters = { ...changed.families[0]!.candidates[0]!.parameters, length: 9 };
    changed.settings.defaultTarget = 'engine-neutral-glb';
    changed.builds = [{ id: 'build_revision_bound' } as AppState['builds'][number]];
    const comparison = await compareWorkspaceSemantically(state, changed, H1, H2);
    expect(comparison.groups.find((group) => group.category === 'candidate parameters')?.disposition).toBe('changed');
    expect(comparison.groups.find((group) => group.category === 'settings')?.disposition).toBe('changed');
    expect(comparison.groups.find((group) => group.category === 'build records')?.disposition).toBe('changed');
  });

  it('derives a complete source-revision and environment-bound package key', async () => {
    const { state, spec, candidate } = fixture();
    const ensureBuildRevision = vi.fn().mockResolvedValue({ revisionId: H1, sourceRootHash: H2 });
    const controller = { ensureBuildRevision } as unknown as WorkspaceSessionController;
    const requests = [{ selection: { construction: 'forged-iron', condition: 'used', assetState: 'complete' } as const }];
    const first = await createProductionCacheIdentity(controller, state, spec, candidate, requests, 'unreal-realtime', H3);
    const second = await createProductionCacheIdentity(controller, state, spec, { ...candidate, parameters: { ...candidate.parameters, length: 4 } }, requests, 'unreal-realtime', H3);
    expect(first.key.sourceRevisionId).toBe(H1);
    expect(first.key.renderEnvironmentFingerprint).toBe(H3);
    expect(second.keyHash).not.toBe(first.keyHash);
    expect(ensureBuildRevision).toHaveBeenCalledTimes(2);
  });

  it('treats catalog-only review changes as cache-neutral until a family is materialized', () => {
    const { state } = fixture();
    const reviewed = structuredClone(state);
    reviewed.catalogIntake.legacyRecords.push({
      id: 'legacy-catalog-row',
      sourceProject: 'consumer-fixture',
      sourceId: 'SRC-1',
      displayName: 'Review-only catalog row',
      rawCategory: 'review',
      rawText: 'Catalog evidence only.',
      scopeLane: 'generate-3d',
      normalizedDomain: 'handheld-hard-surface',
      flags: [],
      confidence: 'high',
      ignored: false
    });
    expect(hasOnlyCatalogIntakeChanges(state, reviewed)).toBe(true);
    const materialized = structuredClone(reviewed);
    materialized.families[0]!.spec.family.displayName = 'Materialized build-relevant change';
    expect(hasOnlyCatalogIntakeChanges(state, materialized)).toBe(false);
  });

  it('compares real restored source without serializing transient undefined fields', async () => {
    const state = createInitialState();
    const source = await createNativeSourceSnapshot(state);
    const restored = restoreAppStateFromDocuments(source.documents);
    expect(Object.hasOwn(restored, 'lastSavedAt')).toBe(true);
    expect(restored.lastSavedAt).toBeUndefined();
    const uiState = { ...restored, activeFamilyId: undefined, lastSavedAt: '2026-11-06T00:00:00.000Z',
      builds: [{ id: 'separate-build-record' } as AppState['builds'][number]] };
    expect(hasOnlyCatalogIntakeChanges(restored, uiState)).toBe(true);
    expect(nativeBuildSourceIdentity(restored)).toBe(nativeBuildSourceIdentity(uiState));
    expect((await createNativeSourceSnapshot(uiState)).sourceRootHash).toBe(source.sourceRootHash);
    expect(() => canonicalJson({ lastSavedAt: undefined })).toThrow(/undefined/);
  });

  it('invalidates build source for selection, geometry, feedback, settings and collection changes', () => {
    const state = createInitialState();
    const selection = structuredClone(state);
    selection.families[0]!.selectedCandidateId = selection.families[0]!.candidates[0]!.id;
    selection.families[0]!.candidates[0]!.selected = true;
    expect(hasOnlyCatalogIntakeChanges(state, selection)).toBe(false);
    const geometry = structuredClone(state);
    geometry.families[0]!.candidates[0]!.parameters.length += 0.00000001;
    expect(hasOnlyCatalogIntakeChanges(state, geometry)).toBe(false);
    const feedback = structuredClone(state);
    feedback.ratings.push({ id: 'rating', familyId: state.families[0]!.id,
      candidateId: state.families[0]!.candidates[0]!.id, stars: 4, reasonTags: [], outcome: 'selected', createdAt: '2026-11-06T00:00:00.000Z' });
    expect(hasOnlyCatalogIntakeChanges(state, feedback)).toBe(false);
    const settings = structuredClone(state);
    settings.settings.defaultTarget = 'unreal-realtime';
    expect(hasOnlyCatalogIntakeChanges(state, settings)).toBe(false);
    const collection = { ...structuredClone(state), schemaVersion: 2 as const, collections: [createOutpostStarter(state)] };
    const updatedCollection = structuredClone(collection);
    updatedCollection.collections[0]!.name += ' changed';
    expect(hasOnlyCatalogIntakeChanges(collection, updatedCollection)).toBe(false);
  });

  it('reuses the oldest contiguous build-equivalent revision across catalog checkpoints', async () => {
    const { state } = fixture();
    const reviewed = structuredClone(state);
    reviewed.catalogIntake.legacyRecords.push({
      id: 'catalog-checkpoint', sourceProject: 'consumer-fixture', displayName: 'Catalog checkpoint', rawText: 'review',
      scopeLane: 'deferred', normalizedDomain: 'unclassified', flags: [], confidence: 'low', ignored: false
    });
    const [baseSource, reviewedSource] = await Promise.all([createNativeSourceSnapshot(state), createNativeSourceSnapshot(reviewed)]);
    const baseRevision = await createRevisionRecord(baseSource, {
      parentRevisionIds: [], activeLine: 'main', createdAt: '2026-01-01T00:00:00.000Z', authorKind: 'user', reason: 'base source', migration: null
    });
    const catalogRevision = await createRevisionRecord(reviewedSource, {
      parentRevisionIds: [baseRevision.record.revisionId], activeLine: 'main', createdAt: '2026-01-02T00:00:00.000Z', authorKind: 'user', reason: 'source snapshot imported', migration: null
    });
    const controller = new (await import('../src/workspace/sessionController')).WorkspaceSessionController(() => state, false);
    const read = vi.fn(async (_sessionId: string, revisionId: string) => ({
      sourceState: restoreAppStateFromDocuments((revisionId === catalogRevision.record.revisionId ? reviewedSource : baseSource).documents)
    }));
    const internals = controller as unknown as {
      backend: { read: typeof read };
      snapshot: Record<string, unknown>;
      statusValue: Record<string, unknown>;
    };
    internals.backend = { read };
    internals.snapshot = {
      ...controller.currentSnapshot,
      backendKind: 'native', sessionId: 'cache-neutral-session', access: 'writer', sourceState: reviewed,
      index: { schemaVersion: '1.0', format: 'asset-forge-native-workspace', workspaceId: H1, workspaceName: 'Cache neutral', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', activeLine: 'main', headRevisionId: catalogRevision.record.revisionId, sourceRootHash: reviewedSource.sourceRootHash, sourceInventoryPath: 'source/inventory.json', sourceRootIdentityPath: 'source/root.json', revisionRefsPath: 'revisions/refs.json', buildRecordsPath: 'builds/records', publicationRecordsPath: 'builds/publications', cacheIndexPath: '.assetforge/cache/index.json' },
      indexSha256: H2,
      inventory: reviewedSource.inventory,
      refs: { schemaVersion: '1.0', activeLine: 'main', lines: [{ name: 'main', headRevisionId: catalogRevision.record.revisionId }], labels: [] },
      revisions: [catalogRevision.record, baseRevision.record]
    };
    internals.statusValue = { ...controller.status, backendKind: 'native', access: 'writer', dirty: false };

    // Match a real reopened/native UI state: restored source has undefined
    // lastSavedAt; UI navigation and separate build history are not source.
    const uiState = { ...reviewed, activeFamilyId: undefined, lastSavedAt: '2026-11-06T00:00:00.000Z',
      builds: [{ id: 'history-only' } as AppState['builds'][number]] };
    await expect(controller.ensureBuildRevision(uiState)).resolves.toEqual({
      revisionId: baseRevision.record.revisionId,
      sourceRootHash: baseRevision.record.sourceRootHash
    });
    expect(read).toHaveBeenCalledTimes(2);

    const materialized = structuredClone(reviewed);
    materialized.families[0]!.spec.family.displayName = 'Build-relevant family change';
    const nextSource = await createNativeSourceSnapshot(materialized);
    const checkpoint = vi.spyOn(controller, 'checkpointNow').mockResolvedValue(H4);
    await expect(controller.ensureBuildRevision(materialized)).resolves.toEqual({ revisionId: H4, sourceRootHash: nextSource.sourceRootHash });
    expect(checkpoint).toHaveBeenCalledWith(materialized, 'pre-build-checkpoint');
  });

  it('hydrates package and metadata payloads by semantic name rather than lexical order', async () => {
    const payloads = new Map([
      ['build-result.json', new TextEncoder().encode('{"schemaVersion":"1.0"}')],
      ['package.forgepack.zip', Uint8Array.of(0x50, 0x4b, 0x03, 0x04)]
    ]);
    const reads: string[] = [];
    const pair = await readProductionCachePayloadPair(async (path) => {
      reads.push(path);
      return payloads.get(path)!;
    });
    expect(reads).toEqual(['package.forgepack.zip', 'build-result.json']);
    expect([...pair.packageBytes]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(new TextDecoder().decode(pair.metadataBytes)).toContain('schemaVersion');
  });

  it('rejects portable archive path collisions and unknown exclusion classes', () => {
    const manifest = { schemaVersion: '1.0', format: 'asset-forge-portable-workspace', workspaceId: H1, sourceRootHash: H2, headRevisionId: H3, createdAt: '2026-01-01T00:00:00.000Z', entries: [{ path: 'source/a.json', sha256: H4, byteLength: 4 }, { path: 'SOURCE/A.JSON', sha256: H3, byteLength: 4 }], excludedClasses: ['cache', 'journal', 'lock', 'session', 'recent-paths', 'credentials', 'engine-projects', 'logs', 'installers', 'temporary-output'] };
    expect(validatePortableWorkspaceManifest(manifest)).toMatchObject({ accepted: false, category: 'path' });
    expect(validatePortableWorkspaceManifest({ ...manifest, entries: manifest.entries.slice(0, 1), excludedClasses: [...manifest.excludedClasses, 'future'] })).toMatchObject({ accepted: false, category: 'schema' });
  });

  it('enforces command success and failure error relationships', () => {
    const base = { schemaVersion: '1.0', operation: 'workspace-open', sessionId: H1, workspaceId: H2, writeCount: 0 };
    expect(validateNativeCommandResult({ ...base, status: 'succeeded', errors: [] }).accepted).toBe(true);
    expect(validateNativeCommandResult({ ...base, status: 'succeeded', errors: [{ code: 'FAILED', message: 'bad', recoverable: false, path: null }] })).toMatchObject({ accepted: false });
    expect(validateNativeCommandResult({ ...base, status: 'failed', errors: [] })).toMatchObject({ accepted: false });
    expect(validateNativeCommandResult({ ...base, operation: 'cache-quarantine', status: 'succeeded', errors: [] }).accepted).toBe(true);
    expect(validateNativeCommandResult({ ...base, operation: 'workspace-record-build', status: 'succeeded', errors: [] }).accepted).toBe(true);
  });

  it('maps workspace keyboard shortcuts without intercepting unrelated keys', () => {
    const event = (key: string, shiftKey = false) => ({ key, ctrlKey: true, metaKey: false, shiftKey, target: null });
    expect(workspaceShortcut(event('s'))).toBe('save');
    expect(workspaceShortcut(event('s', true))).toBe('checkpoint');
    expect(workspaceShortcut(event('o'))).toBe('open');
    expect(workspaceShortcut(event('k'))).toBeNull();
  });

  it('captures the coalesced state for both autosave and its later semantic checkpoint', async () => {
    vi.useFakeTimers();
    try {
      const { state } = fixture();
      const controller = new (await import('../src/workspace/sessionController')).WorkspaceSessionController(() => state, false);
      const internals = controller as unknown as {
        snapshot: { backendKind: 'native' };
        statusValue: { access: 'writer'; recoveryRequired: boolean };
        pendingState?: AppState;
      };
      internals.snapshot = { ...controller.currentSnapshot, backendKind: 'native' };
      internals.statusValue = { ...controller.status, access: 'writer', recoveryRequired: false };
      const save = vi.spyOn(controller, 'saveNow').mockImplementation(async () => {
        internals.pendingState = undefined;
        return H1;
      });
      const checkpoint = vi.spyOn(controller, 'checkpointNow').mockResolvedValue(H2);

      controller.scheduleWorkingCopy(state, 'parameter-change');
      await vi.advanceTimersByTimeAsync(650);
      expect(save).toHaveBeenCalledWith(state, 'parameter-change');
      expect(internals.pendingState).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1550);
      expect(checkpoint).toHaveBeenCalledWith(state, 'parameter-change');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the declared canonical contract for source-root hashes', async () => {
    const source = await createNativeSourceSnapshot(fixture().state);
    expect(source.inventory.canonicalization).toBe(CANONICAL_JSON_CONTRACT);
    expect(await canonicalJsonSha256(JSON.parse(source.sourceRootIdentityCanonicalJson))).toBe(source.sourceRootHash);
  });
});
