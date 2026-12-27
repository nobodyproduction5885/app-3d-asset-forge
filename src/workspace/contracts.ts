import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import commonSchemaV2 from '../../schemas/native-workspace-common-v2.schema.json';
import workspaceIndexSchemaV2 from '../../schemas/native-workspace-index-v2.schema.json';
import sourceInventorySchemaV2 from '../../schemas/native-source-inventory-v2.schema.json';
import revisionRecordSchemaV2 from '../../schemas/native-revision-record-v2.schema.json';
import portableManifestSchemaV2 from '../../schemas/portable-workspace-manifest-v2.schema.json';
import commonSchema from '../../schemas/native-workspace-common-v1.schema.json';
import workspaceIndexSchema from '../../schemas/native-workspace-index-v1.schema.json';
import sourceInventorySchema from '../../schemas/native-source-inventory-v1.schema.json';
import revisionRecordSchema from '../../schemas/native-revision-record-v1.schema.json';
import revisionRefsSchema from '../../schemas/native-revision-refs-v1.schema.json';
import cacheKeySchema from '../../schemas/native-cache-key-v1.schema.json';
import cacheEntrySchema from '../../schemas/native-cache-entry-v1.schema.json';
import buildBindingSchema from '../../schemas/native-build-binding-v1.schema.json';
import transactionJournalSchema from '../../schemas/native-transaction-journal-v1.schema.json';
import portableManifestSchema from '../../schemas/portable-workspace-manifest-v1.schema.json';
import commandResultSchema from '../../schemas/native-workspace-command-v1.schema.json';

export const NATIVE_WORKSPACE_FORMAT_VERSION = '1.0.0' as const;
export const CANONICAL_JSON_CONTRACT = 'asset-forge-canonical-json-v1' as const;
export const CACHE_KEY_CONTRACT_VERSION = '1.0.0' as const;
export const NATIVE_WORKSPACE_SUFFIX = '.forgeworkspace' as const;
export const PORTABLE_WORKSPACE_SUFFIX = '.forgeworkspace.zip' as const;
export const WORKSPACE_INDEX_PATH = 'workspace.forgeworkspace.json' as const;
export const SOURCE_INVENTORY_PATH = 'source/inventory.json' as const;
export const SOURCE_ROOT_IDENTITY_PATH = 'source/root-identity.json' as const;
export const REVISION_REFS_PATH = 'revisions/refs.json' as const;
export const CACHE_INDEX_PATH = '.assetforge/cache/index.json' as const;
export const MAX_CANONICAL_DOCUMENT_BYTES = 64 * 1024 * 1024;
export const MAX_BINARY_CHUNK_BYTES = 512 * 1024;

export type Sha256 = string;
export type NativeSourceKind = 'collection' | 'family' | 'catalog' | 'preferences' | 'project-settings' | 'feedback';
export type CacheScope = 'geometry-material' | 'visual-evidence' | 'target-adapter' | 'package-assembly';
export type WorkspaceAccess = 'writer' | 'read-only';
export type RecoveryClassification = 'safe-to-complete' | 'safe-to-roll-back' | 'manual-conflict';

export interface WorkspaceVersionSet {
  workspaceFormat: typeof NATIVE_WORKSPACE_FORMAT_VERSION;
  canonicalJson: typeof CANONICAL_JSON_CONTRACT;
  compiler: string;
  generator: string;
  generatorCapability: string;
  lodPolicy: string;
  detailPolicy: string;
  materialRecipe: string;
  textureRecipe: string;
  presentation: string;
  renderProfile: string;
  familyBoard: string;
  evidenceSignature: string;
  manifest: string;
  package: string;
  unrealAdapter: string;
  cacheKeyContract: typeof CACHE_KEY_CONTRACT_VERSION;
}

export interface NativeContentObject {
  sourcePath: string;
  kind: NativeSourceKind;
  sha256: Sha256;
  byteLength: number;
  objectPath: string;
}

export interface NativeSourceInventory {
  schemaVersion: '1.0' | '2.0';
  canonicalization: typeof CANONICAL_JSON_CONTRACT;
  sourceRootHash: Sha256;
  entries: NativeContentObject[];
}

export interface NativeWorkspaceIndex {
  schemaVersion: '1.0' | '2.0';
  format: 'asset-forge-native-workspace';
  workspaceId: Sha256;
  workspaceName: string;
  createdAt: string;
  updatedAt: string;
  activeLine: string;
  headRevisionId: Sha256 | null;
  sourceRootHash: Sha256;
  sourceInventoryPath: typeof SOURCE_INVENTORY_PATH;
  sourceRootIdentityPath: typeof SOURCE_ROOT_IDENTITY_PATH;
  revisionRefsPath: typeof REVISION_REFS_PATH;
  buildRecordsPath: 'builds/records';
  publicationRecordsPath: 'builds/publications';
  cacheIndexPath: typeof CACHE_INDEX_PATH;
}

export interface NativeRevisionRecord {
  schemaVersion: '1.0' | '2.0';
  revisionId: Sha256;
  identityCanonicalSha256: Sha256;
  parentRevisionIds: Sha256[];
  activeLine: string;
  sourceRootHash: Sha256;
  contentObjects: NativeContentObject[];
  createdAt: string;
  authorKind: 'user' | 'migration' | 'system-pre-build' | 'restore' | 'fork';
  reason: string;
  versions: WorkspaceVersionSet;
  labels: string[];
  restoredFromRevisionId: Sha256 | null;
  forkedFrom: { workspaceId: Sha256; revisionId: Sha256 } | null;
  migration: { legacySchemaVersion: 1 | 2; legacySourceHash: Sha256; browserRecoveryRetained: true } | null;
}

export interface NativeRevisionRefs {
  schemaVersion: '1.0';
  activeLine: string;
  lines: Array<{ name: string; headRevisionId: Sha256 | null }>;
  labels: Array<{ label: string; revisionId: Sha256 }>;
}

export interface NativeCacheKey {
  schemaVersion: '1.0';
  contract: 'asset-forge-cache-key';
  scope: CacheScope;
  sourceRevisionId: Sha256;
  sourceRootHash: Sha256;
  familyId: string;
  candidateId: string;
  candidateSeed: number;
  candidateParametersHash: Sha256;
  selectionsHash: Sha256;
  target: string;
  quality: string;
  versions: WorkspaceVersionSet;
  renderEnvironmentFingerprint: Sha256 | null;
}

export interface NativeCachePayload {
  path: string;
  sha256: Sha256;
  byteLength: number;
  mediaType: string;
}

export interface NativeCacheEntry {
  schemaVersion: '1.0';
  cacheKey: NativeCacheKey;
  cacheKeyHash: Sha256;
  artifactKind: CacheScope;
  dependencyKeys: Sha256[];
  sourceRevisionId: Sha256;
  sourceRootHash: Sha256;
  createdAt: string;
  lastVerifiedAt: string;
  lastAccessedAt: string;
  byteSize: number;
  payloads: NativeCachePayload[];
  versions: WorkspaceVersionSet;
  validationDisposition: 'technically-eligible' | 'blocked-diagnostic' | 'not-cacheable';
  status: 'verified' | 'stale' | 'corrupt' | 'orphan';
}

export interface NativeBuildBinding {
  schemaVersion: '1.0';
  recordKind: 'build' | 'publication';
  workspaceId: Sha256;
  revisionId: Sha256;
  sourceRootHash: Sha256;
  cacheKey: Sha256;
  dependencyKeys: Sha256[];
  buildId: string;
  recipeChecksum: Sha256;
  manifestChecksum: Sha256;
  packageChecksum: Sha256;
  target: string;
  quality: string;
  technicalEligibility: 'passed' | 'blocked';
  humanApproval: 'pending-human-review' | 'approved' | 'rejected';
  engineAcceptance: 'pending' | 'accepted' | 'rejected';
  projectAcceptance: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
}

export interface NativeTransactionJournal {
  schemaVersion: '1.0';
  transactionId: Sha256;
  operation: 'create' | 'working-copy-save' | 'checkpoint' | 'restore' | 'switch-line' | 'fork' | 'build-record' | 'cache-write' | 'cache-repair';
  phase: 'validated' | 'journal-created' | 'staging' | 'staged' | 'promoting' | 'index-promoted' | 'verified' | 'committed';
  createdAt: string;
  workspaceId: Sha256;
  operations: Array<{
    sequence: number;
    path: string;
    priorSha256: Sha256 | null;
    intendedSha256: Sha256;
    stagedPath: string;
    backupPath: string;
    promoted: boolean;
  }>;
}

export interface PortableWorkspaceManifest {
  schemaVersion: '1.0' | '2.0';
  format: 'asset-forge-portable-workspace';
  workspaceId: Sha256;
  sourceRootHash: Sha256;
  headRevisionId: Sha256;
  createdAt: string;
  entries: Array<{ path: string; sha256: Sha256; byteLength: number }>;
  excludedClasses: Array<'cache' | 'journal' | 'lock' | 'session' | 'recent-paths' | 'credentials' | 'engine-projects' | 'logs' | 'installers' | 'temporary-output'>;
}

export interface CanonicalDocument {
  path: string;
  kind: NativeSourceKind | 'workspace-index' | 'source-inventory' | 'revision-record' | 'revision-refs' | 'build-record' | 'publication-record' | 'cache-entry';
  canonicalJson: string;
  sha256: Sha256;
  byteLength: number;
}

export interface ContractValidationResult {
  accepted: boolean;
  category: 'accepted' | 'schema' | 'path' | 'identity' | 'relationship';
  errors: string[];
}

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: true });
addFormats(ajv);
for (const schema of [
  commonSchemaV2, workspaceIndexSchemaV2, sourceInventorySchemaV2, revisionRecordSchemaV2, portableManifestSchemaV2,
  commonSchema,
  workspaceIndexSchema,
  sourceInventorySchema,
  revisionRecordSchema,
  revisionRefsSchema,
  cacheKeySchema,
  cacheEntrySchema,
  buildBindingSchema,
  transactionJournalSchema,
  portableManifestSchema,
  commandResultSchema
]) ajv.addSchema(schema);

const validators = {
  workspaceIndexV2: ajv.getSchema(workspaceIndexSchemaV2.$id)!,
  workspaceIndex: ajv.getSchema(workspaceIndexSchema.$id)!,
  sourceInventoryV2: ajv.getSchema(sourceInventorySchemaV2.$id)!,
  sourceInventory: ajv.getSchema(sourceInventorySchema.$id)!,
  revisionRecordV2: ajv.getSchema(revisionRecordSchemaV2.$id)!,
  revisionRecord: ajv.getSchema(revisionRecordSchema.$id)!,
  revisionRefs: ajv.getSchema(revisionRefsSchema.$id)!,
  cacheKey: ajv.getSchema(cacheKeySchema.$id)!,
  cacheEntry: ajv.getSchema(cacheEntrySchema.$id)!,
  buildBinding: ajv.getSchema(buildBindingSchema.$id)!,
  transactionJournal: ajv.getSchema(transactionJournalSchema.$id)!,
  portableManifestV2: ajv.getSchema(portableManifestSchemaV2.$id)!,
  portableManifest: ajv.getSchema(portableManifestSchema.$id)!,
  commandResult: ajv.getSchema(commandResultSchema.$id)!
};

function schemaErrors(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`);
}

function validateSchema(validator: ValidateFunction, value: unknown): ContractValidationResult {
  const accepted = validator(value);
  return accepted
    ? { accepted: true, category: 'accepted', errors: [] }
    : { accepted: false, category: 'schema', errors: schemaErrors(validator.errors) };
}

const RESERVED_WINDOWS_STEMS = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`)
]);

export function assertPortableRelativePath(path: string): void {
  if (!path || path.length > 1024) throw new Error('Portable path must contain 1-1024 characters.');
  if (path.includes('\\')) throw new Error(`Portable path uses a backslash: ${path}`);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.includes(':')) throw new Error(`Portable path must be relative and cannot contain an alternate data stream: ${path}`);
  const segments = path.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') throw new Error(`Portable path contains traversal or an empty segment: ${path}`);
    if (segment.endsWith('.') || segment.endsWith(' ')) throw new Error(`Portable path contains a trailing-dot or trailing-space alias: ${path}`);
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) throw new Error(`Portable path contains an unsupported character: ${path}`);
    const stem = segment.split('.')[0]!.toLowerCase();
    if (RESERVED_WINDOWS_STEMS.has(stem)) throw new Error(`Portable path contains a reserved Windows device name: ${path}`);
  }
}

export function assertCaseInsensitiveUniquePaths(paths: readonly string[]): void {
  const observed = new Map<string, string>();
  for (const path of paths) {
    assertPortableRelativePath(path);
    const folded = path.toLocaleLowerCase('en-US');
    const prior = observed.get(folded);
    if (prior !== undefined) throw new Error(`Portable paths collide case-insensitively: ${prior} and ${path}`);
    observed.set(folded, path);
  }
}

function canonicalValue(value: unknown, path: string): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path} contains a non-finite number.`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map((entry, index) => canonicalValue(entry, `${path}[${index}]`));
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error(`${path} is not a plain JSON object.`);
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry === undefined) throw new Error(`${path}.${key} is undefined; canonical JSON cannot silently omit source data.`);
      result[key] = canonicalValue(entry, `${path}.${key}`);
    }
    return result;
  }
  throw new Error(`${path} contains unsupported canonical JSON type ${typeof value}.`);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value, '$'));
}

export function canonicalJsonPretty(value: unknown): string {
  return `${JSON.stringify(canonicalValue(value, '$'), null, 2)}\n`;
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Sha256> {
  if (!globalThis.crypto?.subtle) throw new Error('Cryptographic SHA-256 is unavailable; native workspace identity cannot fall back to a non-cryptographic hash.');
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', owned.buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function canonicalJsonSha256(value: unknown): Promise<Sha256> {
  return sha256Bytes(canonicalJson(value));
}

export async function createCanonicalDocument(path: string, kind: CanonicalDocument['kind'], value: unknown): Promise<CanonicalDocument> {
  assertPortableRelativePath(path);
  const text = canonicalJsonPretty(value);
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > MAX_CANONICAL_DOCUMENT_BYTES) throw new Error(`Canonical document ${path} exceeds ${MAX_CANONICAL_DOCUMENT_BYTES} bytes.`);
  return { path, kind, canonicalJson: text, sha256: await sha256Bytes(text), byteLength };
}

function relationshipFailure(errors: string[]): ContractValidationResult {
  return { accepted: false, category: 'relationship', errors };
}

export function validateNativeWorkspaceIndex(value: unknown): ContractValidationResult {
  return validateSchema((value as { schemaVersion?: string } | null)?.schemaVersion === '2.0' ? validators.workspaceIndexV2 : validators.workspaceIndex, value);
}

export function validateNativeSourceInventory(value: unknown): ContractValidationResult {
  const structural = validateSchema((value as { schemaVersion?: string } | null)?.schemaVersion === '2.0' ? validators.sourceInventoryV2 : validators.sourceInventory, value);
  if (!structural.accepted) return structural;
  const inventory = value as NativeSourceInventory;
  try {
    assertCaseInsensitiveUniquePaths(inventory.entries.map((entry) => entry.sourcePath));
    assertCaseInsensitiveUniquePaths(inventory.entries.map((entry) => entry.objectPath));
  } catch (error) {
    return { accepted: false, category: 'path', errors: [error instanceof Error ? error.message : String(error)] };
  }
  const sorted = [...inventory.entries].sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
  if (canonicalJson(sorted) !== canonicalJson(inventory.entries)) return relationshipFailure(['Source inventory entries must be ordered by sourcePath.']);
  return structural;
}

export function validateNativeRevisionRecord(value: unknown): ContractValidationResult {
  const structural = validateSchema((value as { schemaVersion?: string } | null)?.schemaVersion === '2.0' ? validators.revisionRecordV2 : validators.revisionRecord, value);
  if (!structural.accepted) return structural;
  const revision = value as NativeRevisionRecord;
  const inventory = validateNativeSourceInventory({ schemaVersion: revision.schemaVersion, canonicalization: CANONICAL_JSON_CONTRACT, sourceRootHash: revision.sourceRootHash, entries: revision.contentObjects });
  if (!inventory.accepted) return inventory;
  if (revision.revisionId !== revision.identityCanonicalSha256) return relationshipFailure(['Revision ID must equal the supplied canonical identity SHA-256.']);
  if (revision.parentRevisionIds.includes(revision.revisionId)) return relationshipFailure(['A revision cannot parent itself.']);
  if (revision.authorKind === 'migration' && revision.migration === null) return relationshipFailure(['Migration revisions require migration provenance.']);
  if (revision.authorKind !== 'migration' && revision.migration !== null) return relationshipFailure(['Only migration revisions may contain migration provenance.']);
  if (revision.authorKind === 'restore' && revision.restoredFromRevisionId === null) return relationshipFailure(['Restore revisions require restoredFromRevisionId.']);
  if (revision.authorKind !== 'restore' && revision.restoredFromRevisionId !== null) return relationshipFailure(['Only restore revisions may contain restoredFromRevisionId.']);
  return structural;
}

export function validateNativeRevisionRefs(value: unknown): ContractValidationResult {
  const structural = validateSchema(validators.revisionRefs, value);
  if (!structural.accepted) return structural;
  const refs = value as NativeRevisionRefs;
  const lineNames = refs.lines.map((line) => line.name.toLocaleLowerCase('en-US'));
  if (new Set(lineNames).size !== lineNames.length) return relationshipFailure(['Named revision lines must be unique case-insensitively.']);
  if (!refs.lines.some((line) => line.name === refs.activeLine)) return relationshipFailure(['activeLine must identify an existing named line.']);
  const labels = refs.labels.map((label) => label.label.toLocaleLowerCase('en-US'));
  if (new Set(labels).size !== labels.length) return relationshipFailure(['Revision labels must be unique case-insensitively.']);
  return structural;
}

export function validateNativeCacheKey(value: unknown): ContractValidationResult {
  const structural = validateSchema(validators.cacheKey, value);
  if (!structural.accepted) return structural;
  const key = value as NativeCacheKey;
  const environmentScoped = key.scope === 'visual-evidence' || key.scope === 'package-assembly';
  if (environmentScoped && key.renderEnvironmentFingerprint === null) return relationshipFailure(['Visual-evidence and package-assembly keys require a render-environment fingerprint.']);
  if (!environmentScoped && key.renderEnvironmentFingerprint !== null) return relationshipFailure(['Only visual-evidence and package-assembly keys may bind a render-environment fingerprint.']);
  return structural;
}

export function validateNativeCacheEntry(value: unknown): ContractValidationResult {
  const structural = validateSchema(validators.cacheEntry, value);
  if (!structural.accepted) return structural;
  const entry = value as NativeCacheEntry;
  const key = validateNativeCacheKey(entry.cacheKey);
  if (!key.accepted) return key;
  try { assertCaseInsensitiveUniquePaths(entry.payloads.map((payload) => payload.path)); }
  catch (error) { return { accepted: false, category: 'path', errors: [error instanceof Error ? error.message : String(error)] }; }
  if (entry.artifactKind !== entry.cacheKey.scope || entry.sourceRevisionId !== entry.cacheKey.sourceRevisionId || entry.sourceRootHash !== entry.cacheKey.sourceRootHash) {
    return relationshipFailure(['Cache entry identity must match its embedded key.']);
  }
  if (entry.byteSize !== entry.payloads.reduce((total, payload) => total + payload.byteLength, 0)) return relationshipFailure(['Cache entry byteSize must equal its payload inventory.']);
  return structural;
}

export function validateNativeBuildBinding(value: unknown): ContractValidationResult {
  const structural = validateSchema(validators.buildBinding, value);
  if (!structural.accepted) return structural;
  const binding = value as NativeBuildBinding;
  try {
    assertPortableRelativePath(`${binding.recordKind === 'publication' ? 'builds/publications' : 'builds/records'}/${binding.buildId}.json`);
  } catch (error) {
    return { accepted: false, category: 'path', errors: [error instanceof Error ? error.message : String(error)] };
  }
  const dependencies = [...binding.dependencyKeys].sort();
  if (new Set(binding.dependencyKeys).size !== binding.dependencyKeys.length || canonicalJson(dependencies) !== canonicalJson(binding.dependencyKeys)) {
    return relationshipFailure(['Build dependency keys must be unique and strictly sorted.']);
  }
  return structural;
}
export function validateNativeTransactionJournal(value: unknown): ContractValidationResult { return validateSchema(validators.transactionJournal, value); }

export function validatePortableWorkspaceManifest(value: unknown): ContractValidationResult {
  const structural = validateSchema((value as { schemaVersion?: string } | null)?.schemaVersion === '2.0' ? validators.portableManifestV2 : validators.portableManifest, value);
  if (!structural.accepted) return structural;
  try { assertCaseInsensitiveUniquePaths((value as PortableWorkspaceManifest).entries.map((entry) => entry.path)); }
  catch (error) { return { accepted: false, category: 'path', errors: [error instanceof Error ? error.message : String(error)] }; }
  return structural;
}

export function validateNativeCommandResult(value: unknown): ContractValidationResult { return validateSchema(validators.commandResult, value); }

export async function verifyCacheKeyHash(key: NativeCacheKey, expected: Sha256): Promise<void> {
  const validation = validateNativeCacheKey(key);
  if (!validation.accepted) throw new Error(`Cache key rejected: ${validation.errors.join('; ')}`);
  const actual = await canonicalJsonSha256(key);
  if (actual !== expected) throw new Error(`Cache key checksum mismatch: expected ${expected}, received ${actual}.`);
}

export async function verifyCanonicalDocument(document: CanonicalDocument): Promise<void> {
  assertPortableRelativePath(document.path);
  const parsed = JSON.parse(document.canonicalJson) as unknown;
  if (canonicalJsonPretty(parsed) !== document.canonicalJson) throw new Error(`Document ${document.path} is not canonical ${CANONICAL_JSON_CONTRACT} JSON.`);
  const bytes = new TextEncoder().encode(document.canonicalJson);
  if (bytes.byteLength !== document.byteLength) throw new Error(`Document ${document.path} byte length differs from its inventory.`);
  const checksum = await sha256Bytes(bytes);
  if (checksum !== document.sha256) throw new Error(`Document ${document.path} checksum differs from its inventory.`);
}
