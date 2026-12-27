import type { AppState, AssetBuildRecord, FamilyRecord, ProjectSettings } from '../types';
import { assertCollections, type CollectionSource } from '../core/collections';
import { normalizeWorkspace } from '../core/workspace';
import { assertCatalogIntake, createEmptyCatalogIntake } from '../core/catalogContracts';
import { isCatalogIntakeV2, migrateCatalogIntakeV2 } from '../core/catalogMigration';
import {
  CACHE_KEY_CONTRACT_VERSION,
  CANONICAL_JSON_CONTRACT,
  NATIVE_WORKSPACE_FORMAT_VERSION,
  SOURCE_INVENTORY_PATH,
  SOURCE_ROOT_IDENTITY_PATH,
  WORKSPACE_INDEX_PATH,
  type CanonicalDocument,
  type NativeContentObject,
  type NativeRevisionRecord,
  type NativeRevisionRefs,
  type NativeSourceInventory,
  type NativeWorkspaceIndex,
  type Sha256,
  type WorkspaceVersionSet,
  assertCaseInsensitiveUniquePaths,
  canonicalJson,
  canonicalJsonSha256,
  createCanonicalDocument,
  sha256Bytes,
  validateNativeRevisionRecord,
  validateNativeSourceInventory,
  validateNativeWorkspaceIndex
} from './contracts';

export const CURRENT_WORKSPACE_VERSIONS: WorkspaceVersionSet = {
  workspaceFormat: NATIVE_WORKSPACE_FORMAT_VERSION,
  canonicalJson: CANONICAL_JSON_CONTRACT,
  compiler: '0.3.0',
  generator: '0.3.1',
  generatorCapability: '3.0',
  lodPolicy: '2.0.0',
  detailPolicy: '1.0.0',
  materialRecipe: '1.0.0',
  textureRecipe: '1.0.0',
  presentation: '2.0.0',
  renderProfile: '2.0.0',
  familyBoard: '1.0.0',
  evidenceSignature: '1.0.0',
  manifest: '3.0.0',
  package: 'forgepack-v3',
  unrealAdapter: '1.2.0',
  cacheKeyContract: CACHE_KEY_CONTRACT_VERSION
};

export interface NativeSourceSnapshot {
  sourceRootHash: Sha256;
  sourceRootIdentityCanonicalJson: string;
  documents: CanonicalDocument[];
  inventory: NativeSourceInventory;
  inventoryDocument: CanonicalDocument;
}

export interface RevisionCreationOptions {
  parentRevisionIds: Sha256[];
  activeLine: string;
  createdAt: string;
  authorKind: NativeRevisionRecord['authorKind'];
  reason: string;
  labels?: string[];
  restoredFromRevisionId?: Sha256 | null;
  forkedFrom?: NativeRevisionRecord['forkedFrom'];
  migration?: NativeRevisionRecord['migration'];
}

interface RevisionIdentity {
  schemaVersion: '1.0' | '2.0';
  parentRevisionIds: Sha256[];
  activeLine: string;
  sourceRootHash: Sha256;
  contentObjects: NativeContentObject[];
  authorKind: NativeRevisionRecord['authorKind'];
  reason: string;
  versions: WorkspaceVersionSet;
  labels: string[];
  restoredFromRevisionId: Sha256 | null;
  forkedFrom: NativeRevisionRecord['forkedFrom'];
  migration: NativeRevisionRecord['migration'];
}

function jsonSource(value: unknown, path = '$'): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path} contains a non-finite number.`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      if (entry === undefined) throw new Error(`${path}[${index}] is undefined.`);
      return jsonSource(entry, `${path}[${index}]`);
    });
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) result[key] = jsonSource(entry, `${path}.${key}`);
    }
    return result;
  }
  throw new Error(`${path} contains non-JSON type ${typeof value}.`);
}

function assertPortableIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw new Error(`${label} is not a portable source identifier: ${value}`);
}

function familySource(family: FamilyRecord): unknown {
  return { schemaVersion: '1.0', kind: 'asset-forge-family-source', family: jsonSource(family) };
}

function commonSources(state: AppState): Array<{ path: string; kind: CanonicalDocument['kind']; value: unknown }> {
  const settings: ProjectSettings = state.settings;
  return [
    {
      path: 'source/catalog.json',
      kind: 'catalog',
      value: jsonSource({ ...state.catalogIntake, legacyRecords: state.catalogRecords })
    },
    {
      path: 'source/preferences.json',
      kind: 'preferences',
      value: {
        schemaVersion: '1.0', kind: 'asset-forge-preferences',
        autosave: settings.autosave, reduceMotion: settings.reduceMotion, aiMode: settings.aiMode
      }
    },
    {
      path: 'source/project-settings.json',
      kind: 'project-settings',
      value: {
        schemaVersion: '1.0', kind: 'asset-forge-project-settings',
        workspaceName: settings.workspaceName, activeProject: settings.activeProject,
        defaultTarget: settings.defaultTarget, defaultQuality: settings.defaultQuality
      }
    },
    {
      path: 'source/feedback.json',
      kind: 'feedback',
      value: {
        schemaVersion: '1.0', kind: 'asset-forge-feedback-source',
        ratings: jsonSource(state.ratings), pairwiseEvents: jsonSource(state.pairwiseEvents)
      }
    }
  ];
}

function nativeSourceInputs(state: AppState) {
  const normalized = normalizeWorkspace(jsonSource(state));
  const sourceInputs: Array<{ path: string; kind: CanonicalDocument['kind']; value: unknown }> = [];
  for (const family of [...normalized.families].sort((left, right) => left.id.localeCompare(right.id))) {
    assertPortableIdentifier(family.id, 'Family ID');
    sourceInputs.push({ path: `source/families/${family.id}.forgeasset.json`, kind: 'family', value: familySource(family) });
  }
  for (const collection of normalized.collections ?? []) {
    sourceInputs.push({ path: `source/collections/${collection.id}.forgecollection.json`, kind: 'collection', value: collection });
  }
  const schemaVersion = normalized.schemaVersion === 2 ? '2.0' as const : '1.0' as const;
  sourceInputs.push(...commonSources(normalized));
  sourceInputs.sort((left, right) => left.path.localeCompare(right.path));
  assertCaseInsensitiveUniquePaths(sourceInputs.map((input) => input.path));
  return { schemaVersion, sourceInputs };
}

/** Compare the same persisted source projection used for native documents.
 * Catalog review alone is cache-neutral; transient navigation, save timestamps
 * and separate build records never enter native source identity. */
export function nativeBuildSourceIdentity(state: AppState): string {
  const { schemaVersion, sourceInputs } = nativeSourceInputs(state);
  return canonicalJson({ schemaVersion, sourceInputs: sourceInputs.filter((input) => input.kind !== 'catalog') });
}

export async function createNativeSourceSnapshot(state: AppState): Promise<NativeSourceSnapshot> {
  const { schemaVersion, sourceInputs } = nativeSourceInputs(state);
  const documents = await Promise.all(sourceInputs.map((input) => createCanonicalDocument(input.path, input.kind, input.value)));
  documents.sort((left, right) => left.path.localeCompare(right.path));
  assertCaseInsensitiveUniquePaths(documents.map((document) => document.path));
  const entries: NativeContentObject[] = documents.map((document) => ({
    sourcePath: document.path,
    kind: document.kind as NativeContentObject['kind'],
    sha256: document.sha256,
    byteLength: document.byteLength,
    objectPath: `revisions/objects/sha256/${document.sha256.slice(0, 2)}/${document.sha256}.json`
  }));
  const sourceRootIdentityCanonicalJson = canonicalJson({
    schemaVersion,
    canonicalization: CANONICAL_JSON_CONTRACT,
    entries
  });
  const sourceRootHash = await sha256Bytes(sourceRootIdentityCanonicalJson);
  const inventory: NativeSourceInventory = { schemaVersion, canonicalization: CANONICAL_JSON_CONTRACT, sourceRootHash, entries };
  const validation = validateNativeSourceInventory(inventory);
  if (!validation.accepted) throw new Error(`Native source inventory rejected: ${validation.errors.join('; ')}`);
  const inventoryDocument = await createCanonicalDocument(SOURCE_INVENTORY_PATH, 'source-inventory', inventory);
  return { sourceRootHash, sourceRootIdentityCanonicalJson, documents, inventory, inventoryDocument };
}

export async function createWorkspaceIdentity(sourceRootHash: Sha256, nonce: Uint8Array): Promise<Sha256> {
  if (nonce.byteLength !== 32) throw new Error('Workspace identity nonce must contain exactly 32 random bytes.');
  return canonicalJsonSha256({
    schemaVersion: '1.0',
    format: 'asset-forge-native-workspace',
    sourceRootHash,
    nonce: Array.from(nonce, (byte) => byte.toString(16).padStart(2, '0')).join('')
  });
}

export function secureWorkspaceNonce(): Uint8Array {
  if (!globalThis.crypto?.getRandomValues) throw new Error('Cryptographic randomness is unavailable for workspace identity.');
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

export async function createWorkspaceIndex(
  workspaceId: Sha256,
  workspaceName: string,
  snapshot: NativeSourceSnapshot,
  timestamp: string,
  activeLine = 'main',
  headRevisionId: Sha256 | null = null
): Promise<{ index: NativeWorkspaceIndex; document: CanonicalDocument }> {
  const index: NativeWorkspaceIndex = {
    schemaVersion: snapshot.inventory.schemaVersion,
    format: 'asset-forge-native-workspace',
    workspaceId,
    workspaceName,
    createdAt: timestamp,
    updatedAt: timestamp,
    activeLine,
    headRevisionId,
    sourceRootHash: snapshot.sourceRootHash,
    sourceInventoryPath: SOURCE_INVENTORY_PATH,
    sourceRootIdentityPath: SOURCE_ROOT_IDENTITY_PATH,
    revisionRefsPath: 'revisions/refs.json',
    buildRecordsPath: 'builds/records',
    publicationRecordsPath: 'builds/publications',
    cacheIndexPath: '.assetforge/cache/index.json'
  };
  const validation = validateNativeWorkspaceIndex(index);
  if (!validation.accepted) throw new Error(`Native workspace index rejected: ${validation.errors.join('; ')}`);
  return { index, document: await createCanonicalDocument(WORKSPACE_INDEX_PATH, 'workspace-index', index) };
}

export async function createRevisionRecord(snapshot: NativeSourceSnapshot, options: RevisionCreationOptions): Promise<{
  identityCanonicalJson: string;
  record: NativeRevisionRecord;
  document: CanonicalDocument;
}> {
  const labels = [...new Set(options.labels ?? [])].sort((left, right) => left.localeCompare(right));
  const identity: RevisionIdentity = {
    schemaVersion: snapshot.inventory.schemaVersion,
    parentRevisionIds: [...options.parentRevisionIds],
    activeLine: options.activeLine,
    sourceRootHash: snapshot.sourceRootHash,
    contentObjects: snapshot.inventory.entries,
    authorKind: options.authorKind,
    reason: options.reason,
    versions: CURRENT_WORKSPACE_VERSIONS,
    labels,
    restoredFromRevisionId: options.restoredFromRevisionId ?? null,
    forkedFrom: options.forkedFrom ?? null,
    migration: options.migration ?? null
  };
  const identityCanonicalJson = canonicalJson(identity);
  const revisionId = await sha256Bytes(identityCanonicalJson);
  const record: NativeRevisionRecord = {
    schemaVersion: identity.schemaVersion,
    revisionId,
    identityCanonicalSha256: revisionId,
    parentRevisionIds: identity.parentRevisionIds,
    activeLine: identity.activeLine,
    sourceRootHash: identity.sourceRootHash,
    contentObjects: identity.contentObjects,
    createdAt: options.createdAt,
    authorKind: identity.authorKind,
    reason: identity.reason,
    versions: identity.versions,
    labels: identity.labels,
    restoredFromRevisionId: identity.restoredFromRevisionId,
    forkedFrom: identity.forkedFrom,
    migration: identity.migration
  };
  const validation = validateNativeRevisionRecord(record);
  if (!validation.accepted) throw new Error(`Native revision record rejected: ${validation.errors.join('; ')}`);
  const document = await createCanonicalDocument(`revisions/records/${revisionId}.json`, 'revision-record', record);
  return { identityCanonicalJson, record, document };
}

export async function createRevisionRefs(activeLine: string, headRevisionId: Sha256 | null): Promise<{ refs: NativeRevisionRefs; document: CanonicalDocument }> {
  const refs: NativeRevisionRefs = { schemaVersion: '1.0', activeLine, lines: [{ name: activeLine, headRevisionId }], labels: [] };
  return { refs, document: await createCanonicalDocument('revisions/refs.json', 'revision-refs', refs) };
}

function parseDocument<T>(document: CanonicalDocument): T {
  return JSON.parse(document.canonicalJson) as T;
}

export function restoreAppStateFromDocuments(
  documents: CanonicalDocument[],
  buildRecords: AssetBuildRecord[] = [],
  activeFamilyId?: string,
  sourceVersion?: '1.0' | '2.0'
): AppState {
  const collections = documents.filter((document) => document.kind === 'collection').map((document) => parseDocument<CollectionSource>(document));
  assertCollections(collections);
  const familyDocuments = documents.filter((document) => document.kind === 'family');
  const families = familyDocuments.map((document) => {
    const source = parseDocument<{ schemaVersion: '1.0'; kind: string; family: FamilyRecord }>(document);
    if (source.schemaVersion !== '1.0' || source.kind !== 'asset-forge-family-source') throw new Error(`Unsupported family source ${document.path}.`);
    return source.family;
  });
  const catalog = parseDocument<unknown>(requiredDocument(documents, 'catalog'));
  let catalogRecords: AppState['catalogRecords'];
  let catalogIntake: AppState['catalogIntake'];
  if (catalog && typeof catalog === 'object' && 'schemaVersion' in catalog && catalog.schemaVersion === '1.0') {
    const legacy = catalog as { kind?: unknown; records?: unknown };
    if (legacy.kind !== 'asset-forge-catalog-source' || !Array.isArray(legacy.records)) throw new Error('Unsupported native catalog v1 source document.');
    catalogRecords = legacy.records as AppState['catalogRecords'];
    catalogIntake = createEmptyCatalogIntake(catalogRecords);
  } else {
    const migrated = isCatalogIntakeV2(catalog) ? migrateCatalogIntakeV2(catalog) : catalog;
    assertCatalogIntake(migrated);
    catalogIntake = structuredClone(migrated);
    catalogRecords = structuredClone(migrated.legacyRecords);
  }
  const preferences = parseDocument<{ autosave: boolean; reduceMotion: boolean; aiMode: ProjectSettings['aiMode'] }>(requiredDocument(documents, 'preferences'));
  const project = parseDocument<Pick<ProjectSettings, 'workspaceName' | 'activeProject' | 'defaultTarget' | 'defaultQuality'>>(requiredDocument(documents, 'project-settings'));
  const feedback = parseDocument<{ ratings: AppState['ratings']; pairwiseEvents: AppState['pairwiseEvents'] }>(requiredDocument(documents, 'feedback'));
  return normalizeWorkspace({
    schemaVersion: collections.length || sourceVersion === '2.0' ? 2 : 1,
    ...(collections.length || sourceVersion === '2.0' ? { collections } : {}),
    families,
    builds: buildRecords,
    ratings: feedback.ratings,
    pairwiseEvents: feedback.pairwiseEvents,
    catalogRecords,
    catalogIntake,
    settings: { ...project, ...preferences },
    activeFamilyId: activeFamilyId && families.some((family) => family.id === activeFamilyId) ? activeFamilyId : families[0]?.id
  });
}

function requiredDocument(documents: CanonicalDocument[], kind: CanonicalDocument['kind']): CanonicalDocument {
  const matches = documents.filter((document) => document.kind === kind);
  if (matches.length !== 1) throw new Error(`Native source requires exactly one ${kind} document; received ${matches.length}.`);
  return matches[0]!;
}

export interface SemanticWorkspaceComparison {
  fromSourceRootHash: Sha256;
  toSourceRootHash: Sha256;
  groups: Array<{
    category: 'collections' | 'families' | 'specification/family DNA' | 'candidate parameters' | 'selected candidate' | 'ratings and pairwise decisions' | 'project bindings' | 'catalog source snapshots' | 'catalog records and facets' | 'catalog mappings' | 'mapping decisions' | 'settings' | 'build records';
    disposition: 'unchanged' | 'changed';
    changedIdentities: string[];
  }>;
}

export async function compareWorkspaceSemantically(
  from: AppState,
  to: AppState,
  fromSourceRootHash: Sha256,
  toSourceRootHash: Sha256
): Promise<SemanticWorkspaceComparison> {
  const byId = <T extends { id: string }>(items: T[]) => Object.fromEntries([...items].sort((left, right) => left.id.localeCompare(right.id)).map((item) => [item.id, item]));
  const changed = (left: unknown, right: unknown) => canonicalJson(jsonSource(left)) !== canonicalJson(jsonSource(right));
  const familyIds = [...new Set([...from.families.map((family) => family.id), ...to.families.map((family) => family.id)])].sort();
  const fromFamilies = byId(from.families);
  const toFamilies = byId(to.families);
  const identities = (selector: (family: FamilyRecord) => unknown) => familyIds.filter((id) => changed(fromFamilies[id] ? selector(fromFamilies[id]) : null, toFamilies[id] ? selector(toFamilies[id]) : null));
  const group = (category: SemanticWorkspaceComparison['groups'][number]['category'], changedIdentities: string[]) => ({
    category,
    disposition: changedIdentities.length > 0 ? 'changed' as const : 'unchanged' as const,
    changedIdentities
  });
  const buildIds = [...new Set([...from.builds.map((build) => build.id), ...to.builds.map((build) => build.id)])].sort();
  const fromBuilds = byId(from.builds);
  const toBuilds = byId(to.builds);
  return {
    fromSourceRootHash,
    toSourceRootHash,
    groups: [
      group('collections', changed(from.collections ?? [], to.collections ?? []) ? [...new Set([...(from.collections ?? []).map((entry) => entry.id), ...(to.collections ?? []).map((entry) => entry.id)])] : []),
      group('families', identities((family) => ({ id: family.id, lineage: family.parentFamilyId, status: family.status }))),
      group('specification/family DNA', identities((family) => ({ family: family.spec.family, generation: family.spec.generation, validationProfile: family.spec.validationProfile }))),
      group('candidate parameters', identities((family) => family.candidates.map((candidate) => ({ id: candidate.id, seed: candidate.seed, parameters: candidate.parameters, ...(candidate.grammar ? { candidateContractVersion: candidate.candidateContractVersion, grammar: candidate.grammar } : {}) })))),
      group('selected candidate', identities((family) => family.selectedCandidateId ?? null)),
      group('ratings and pairwise decisions', changed(from.ratings, to.ratings) || changed(from.pairwiseEvents, to.pairwiseEvents) ? ['workspace-feedback'] : []),
      group('project bindings', identities((family) => family.spec.projectBindings)),
      group('catalog source snapshots', changed(from.catalogIntake.snapshots, to.catalogIntake.snapshots) || from.catalogIntake.activeSnapshotId !== to.catalogIntake.activeSnapshotId ? ['catalog-snapshots'] : []),
      group('catalog records and facets', changed({ records: from.catalogIntake.records, facets: from.catalogIntake.facets, capabilities: from.catalogIntake.capabilities }, { records: to.catalogIntake.records, facets: to.catalogIntake.facets, capabilities: to.catalogIntake.capabilities }) ? ['catalog-demand'] : []),
      group('catalog mappings', changed(from.catalogIntake.mappings, to.catalogIntake.mappings) || changed(from.catalogRecords, to.catalogRecords) ? ['catalog-mappings'] : []),
      group('mapping decisions', changed(from.catalogIntake.ledgers, to.catalogIntake.ledgers) ? ['mapping-ledgers'] : []),
      group('settings', changed(from.settings, to.settings) ? ['project-settings', 'preferences'] : []),
      group('build records', buildIds.filter((id) => changed(fromBuilds[id] ?? null, toBuilds[id] ?? null)))
    ]
  };
}
