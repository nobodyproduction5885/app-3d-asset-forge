import Ajv2020 from 'ajv/dist/2020.js';
import collectionSchema from '../../schemas/collection-source-v1.schema.json';
import type { AppState, AssetCandidate, FamilyRecord, ProductionSelection, QualityProfile } from '../types';
import { assertCandidateBelongsToFamily, assertEnabledTarget } from './buildContract';
import { normalizeProductionSelections, productionSelectionForRepresentative } from './productionSelection';
import { canonicalJson, canonicalJsonSha256 } from '../workspace/contracts';

export const COLLECTION_SOURCE_VERSION = '1.0' as const;
export const MAX_COLLECTION_MEMBERS = 16;
export const MAX_MEMBER_SELECTIONS = 8;

export interface CollectionMember {
  id: string;
  familyId: string;
  candidateId: string;
  selections: ProductionSelection[];
  targetProfile: string;
  quality: QualityProfile;
  buildability: { state: 'ready' | 'blocked' | 'missing-selection' | 'unsupported'; reason: string };
  presentation: { positionMeters: [number, number, number]; yawDegrees: number };
}

export interface CollectionSource {
  schemaVersion: '1.0';
  kind: 'asset-forge-collection-source';
  id: string;
  slug: string;
  name: string;
  description: string;
  members: CollectionMember[];
  presentation: { units: 'meters'; style: 'neutral-studio'; layoutAffectsBuildIdentity: false };
}

const validate = new Ajv2020({ allErrors: true, strict: false }).compile(collectionSchema);

export function assertCollectionSource(value: unknown): asserts value is CollectionSource {
  if (!validate(value)) throw new Error(`Collection source rejected: ${validate.errors?.map((error) => `${error.instancePath} ${error.message}`).join('; ')}`);
  const collection = value as unknown as CollectionSource;
  const ids = collection.members.map((member) => member.id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new Error('Collection member IDs collide case-insensitively.');
  for (const member of collection.members) {
    const selections = member.selections.map((selection) => canonicalJson(selection));
    if (new Set(selections).size !== selections.length) throw new Error(`Duplicate explicit selection in ${member.id}.`);
    if (member.buildability.state === 'ready' && member.selections.length === 0) throw new Error(`Ready member ${member.id} requires a selection.`);
  }
}

export function assertCollections(value: unknown): asserts value is CollectionSource[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('Workspace collections must be an array of at most 256 sources.');
  value.forEach(assertCollectionSource);
  for (const field of ['id', 'slug'] as const) {
    const keys = value.map((source) => source[field].toLowerCase());
    if (new Set(keys).size !== keys.length) throw new Error(`Collection ${field}s collide case-insensitively.`);
  }
}

/** Layout is source/revision identity, but never changes a member's production recipe. */
export async function collectionBuildIdentity(source: CollectionSource): Promise<string> {
  assertCollectionSource(source);
  return canonicalJsonSha256({ schemaVersion: '1.0', collectionId: source.id, members: source.members.map(({ id, familyId, candidateId, selections, targetProfile, quality }) => ({ id, familyId, candidateId, selections, targetProfile, quality })) });
}

export function resolveCollectionMember(member: CollectionMember, families: readonly FamilyRecord[]): {
  status: CollectionMember['buildability']; family?: FamilyRecord; candidate?: AssetCandidate;
} {
  const fail = (state: CollectionMember['buildability']['state'], reason: string) => ({ status: { state, reason } });
  const matches = families.filter((family) => family.id === member.familyId);
  if (matches.length !== 1) return fail('blocked', `Expected exactly one family ${member.familyId}; found ${matches.length}.`);
  const family = matches[0]!;
  const candidates = family.candidates.filter((candidate) => candidate.id === member.candidateId);
  if (candidates.length !== 1) return fail('missing-selection', `Exact candidate ${member.candidateId} is unavailable.`);
  if (!member.selections.length) return fail('missing-selection', 'Choose at least one explicit production selection.');
  if (member.quality !== 'game-ready' || !['axe', 'foundation', 'wall', 'beacon'].includes(family.spec.family.classification.archetype)) return fail('unsupported', 'This collection workflow supports the four existing game-ready production families.');
  try {
    if (family.id !== family.spec.family.familyId) throw new Error('Family record and specification identities differ.');
    assertCandidateBelongsToFamily(family.spec, candidates[0]!);
    assertEnabledTarget(family.spec, member.targetProfile);
    normalizeProductionSelections(family.spec, member.selections);
    return { status: { state: 'ready', reason: 'Exact family, candidate, target and selections resolve; production validation runs at build.' }, family, candidate: candidates[0]! };
  } catch (error) {
    return fail('blocked', error instanceof Error ? error.message : String(error));
  }
}

export function refreshCollectionBuildability(source: CollectionSource, families: readonly FamilyRecord[]): CollectionSource {
  return { ...source, members: source.members.map((member) => ({ ...member, buildability: resolveCollectionMember(member, families).status })) };
}

export function createOutpostStarter(state: AppState, id = 'outpost-starter', targetProfile = 'unreal-realtime'): CollectionSource {
  const archetypes = ['axe', 'foundation', 'wall', 'beacon'];
  const members = archetypes.map((archetype, index): CollectionMember => {
    const family = state.families.find((entry) => entry.spec.family.classification.archetype === archetype);
    if (!family) throw new Error(`Outpost Starter requires an existing ${archetype} family.`);
    const candidate = family.candidates.find((entry) => entry.id === family.selectedCandidateId) ?? family.candidates[0];
    if (!candidate) throw new Error(`Choose or generate a candidate for ${family.spec.family.displayName}.`);
    const representatives = ['forged-iron-used', 'modular-foundation', 'corner-assembly', 'signal-beacon'];
    return {
      id: archetype, familyId: family.id, candidateId: candidate.id,
      selections: [productionSelectionForRepresentative(archetype, representatives[index]!)],
      targetProfile, quality: 'game-ready', buildability: { state: 'ready', reason: 'Pending exact source resolution.' },
      presentation: { positionMeters: [[-3, 0, 0], [0, 0, 0], [0, 0, 3], [3, 0, 0]][index]! as [number, number, number], yawDegrees: 0 }
    };
  });
  const source = refreshCollectionBuildability({ schemaVersion: '1.0', kind: 'asset-forge-collection-source', id, slug: id, name: 'Outpost Starter', description: 'A utility axe, modular foundation, wall/corner and signal Beacon, using exact existing production selections.', members, presentation: { units: 'meters', style: 'neutral-studio', layoutAffectsBuildIdentity: false } }, state.families);
  assertCollectionSource(source);
  return source;
}

/** Captures collection + family source and session. Call after every asynchronous boundary. */
export class CollectionOperationGuard {
  private cancelled = false;
  private readonly identity: string;
  constructor(private readonly current: () => string) { this.identity = current(); }
  cancel(): void { this.cancelled = true; }
  assertCurrent(): void {
    if (this.cancelled) throw new Error('COLLECTION_OPERATION_CANCELLED');
    if (this.current() !== this.identity) throw new Error('STALE_COLLECTION_OPERATION');
  }
}
