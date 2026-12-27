import { assertCollectionJsonSchema } from './collectionContracts';
import type { CollectionManifest } from './collectionArchive';
import { canonicalJson, canonicalJsonSha256 } from '../workspace/contracts';

export type CollectionEngine = 'unreal-5.3' | 'unity-6000.5-hdrp';
export type CollectionImportAction = 'create' | 'verified-reuse' | 'deterministic-update' | 'explicit-conflict' | 'unsupported';
export interface CollectionEngineMember {
  memberId: string;
  familyId: string;
  packageSha256: string;
  slotId: string;
  managedState: 'verified' | 'conflict';
  // The engine inspector owns this fingerprint. Transform/material overrides are separate game data.
  managedFingerprint: string;
}
export interface CollectionEngineSnapshot {
  schemaVersion: '1.0';
  engine: CollectionEngine;
  collectionId: string;
  dirty: boolean;
  members: CollectionEngineMember[];
  occupiedSlots: string[];
}
export interface CollectionImportPlan {
  schemaVersion: '1.0';
  adapterVersion: '1.0.0';
  familyAdapter: 'unreal-1.2.0' | 'unity-hdrp-1.0.0';
  collectionId: string;
  deliveryId: string;
  engine: CollectionEngine;
  snapshotSha256: string;
  planId: string;
  executable: boolean;
  actions: Array<{ memberId: string; slotId: string; action: CollectionImportAction; reason: string; fromPackageSha256: string | null; toPackageSha256: string }>;
}

export async function collectionSlotId(collectionId: string, memberId: string): Promise<string> {
  return `afc_${(await canonicalJsonSha256({ collectionId, memberId })).slice(0, 32)}`;
}

function assertSnapshot(snapshot: CollectionEngineSnapshot): void {
  assertCollectionJsonSchema('snapshot', snapshot);
  if (snapshot.schemaVersion !== '1.0' || !['unreal-5.3', 'unity-6000.5-hdrp'].includes(snapshot.engine) || typeof snapshot.dirty !== 'boolean' || !Array.isArray(snapshot.members) || !Array.isArray(snapshot.occupiedSlots) || snapshot.members.length > 16) throw new Error('Invalid collection engine inspection.');
  if (new Set(snapshot.members.map((entry) => entry.memberId)).size !== snapshot.members.length || new Set(snapshot.members.map((entry) => entry.slotId)).size !== snapshot.members.length) throw new Error('Conflicting engine member inventory.');
  for (const member of snapshot.members) if (!/^[0-9a-f]{64}$/.test(member.packageSha256) || !/^[0-9a-f]{64}$/.test(member.managedFingerprint) || !['verified', 'conflict'].includes(member.managedState)) throw new Error('Invalid engine member inspection binding.');
}

/** Non-mutating classification above independently verified per-family adapters. */
export async function createCollectionImportPlan(manifest: CollectionManifest, snapshot: CollectionEngineSnapshot): Promise<CollectionImportPlan> {
  assertSnapshot(snapshot);
  if (manifest.collectionId !== snapshot.collectionId) throw new Error('Collection inspection identity mismatch.');
  const actions: CollectionImportPlan['actions'] = [];
  for (const member of manifest.members) {
    const slotId = await collectionSlotId(manifest.collectionId, member.memberId);
    const prior = snapshot.members.find((entry) => entry.memberId === member.memberId);
    let action: CollectionImportAction = 'create';
    let reason = 'Create one stable member placement using the verified family adapter.';
    const targetSupported = snapshot.engine === 'unreal-5.3' ? ['unreal-realtime', 'engine-neutral-glb'].includes(member.targetProfile) : ['unity-hdrp-realtime', 'engine-neutral-glb'].includes(member.targetProfile);
    if (!targetSupported || manifest.preview.scope !== 'final-glb-coordinated-scene') { action = 'unsupported'; reason = 'Executable production evidence and a matching engine target are required.'; }
    else if (snapshot.dirty || (prior && (prior.familyId !== member.familyId || prior.slotId !== slotId || prior.managedState !== 'verified')) || (!prior && snapshot.occupiedSlots.includes(slotId))) { action = 'explicit-conflict'; reason = 'Dirty state, occupied identity or managed content drift must be resolved before any mutation.'; }
    else if (prior) {
      action = prior.packageSha256 === member.packageSha256 ? 'verified-reuse' : 'deterministic-update';
      reason = action === 'verified-reuse' ? 'Exact verified package and managed placement; zero asset, placement or save operations.' : 'Update this member through the family adapter; retain stable placement, unrelated members and game-authored overrides.';
    }
    actions.push({ memberId: member.memberId, slotId, action, reason, fromPackageSha256: prior?.packageSha256 ?? null, toPackageSha256: member.packageSha256 });
  }
  for (const prior of snapshot.members.filter((entry) => !manifest.members.some((member) => member.memberId === entry.memberId))) actions.push({ memberId: prior.memberId, slotId: prior.slotId, action: 'explicit-conflict', reason: 'A previously placed member was removed from the source. Explicitly resolve its placement before import.', fromPackageSha256: prior.packageSha256, toPackageSha256: prior.packageSha256 });
  const identity = { schemaVersion: '1.0' as const, adapterVersion: '1.0.0' as const, familyAdapter: snapshot.engine === 'unreal-5.3' ? 'unreal-1.2.0' as const : 'unity-hdrp-1.0.0' as const, collectionId: manifest.collectionId, deliveryId: manifest.deliveryId, engine: snapshot.engine, snapshotSha256: await canonicalJsonSha256(snapshot), executable: actions.every((entry) => entry.action !== 'explicit-conflict' && entry.action !== 'unsupported'), actions };
  return { ...identity, planId: await canonicalJsonSha256(identity) };
}

export interface CollectionImportExecutor {
  inspect(): Promise<CollectionEngineSnapshot>;
  preflightAll(plan: CollectionImportPlan): Promise<void>;
  applyMember(action: CollectionImportPlan['actions'][number]): Promise<void>;
}

export async function applyCollectionImportPlan(manifest: CollectionManifest, plan: CollectionImportPlan, executor: CollectionImportExecutor): Promise<void> {
  const fresh = await createCollectionImportPlan(manifest, await executor.inspect());
  if (canonicalJson(fresh) !== canonicalJson(plan)) throw new Error('STALE_COLLECTION_IMPORT_PLAN');
  if (!plan.executable) throw new Error('COLLECTION_IMPORT_CONFLICT_BEFORE_MUTATION');
  await executor.preflightAll(plan);
  // No writes, including saves or receipts, for an unchanged reimport.
  for (const action of plan.actions) if (action.action !== 'verified-reuse') await executor.applyMember(action);
}
