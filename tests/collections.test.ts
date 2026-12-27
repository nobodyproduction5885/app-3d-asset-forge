import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import { collectionFixture } from './helpers/collectionFixture';
import { normalizeWorkspace } from '../src/core/workspace';
import { assertCollections, assertCollectionSource, collectionBuildIdentity, CollectionOperationGuard, resolveCollectionMember } from '../src/core/collections';
import { createNativeSourceSnapshot, createRevisionRecord, restoreAppStateFromDocuments } from '../src/workspace/sourceSnapshot';
import { canonicalJson, canonicalJsonSha256, sha256Bytes, validateNativeRevisionRecord, validateNativeSourceInventory } from '../src/workspace/contracts';
import { createCollectionArchive, verifyCollectionArchive } from '../src/core/collectionArchive';
import { verifyCollectionBytes } from '../src/cli/core';
import * as production from '../src/core/productionPack';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { buildCollection, type CollectionBuildResult } from '../src/workspace/collectionBuild';
import { NativeProductionCacheService } from '../src/workspace/buildCache';
import type { WorkspaceSessionController } from '../src/workspace/sessionController';
import { applyCollectionImportPlan, collectionSlotId, createCollectionImportPlan, type CollectionEngineSnapshot } from '../src/core/collectionImportPlan';
import { createCollectionSourceScene, disposeCollectionScene } from '../src/core/collectionPreview';
afterEach(() => vi.restoreAllMocks());

describe('collection source and native compatibility', () => {
  it('has exact ordered production members and deterministic identity excluding presentation', async () => {
    const state = collectionFixture(); const source = state.collections![0]!;
    expect(source.members.map((member) => member.id)).toEqual(['axe', 'foundation', 'wall', 'beacon']);
    expect(source.members.every((member) => resolveCollectionMember(member, state.families).status.state === 'ready')).toBe(true);
    const changed = structuredClone(source); changed.members[0]!.presentation.positionMeters[0] += 1;
    expect(await collectionBuildIdentity(changed)).toBe(await collectionBuildIdentity(source));
    expect(await canonicalJsonSha256(changed)).not.toBe(await canonicalJsonSha256(source));
    changed.members[0]!.candidateId = 'other';
    expect(await collectionBuildIdentity(changed)).not.toBe(await collectionBuildIdentity(source));
  });
  it('rejects unknown fields, case collisions, duplicate selections, unbounded inventories and nonfinite layout', () => {
    const source = collectionFixture().collections![0]!;
    expect(() => assertCollectionSource({ ...source, cachePath: 'private' })).toThrow();
    const changed = structuredClone(source); changed.members[1]!.id = 'AXE'; expect(() => assertCollectionSource(changed)).toThrow(/collide/);
    changed.members[1]!.id = 'foundation'; changed.members[0]!.selections.push(changed.members[0]!.selections[0]!); expect(() => assertCollectionSource(changed)).toThrow(/Duplicate/);
    changed.members[0]!.selections = Array(9).fill(source.members[0]!.selections[0]); expect(() => assertCollectionSource(changed)).toThrow();
    expect(() => assertCollections([source, { ...source, id: 'OTHER' }])).toThrow(/slug/);
    source.members[0]!.presentation.positionMeters[0] = Infinity; expect(() => assertCollectionSource(source)).toThrow();
  });
  it('preserves v1 identities and adds v2 collection sources to immutable revisions', async () => {
    const state = collectionFixture(); const legacy = { ...state, schemaVersion: 1 as const, collections: [] };
    const before = await createNativeSourceSnapshot(legacy); const after = await createNativeSourceSnapshot(state);
    expect(before.inventory.schemaVersion).toBe('1.0'); expect(after.inventory.schemaVersion).toBe('2.0');
    expect(validateNativeSourceInventory({ ...after.inventory, schemaVersion: '1.0' }).accepted).toBe(false);
    expect(after.documents.filter((entry) => entry.kind === 'collection')).toHaveLength(1);
    expect(restoreAppStateFromDocuments(after.documents).collections).toEqual(state.collections);
    const revision = await createRevisionRecord(after, { activeLine: 'main', parentRevisionIds: [], authorKind: 'user', reason: 'Collection checkpoint', createdAt: '2026-09-07T00:00:00.000Z' });
    expect(validateNativeRevisionRecord(revision.record).accepted).toBe(true);
    expect(validateNativeRevisionRecord({ ...revision.record, schemaVersion: '1.0' }).accepted).toBe(false);
    const migrated = await createRevisionRecord(after, { activeLine: 'main', parentRevisionIds: [], authorKind: 'migration', reason: 'Migrate browser collections', createdAt: '2026-09-07T00:00:00.000Z', migration: { legacySchemaVersion: 2, legacySourceHash: await sha256Bytes(JSON.stringify(state)), browserRecoveryRetained: true } });
    expect(validateNativeRevisionRecord(migrated.record).accepted).toBe(true);
    expect(validateNativeRevisionRecord({ ...migrated.record, schemaVersion: '1.0' }).accepted).toBe(false);
    expect(validateNativeRevisionRecord({ ...migrated.record, migration: { ...migrated.record.migration, legacySchemaVersion: 3 } }).accepted).toBe(false);
    expect(() => normalizeWorkspace({ ...state, schemaVersion: 1 })).toThrow(/v1 is immutable/);
    expect((await createNativeSourceSnapshot(legacy)).sourceRootHash).toBe(before.sourceRootHash);
    if (process.env.ASSET_FORGE_COLLECTION_FIXTURE) await writeFile(process.env.ASSET_FORGE_COLLECTION_FIXTURE, JSON.stringify({ beforeDocuments: before.documents, afterDocuments: after.documents, source: state.collections![0], state }));
  });
  it('keeps independent engine source validation aligned with the source contract', () => {
    const source = collectionFixture().collections![0]!;
    const duplicateId = structuredClone(source); duplicateId.members[1]!.id = 'AXE';
    const duplicateSelection = structuredClone(source); duplicateSelection.members[0]!.selections.push(duplicateSelection.members[0]!.selections[0]!);
    const emptyReady = structuredClone(source); emptyReady.members[0]!.selections = [];
    const cases = [source, duplicateId, duplicateSelection, emptyReady, { ...source, future: true }];
    const script = [
      "import sys,json;sys.path.insert(0,'adapters/collections');from asset_forge_collections import validate_source",
      'results=[]',
      "for source in json.loads(sys.stdin.buffer.read().decode('utf-8')):",
      ' try: validate_source(source);results.append(True)',
      ' except ValueError: results.append(False)',
      'print(json.dumps(results))'
    ].join('\n');
    const actual = JSON.parse(execFileSync(process.env.ASSET_FORGE_PYTHON ?? 'python', ['-B', '-c', script], { input: JSON.stringify(cases), encoding: 'utf8' })) as boolean[];
    expect(actual).toEqual(cases.map((value) => { try { assertCollectionSource(value); return true; } catch { return false; } }));
    expect(actual).toEqual([true, false, false, false, false]);
  });
  it('reports missing candidates, unsupported quality and exact production selection failures', () => {
    const state = collectionFixture(); const member = state.collections![0]!.members[0]!;
    expect(resolveCollectionMember({ ...member, candidateId: 'missing' }, state.families).status.state).toBe('missing-selection');
    expect(resolveCollectionMember({ ...member, quality: 'hero-candidate' }, state.families).status.state).toBe('unsupported');
    expect(resolveCollectionMember({ ...member, selections: [{ configuration: 'signal-beacon', assetState: 'complete' }] }, state.families).status.state).toBe('blocked');
  });
  it('rejects completions after source, workspace or cancellation changes', async () => {
    let identity = 'workspace1/source1'; const guard = new CollectionOperationGuard(() => identity);
    await Promise.resolve(); guard.assertCurrent(); identity = 'workspace1/source2'; expect(() => guard.assertCurrent()).toThrow('STALE_COLLECTION_OPERATION');
    const second = new CollectionOperationGuard(() => identity); identity = 'workspace2/source2'; expect(() => second.assertCurrent()).toThrow('STALE_COLLECTION_OPERATION');
    const third = new CollectionOperationGuard(() => identity); third.cancel(); expect(() => third.assertCurrent()).toThrow('COLLECTION_OPERATION_CANCELLED');
  });
  it('previews each explicit member at meter scale and disposes scene resources once', () => {
    const state = collectionFixture(); const scene = createCollectionSourceScene(state.collections![0]!, state.families);
    expect(scene.children).toHaveLength(4); expect(scene.children.map((child) => child.position.toArray())).toEqual(state.collections![0]!.members.map((member) => member.presentation.positionMeters));
    const disposals: ReturnType<typeof vi.fn>[] = [];
    scene.traverse((node) => { const mesh = node as unknown as { geometry?: { dispose: () => void } }; if (mesh.geometry) { const original = mesh.geometry.dispose.bind(mesh.geometry); mesh.geometry.dispose = vi.fn(original); disposals.push(mesh.geometry.dispose as ReturnType<typeof vi.fn>); } });
    disposeCollectionScene(scene); expect(scene.children).toHaveLength(0); expect(disposals.length).toBeGreaterThan(10); expect(disposals.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });
});

describe('complete collection delivery, orchestration and import plan', () => {
  let state: ReturnType<typeof collectionFixture>;
  let build: CollectionBuildResult;
  let archive: Awaited<ReturnType<typeof createCollectionArchive>>;
  beforeAll(async () => {
    state = collectionFixture(); const source = state.collections![0]!; const snapshot = await createNativeSourceSnapshot(state);
    const revision = await createRevisionRecord(snapshot, { activeLine: 'main', parentRevisionIds: [], authorKind: 'user', reason: 'Collection fixture', createdAt: '2026-09-07T00:00:00.000Z' });
    build = { source, revision: revision.record, sourceDocuments: snapshot.documents, complete: true, members: [] };
    for (const member of source.members) {
      const family = state.families.find((entry) => entry.id === member.familyId)!; const candidate = family.candidates[0]!;
      const result = await production.compileProductionBuild(family.spec, candidate, member.selections.map((selection) => ({ selection })), member.targetProfile, new DeterministicTestEvidenceProvider(), new DeterministicTestFamilyBoardRenderer());
      const bytes = new Uint8Array(await (await production.createProductionForgePackage(family.spec, candidate, result)).arrayBuffer());
      const zip = await JSZip.loadAsync(bytes);
      const binding = { schemaVersion: '1.0' as const, recordKind: 'build' as const, workspaceId: '1'.repeat(64), revisionId: revision.record.revisionId, sourceRootHash: snapshot.sourceRootHash, cacheKey: '2'.repeat(64), dependencyKeys: [], buildId: result.record.id, recipeChecksum: result.record.manifest.recipeChecksum, manifestChecksum: await sha256Bytes(await zip.file('manifest.json')!.async('uint8array')), packageChecksum: await sha256Bytes(bytes), target: member.targetProfile, quality: member.quality, technicalEligibility: 'passed' as const, humanApproval: 'pending-human-review' as const, engineAcceptance: 'pending' as const, projectAcceptance: 'pending' as const, createdAt: result.record.createdAt };
      build.members.push({ member, disposition: 'built-fresh', reason: 'Deterministic test provider only.', result, packageBytes: bytes, binding });
    }
    archive = await createCollectionArchive(build, build.members[0]!.result!.familyBoard, 'test-only');
    // Explicit opt-in only: preserve a real generated v1.1 test-only archive for CLI process acceptance.
    if (process.env.ASSET_FORGE_CLI_COLLECTION_ARCHIVE) {
      await writeFile(process.env.ASSET_FORGE_CLI_COLLECTION_ARCHIVE, archive.bytes, { flag: 'wx' });
    }
  }, 120_000);
  function harness() {
    const controller = { status: { backendKind: 'native', access: 'writer', activeRevisionId: build.revision.revisionId }, currentSnapshot: { revisions: [build.revision] }, ensureCollectionMemberRevision: async () => build.revision } as unknown as WorkspaceSessionController;
    const cached = vi.spyOn(NativeProductionCacheService.prototype, 'lookup').mockImplementation(async (identity) => {
      const member = build.members.find((entry) => entry.member.familyId === identity.key.familyId)!;
      return { disposition: 'verified-cache-hit', keyHash: identity.keyHash, packageBytes: member.packageBytes!, result: member.result! };
    });
    const stored = vi.spyOn(NativeProductionCacheService.prototype, 'store').mockResolvedValue(undefined);
    const recorded = vi.spyOn(NativeProductionCacheService.prototype, 'recordBuild').mockImplementation(async (identity) => build.members.find((entry) => entry.member.familyId === identity.key.familyId)!.binding!);
    const services = { controller, evidenceProvider: new DeterministicTestEvidenceProvider(), boardRenderer: new DeterministicTestFamilyBoardRenderer(), renderFingerprint: async () => 'a'.repeat(64), guard: new CollectionOperationGuard(() => 'same') };
    return { services, cached, stored, recorded };
  }
  it('resolves native cache hits and records exact members without recompiling', async () => {
    const h = harness(); const compile = vi.spyOn(production, 'compileProductionBuild');
    const result = await buildCollection(state, build.source, h.services);
    expect(result.complete).toBe(true); expect(result.members.map((member) => member.disposition)).toEqual(Array(4).fill('verified-cache-hit'));
    expect(compile).not.toHaveBeenCalled(); expect(h.stored).not.toHaveBeenCalled(); expect(h.recorded).toHaveBeenCalledTimes(4);
  });
  it('builds fresh misses through production authority and retains failed and blocked members', async () => {
    const h = harness();
    h.cached.mockImplementation(async (identity) => {
      if (identity.key.familyId === build.source.members[2]!.familyId) throw new Error('Native member fixture failure');
      return { disposition: 'cache-miss', keyHash: identity.keyHash, errors: [] };
    });
    vi.spyOn(production, 'compileProductionBuild').mockImplementation(async (spec) => {
      const result = build.members.find((entry) => entry.member.familyId === spec.family.familyId)!.result!;
      return spec.family.familyId !== build.source.members[1]!.familyId ? result : { ...result, record: { ...result.record, manifest: { ...result.record.manifest, technicalEligibility: 'blocked' } } };
    });
    const result = await buildCollection(state, build.source, h.services);
    expect(result.complete).toBe(false); expect(result.members.map((member) => member.disposition)).toEqual(['built-fresh', 'blocked', 'failed', 'built-fresh']);
    expect(h.stored).toHaveBeenCalledTimes(2); expect(h.recorded).toHaveBeenCalledTimes(2);
    await expect(createCollectionArchive(result, build.members[0]!.result!.familyBoard, 'test-only')).rejects.toThrow(/Incomplete/);
  }, 120_000);
  it('rejects wrong cached member identity before recording and stale probes before cache access', async () => {
    const h = harness();
    h.cached.mockResolvedValue({ disposition: 'verified-cache-hit', keyHash: 'a'.repeat(64), packageBytes: build.members[0]!.packageBytes!, result: build.members[1]!.result! });
    const result = await buildCollection(state, build.source, h.services);
    expect(result.complete).toBe(false); expect(result.members[0]!.reason).toMatch(/identity mismatch/); expect(h.recorded).toHaveBeenCalledTimes(1);
    h.cached.mockClear(); h.recorded.mockClear();
    h.services.renderFingerprint = async () => { await Promise.resolve(); h.services.guard.cancel(); return 'a'.repeat(64); };
    await expect(buildCollection(state, build.source, h.services)).rejects.toThrow('COLLECTION_OPERATION_CANCELLED');
    expect(h.cached).not.toHaveBeenCalled(); expect(h.recorded).not.toHaveBeenCalled();
  });
  it('matches independent engine planning and full-precision canonical identity', async () => {
    const manifest = { ...archive.manifest, preview: { ...archive.manifest.preview, scope: 'final-glb-coordinated-scene' as const } };
    const snapshot: CollectionEngineSnapshot = { schemaVersion: '1.0', engine: 'unreal-5.3', collectionId: manifest.collectionId, dirty: false, members: [], occupiedSlots: [] };
    const numbers = { small: 0.000000123456789123, meters: 0.123456789123, zero: -0, integer: 42, larger: 1e21, unicode: 'collection \uD83D\uDEE0' };
    const output = JSON.parse(execFileSync(process.env.ASSET_FORGE_PYTHON ?? 'python', ['-B', '-c', "import sys,json;sys.path.insert(0,'adapters/collections');from asset_forge_collections import identity,create_plan;x=json.loads(sys.stdin.buffer.read().decode('utf-8'));print(json.dumps({'hash':identity(x['numbers']),'plan':create_plan(x['manifest'],x['snapshot'])}))"], { input: JSON.stringify({ numbers, manifest, snapshot }), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })) as { hash: string; plan: unknown };
    expect(output.hash).toBe(await canonicalJsonSha256(numbers)); expect(output.plan).toEqual(await createCollectionImportPlan(manifest, snapshot));
  });
  it('reopens four exact family packages, revision and hashes deterministically', async () => {
    const verified = await verifyCollectionArchive(archive.bytes);
    const cliResult = await verifyCollectionBytes(archive.bytes);
    expect(cliResult).toMatchObject({
      schemaVersion: 1, command: 'verify-collection', ok: true,
      collectionId: archive.manifest.collectionId, deliveryId: archive.manifest.deliveryId,
      previewScope: 'test-only', memberCount: 4, issues: []
    });
    expect(cliResult.members?.map((member) => member.packageSha256)).toEqual(build.members.map((member) => member.binding!.packageChecksum));
    expect(cliResult.members?.every((member) => member.technicalEligibility === 'passed')).toBe(true);
    expect(verified.source).toEqual(build.source); expect(verified.manifest.members).toHaveLength(4);
    expect(verified.manifest.members.map((member) => member.packageSha256)).toEqual(build.members.map((member) => member.binding!.packageChecksum));
    expect((await createCollectionArchive(build, build.members[0]!.result!.familyBoard, 'test-only')).sha256).toBe(archive.sha256);
  }, 120_000);
  it.each([
    ['schemaVersion', '2.0'], ['recordKind', 'publication'],
    ['buildId', 'build_foreign'], ['recipeChecksum', 'a'.repeat(64)],
    ['manifestChecksum', 'a'.repeat(64)], ['packageChecksum', 'a'.repeat(64)],
    ['target', 'foreign-target'], ['quality', 'hero-candidate'], ['technicalEligibility', 'blocked'],
    ['humanApproval', 'approved'], ['engineAcceptance', 'accepted'], ['projectAcceptance', 'accepted'],
    ['createdAt', '2025-01-01T00:00:00.000Z'],
    // Native-only provenance is forbidden in the narrowed delivery reference, not
    // accepted merely because it has the shape of a native binding.
    ['workspaceId', 'a'.repeat(64)], ['revisionId', 'a'.repeat(64)],
    ['sourceRootHash', 'a'.repeat(64)], ['cacheKey', 'a'.repeat(64)], ['dependencyKeys', ['a'.repeat(64)]]
  ])('rejects recomputed collection identity after build-reference %s tampering', async (field, value) => {
    const changed = structuredClone(archive.manifest);
    (changed.members[0]!.build as unknown as Record<string, unknown>)[field as string] = value;
    const { deliveryId: priorId, ...identity } = changed;
    changed.deliveryId = await canonicalJsonSha256(identity);
    expect(changed.deliveryId).not.toBe(priorId);
    const zip = await JSZip.loadAsync(archive.bytes);
    zip.file('collection-manifest.json', JSON.stringify(changed));
    await expect(verifyCollectionArchive(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow();
  }, 30_000);
  it('rejects a changed timestamp even when both the reference and addressed build metadata are rewritten', async () => {
    const changed = structuredClone(archive.manifest); const member = changed.members[0]!;
    const zip = await JSZip.loadAsync(archive.bytes);
    const oldPath = member.metadataPath;
    const metadata = JSON.parse(await zip.file(oldPath)!.async('string')) as { record: { createdAt: string } };
    metadata.record.createdAt = member.build.createdAt = '2025-01-01T00:00:00.000Z';
    const bytes = new TextEncoder().encode(JSON.stringify(metadata));
    const checksum = await sha256Bytes(bytes); member.metadataPath = 'builds/' + checksum + '.json';
    const entry = changed.entries.find((item) => item.path === oldPath)!;
    entry.path = member.metadataPath; entry.byteLength = bytes.length; entry.sha256 = checksum;
    zip.remove(oldPath); zip.file(member.metadataPath, bytes, { createFolders: false });
    const identity = { ...changed }; delete (identity as Partial<typeof identity>).deliveryId;
    changed.deliveryId = await canonicalJsonSha256(identity);
    zip.file('collection-manifest.json', JSON.stringify(changed));
    await expect(verifyCollectionArchive(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/timestamp/);
  });
  it('requires v1.1 reassembly instead of upgrading v1.0 claims by schema validation', async () => {
    const { deliveryId: priorId, ...identity } = archive.manifest;
    const legacy = { ...identity, schemaVersion: '1.0' };
    const zip = await JSZip.loadAsync(archive.bytes);
    zip.file('collection-manifest.json', JSON.stringify({ ...legacy, deliveryId: await canonicalJsonSha256(legacy) }));
    expect(priorId).not.toBe(await canonicalJsonSha256(legacy));
    await expect(verifyCollectionArchive(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/v1.0 requires reassembly as v1.1/);
  });
  it('does not silently correct contradictory native build evidence during assembly', async () => {
    const altered = { ...build, members: build.members.map((entry, index) => index ? entry : { ...entry, binding: { ...entry.binding!, humanApproval: 'approved' as const } }) };
    await expect(createCollectionArchive(altered, build.members[0]!.result!.familyBoard, 'test-only')).rejects.toThrow(/Native build evidence differs at humanApproval/);
  });
  it('rejects partial delivery, tampering, unlisted paths and swapped members', async () => {
    await expect(createCollectionArchive({ ...build, complete: false }, new Uint8Array(), 'test-only')).rejects.toThrow(/Incomplete/);
    const tamper = archive.bytes.slice(); tamper[200] ^= 1; await expect(verifyCollectionArchive(tamper)).rejects.toThrow();
    const zip = await JSZip.loadAsync(archive.bytes); zip.file('private/credential.json', '{}'); await expect(verifyCollectionArchive(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/inventory/);
    const collision = await JSZip.loadAsync(archive.bytes); collision.file('SOURCE/collection.json', '{}', { createFolders: false });
    await expect(verifyCollectionArchive(await collision.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/collide|duplicate/i);
    const traversal = await JSZip.loadAsync(archive.bytes); traversal.file('source/../foreign.json', '{}', { createFolders: false });
    await expect(verifyCollectionArchive(await traversal.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/path|traversal|segment/i);
    const swapped = { ...build, members: build.members.map((entry, index) => index ? entry : { ...entry, member: build.source.members[1]! }) };
    await expect(createCollectionArchive(swapped, build.members[0]!.result!.familyBoard, 'test-only')).rejects.toThrow(/selection|binding|identity/i);
  }, 120_000);
  it('enforces deterministic reimport, isolated update and conflicts before execution', async () => {
    // Explicit planner-only scope; native acceptance is separate.
    const manifest = { ...archive.manifest, preview: { ...archive.manifest.preview, scope: 'final-glb-coordinated-scene' as const } };
    const snapshot: CollectionEngineSnapshot = { schemaVersion: '1.0', engine: 'unreal-5.3', collectionId: manifest.collectionId, dirty: false, members: [], occupiedSlots: [] };
    const initial = await createCollectionImportPlan(manifest, snapshot); expect(initial.actions.map((action) => action.action)).toEqual(Array(4).fill('create'));
    expect(await createCollectionImportPlan(manifest, snapshot)).toEqual(initial);
    for (const member of manifest.members) snapshot.members.push({ memberId: member.memberId, familyId: member.familyId, slotId: await collectionSlotId(manifest.collectionId, member.memberId), packageSha256: member.packageSha256, managedState: 'verified', managedFingerprint: 'a'.repeat(64) });
    const authored = { placement: [42, 7, -8], materialOverride: '/Game/MyMaterial', unrelated: 'untouched' }; const baseline = canonicalJson(authored);
    const applyMember = vi.fn(async () => undefined); const preflightAll = vi.fn(async () => undefined); const executor = { inspect: async () => snapshot, preflightAll, applyMember };
    await applyCollectionImportPlan(manifest, await createCollectionImportPlan(manifest, snapshot), executor); expect(applyMember).not.toHaveBeenCalled();
    const update = structuredClone(manifest); update.members[0]!.packageSha256 = 'b'.repeat(64); const plan = await createCollectionImportPlan(update, snapshot);
    expect(plan.actions.map((action) => action.action)).toEqual(['deterministic-update', 'verified-reuse', 'verified-reuse', 'verified-reuse']);
    await applyCollectionImportPlan(update, plan, executor); expect(applyMember).toHaveBeenCalledTimes(1); expect(canonicalJson(authored)).toBe(baseline);
    snapshot.members[3]!.managedState = 'conflict'; const conflict = await createCollectionImportPlan(update, snapshot); applyMember.mockClear(); preflightAll.mockClear();
    await expect(applyCollectionImportPlan(update, conflict, executor)).rejects.toThrow('COLLECTION_IMPORT_CONFLICT_BEFORE_MUTATION'); expect(applyMember).not.toHaveBeenCalled(); expect(preflightAll).not.toHaveBeenCalled();
    snapshot.dirty = true; await expect(applyCollectionImportPlan(update, plan, executor)).rejects.toThrow('STALE_COLLECTION_IMPORT_PLAN');
    expect((await createCollectionImportPlan(archive.manifest, { ...snapshot, dirty: false })).actions.every((action) => action.action === 'unsupported')).toBe(true);
  });
});
