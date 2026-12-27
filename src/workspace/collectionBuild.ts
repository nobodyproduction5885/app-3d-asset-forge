import type { AppState, FamilyBoardRenderer } from '../types';
import type { VisualEvidenceProvider } from '../core/evidence';
import { assertCollectionSource, CollectionOperationGuard, resolveCollectionMember, type CollectionSource, type CollectionMember } from '../core/collections';
import { compileProductionBuild, createProductionForgePackage, type ProductionBuildResult } from '../core/productionPack';
import { createProductionCacheIdentity, NativeProductionCacheService, type ProductionCacheIdentity } from './buildCache';
import type { WorkspaceSessionController } from './sessionController';
import type { NativeBuildBinding, NativeRevisionRecord, CanonicalDocument } from './contracts';
import { canonicalJson } from './contracts';
import { createNativeSourceSnapshot } from './sourceSnapshot';

export interface CollectionMemberResult {
  member: CollectionMember;
  disposition: 'verified-cache-hit' | 'built-fresh' | 'blocked' | 'missing-selection' | 'unsupported' | 'cancelled' | 'failed';
  reason: string;
  result?: ProductionBuildResult;
  packageBytes?: Uint8Array;
  binding?: NativeBuildBinding;
}

export interface CollectionBuildResult {
  source: CollectionSource;
  revision: NativeRevisionRecord;
  sourceDocuments: CanonicalDocument[];
  members: CollectionMemberResult[];
  complete: boolean;
}

export interface CollectionBuildServices {
  controller: WorkspaceSessionController;
  evidenceProvider: VisualEvidenceProvider;
  boardRenderer: FamilyBoardRenderer;
  renderFingerprint(archetype: string): Promise<string>;
  guard: CollectionOperationGuard;
  onProgress?(results: CollectionMemberResult[], message: string): void;
}

export async function buildCollection(state: AppState, source: CollectionSource, services: CollectionBuildServices): Promise<CollectionBuildResult> {
  assertCollectionSource(source);
  const { controller, guard } = services;
  guard.assertCurrent();
  if (controller.status.backendKind !== 'native' || controller.status.access !== 'writer') throw new Error('Collection deliveries require an open writable native workspace.');
  if (!source.members.length) throw new Error('A complete collection must contain at least one member.');
  if (canonicalJson((state.collections ?? []).find((entry) => entry.id === source.id) ?? null) !== canonicalJson(source)) throw new Error('Collection source differs from the workspace source. Save its exact choices before building.');
  const snapshot = await createNativeSourceSnapshot(state);
  guard.assertCurrent();
  let revision = controller.currentSnapshot.revisions.find((entry) => entry.revisionId === controller.status.activeRevisionId && entry.sourceRootHash === snapshot.sourceRootHash);
  if (!revision) {
    const id = await controller.checkpointNow(state, 'pre-build-checkpoint');
    guard.assertCurrent();
    revision = controller.currentSnapshot.revisions.find((entry) => entry.revisionId === id);
  }
  if (!revision || revision.sourceRootHash !== snapshot.sourceRootHash) throw new Error('Collection checkpoint did not bind the exact source.');
  // Repeated semantic checkpoints of identical bytes reuse the first contiguous exact-source revision.
  while (revision.parentRevisionIds.length === 1) {
    const parentId: string = revision.parentRevisionIds[0]!;
    const parent: NativeRevisionRecord | undefined = controller.currentSnapshot.revisions.find((entry) => entry.revisionId === parentId);
    if (!parent || parent.sourceRootHash !== snapshot.sourceRootHash) break;
    revision = parent;
  }
  const cache = new NativeProductionCacheService(controller, () => guard.assertCurrent());
  const results: CollectionMemberResult[] = [];
  for (const member of source.members) {
    let cacheIdentity: ProductionCacheIdentity | undefined;
    try {
      guard.assertCurrent();
      const resolved = resolveCollectionMember(member, state.families);
      if (resolved.status.state !== 'ready' || !resolved.family || !resolved.candidate) {
        results.push({ member, disposition: resolved.status.state === 'ready' ? 'blocked' : resolved.status.state, reason: resolved.status.reason });
        continue;
      }
      services.onProgress?.(results, `Resolving ${member.id} (${results.length + 1}/${source.members.length})`);
      const { family, candidate } = resolved;
      const requests = member.selections.map((selection) => ({ selection }));
      const fingerprint = await services.renderFingerprint(family.spec.family.classification.archetype);
      guard.assertCurrent();
      cacheIdentity = await createProductionCacheIdentity(controller, state, family.spec, candidate, requests, member.targetProfile, fingerprint, 'collection-member');
      guard.assertCurrent();
      const cached = await cache.lookup(cacheIdentity, family.spec, candidate);
      guard.assertCurrent();
      let result: ProductionBuildResult;
      let packageBytes: Uint8Array;
      let disposition: 'verified-cache-hit' | 'built-fresh';
      if (cached.disposition === 'verified-cache-hit') {
        ({ result, packageBytes } = cached);
        disposition = 'verified-cache-hit';
      } else {
        result = await compileProductionBuild(family.spec, candidate, requests, member.targetProfile, services.evidenceProvider, services.boardRenderer);
        guard.assertCurrent();
        if (result.record.manifest.technicalEligibility !== 'passed' || result.record.manifest.packageDisposition !== 'ordinary-review') {
          results.push({ member, disposition: 'blocked', reason: `Production validation blocked this member (${result.record.validation.errors} errors).`, result });
          continue;
        }
        const blob = await createProductionForgePackage(family.spec, candidate, result);
        guard.assertCurrent();
        packageBytes = new Uint8Array(await blob.arrayBuffer());
        guard.assertCurrent();
        await cache.store(cacheIdentity, packageBytes, result, family.spec, candidate);
        guard.assertCurrent();
        disposition = 'built-fresh';
      }
      const manifest = result.record.manifest;
      if (manifest.familyId !== member.familyId || manifest.candidateId !== member.candidateId || manifest.targetProfile !== member.targetProfile || result.record.quality !== member.quality || canonicalJson(manifest.variants.map((variant) => variant.selection)) !== canonicalJson(member.selections)) throw new Error('Exact build-member identity mismatch.');
      const binding = await cache.recordBuild(cacheIdentity, packageBytes, result);
      guard.assertCurrent();
      results.push({ member, disposition, reason: `${disposition}: verified package and immutable native build record.`, result, packageBytes, binding });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // A stale operation must never produce a deliverable, even when earlier members succeeded.
      if (/STALE_|CANCELLED/.test(reason)) throw error;
      results.push({ member, disposition: 'failed', reason });
    } finally {
      services.onProgress?.([...results], `Resolved ${results.length}/${source.members.length} members`);
    }
  }
  guard.assertCurrent();
  return { source: structuredClone(source), revision, sourceDocuments: snapshot.documents, members: results, complete: results.length === source.members.length && results.every((entry) => entry.packageBytes && entry.binding && ['built-fresh', 'verified-cache-hit'].includes(entry.disposition)) };
}
