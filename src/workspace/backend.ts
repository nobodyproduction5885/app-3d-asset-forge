import type { AppState, AssetBuildRecord } from '../types';
import type {
  CanonicalDocument,
  NativeBuildBinding,
  NativeCacheEntry,
  NativeCacheKey,
  NativeRevisionRecord,
  NativeRevisionRefs,
  NativeSourceInventory,
  NativeWorkspaceIndex,
  RecoveryClassification,
  Sha256,
  WorkspaceAccess
} from './contracts';

export type WorkspaceLifecycle =
  | 'no-workspace'
  | 'opening'
  | 'migrating'
  | 'ready-clean'
  | 'ready-dirty'
  | 'saving'
  | 'checkpointing'
  | 'external-conflict'
  | 'read-only'
  | 'recovering'
  | 'closing'
  | 'error';

export type SaveReason =
  | 'family-created'
  | 'family-deleted'
  | 'specification-replaced'
  | 'candidate-generation-round'
  | 'candidate-promoted'
  | 'parameter-change'
  | 'project-binding-change'
  | 'catalog-mapping-accepted'
  | 'source-snapshot-imported'
  | 'source-snapshot-reconciled'
  | 'mapping-accepted'
  | 'mapping-rejected'
  | 'mapping-proposal-revised'
  | 'mapping-deferred'
  | 'mapping-superseded'
  | 'mapping-template-selected'
  | 'bulk-review-applied'
  | 'accepted-mapping-materialized'
  | 'feedback-recorded'
  | 'assistance-decision-recorded'
  | 'settings-changed'
  | 'explicit-save'
  | 'explicit-checkpoint'
  | 'pre-build-checkpoint'
  | 'restore'
  | 'fork'
  | 'migration';

export interface WorkspaceFailure {
  code: string;
  message: string;
  recoverable: boolean;
  path: string | null;
}

export class WorkspaceBackendError extends Error {
  constructor(readonly failure: WorkspaceFailure) {
    super(failure.message);
    this.name = 'WorkspaceBackendError';
  }
}

export interface RecoveryRecord {
  transactionId: Sha256;
  operation: string;
  phase: string;
  classification: RecoveryClassification;
  conflictingPaths: string[];
}

export interface WorkspaceOpenSnapshot {
  schemaVersion: '1.0';
  backendKind: 'native' | 'browser-recovery';
  sessionId: string;
  workspaceRootDisplay: string | null;
  access: WorkspaceAccess;
  index: NativeWorkspaceIndex | null;
  indexSha256: Sha256 | null;
  inventory: NativeSourceInventory | null;
  refs: NativeRevisionRefs | null;
  documents: CanonicalDocument[];
  buildRecords: AssetBuildRecord[];
  revisions: NativeRevisionRecord[];
  recovery: RecoveryRecord[];
  sourceState: AppState;
}

export interface NativeWorkspaceCreateRequest {
  rootPath: string;
  indexDocument: CanonicalDocument;
  inventoryDocument: CanonicalDocument;
  sourceDocuments: CanonicalDocument[];
  sourceRootIdentityCanonicalJson: string;
  refsDocument: CanonicalDocument;
  initialRevisionDocument: CanonicalDocument;
  revisionIdentityCanonicalJson: string;
  browserMigrationMarker: { legacySchemaVersion: 1 | 2; legacySourceHash: Sha256; browserRecoveryRetained: true } | null;
}

export interface NativeWorkspaceOpenRequest {
  rootPath: string;
  allowReadOnly: boolean;
}

export interface SaveWorkingCopyRequest {
  sessionId: string;
  expectedIndexSha256: Sha256;
  indexDocument: CanonicalDocument;
  inventoryDocument: CanonicalDocument;
  sourceDocuments: CanonicalDocument[];
  sourceRootIdentityCanonicalJson: string;
  reason: SaveReason;
}

export interface CheckpointRequest extends SaveWorkingCopyRequest {
  revisionDocument: CanonicalDocument;
  revisionIdentityCanonicalJson: string;
  refsDocument: CanonicalDocument;
}

export interface RestoreRevisionRequest {
  sessionId: string;
  sourceRevisionId: Sha256;
  expectedIndexSha256: Sha256;
  indexDocument: CanonicalDocument;
  inventoryDocument: CanonicalDocument;
  sourceDocuments: CanonicalDocument[];
  sourceRootIdentityCanonicalJson: string;
  revisionDocument: CanonicalDocument;
  revisionIdentityCanonicalJson: string;
  refsDocument: CanonicalDocument;
}

export interface UpdateRevisionRefsRequest {
  sessionId: string;
  expectedIndexSha256: Sha256;
  indexDocument: CanonicalDocument;
  refsDocument: CanonicalDocument;
}

export interface SwitchRevisionLineRequest {
  sessionId: string;
  expectedIndexSha256: Sha256;
  indexDocument: CanonicalDocument;
  inventoryDocument: CanonicalDocument;
  sourceDocuments: CanonicalDocument[];
  sourceRootIdentityCanonicalJson: string;
  refsDocument: CanonicalDocument;
}

export interface WorkspaceMutationResult {
  schemaVersion: '1.0';
  status: 'succeeded';
  sessionId: string;
  workspaceId: Sha256;
  indexSha256: Sha256;
  sourceRootHash: Sha256;
  headRevisionId: Sha256 | null;
  writeCount: number;
  writtenPaths: string[];
}

export interface WorkspaceVerificationResult {
  schemaVersion: '1.0';
  status: 'verified' | 'corrupt' | 'recovery-required';
  workspaceId: Sha256;
  verifiedFiles: number;
  verifiedBytes: number;
  reachableRevisionObjects: number;
  unreachableRevisionObjects: string[];
  verifiedBuildRecords: number;
  verifiedPublicationRecords: number;
  errors: WorkspaceFailure[];
  recovery: RecoveryRecord[];
}

export interface CacheLookupRequest {
  sessionId: string;
  key: NativeCacheKey;
  keyHash: Sha256;
}

export interface CacheLookupResult {
  schemaVersion: '1.0';
  disposition: 'cache-miss' | 'verified-cache-hit' | 'stale-cache-entry' | 'corrupt-cache-entry';
  keyHash: Sha256;
  entry: NativeCacheEntry | null;
  payloadHandles: Array<{ path: string; byteLength: number; sha256: Sha256; mediaType: string }>;
  errors: WorkspaceFailure[];
}

export interface CacheQuarantineResult {
  schemaVersion: '1.0';
  keyHash: Sha256;
  quarantinePath: string | null;
  removedFromIndex: boolean;
}

export interface CacheWriteBeginRequest {
  sessionId: string;
  entryDocument: CanonicalDocument;
}

export interface CacheWriteBeginResult {
  transferId: Sha256;
  keyHash: Sha256;
  maxChunkBytes: number;
}

export interface CacheWriteChunkRequest {
  sessionId: string;
  transferId: Sha256;
  payloadPath: string;
  offset: number;
  base64Data: string;
}

export interface CacheWriteCommitRequest {
  sessionId: string;
  transferId: Sha256;
}

export interface CacheReadChunkRequest {
  sessionId: string;
  keyHash: Sha256;
  payloadPath: string;
  offset: number;
  length: number;
}

export interface CacheReadChunkResult {
  offset: number;
  byteLength: number;
  totalByteLength: number;
  base64Data: string;
  eof: boolean;
}

export interface CacheStats {
  schemaVersion: '1.0';
  entryCount: number;
  totalBytes: number;
  bytesByKind: Record<string, number>;
  configuredLimitBytes: number;
  verifiedCount: number;
  staleCount: number;
  corruptCount: number;
  orphanCount: number;
  oldestAccessedAt: string | null;
  newestAccessedAt: string | null;
}

export interface CachePrunePreview {
  schemaVersion: '1.0';
  previewId: Sha256;
  configuredLimitBytes: number;
  currentBytes: number;
  expectedReclaimedBytes: number;
  entries: Array<{ keyHash: Sha256; artifactKind: string; byteSize: number; reason: string; lastAccessedAt: string }>;
}

export interface CachePruneResult {
  schemaVersion: '1.0';
  previewId: Sha256;
  removedKeys: Sha256[];
  expectedReclaimedBytes: number;
  actualReclaimedBytes: number;
  remainingBytes: number;
}

export interface CacheRepairResult {
  schemaVersion: '1.0';
  verified: Sha256[];
  quarantined: Sha256[];
  removedIndexEntries: Sha256[];
  indexedOrphans: Sha256[];
  errors: WorkspaceFailure[];
}

export interface PortableExportResult {
  schemaVersion: '1.0';
  archivePathDisplay: string;
  archiveSha256: Sha256;
  byteLength: number;
  entryCount: number;
}

export interface RecentWorkspace {
  workspaceId: Sha256;
  workspaceName: string;
  pathDisplay: string;
  lastOpenedAt: string;
}

export interface WorkspaceBackend {
  readonly kind: 'native' | 'browser-recovery';
  create(request: NativeWorkspaceCreateRequest): Promise<WorkspaceOpenSnapshot>;
  open(request: NativeWorkspaceOpenRequest): Promise<WorkspaceOpenSnapshot>;
  read(sessionId: string, revisionId?: Sha256): Promise<WorkspaceOpenSnapshot>;
  saveWorkingCopy(request: SaveWorkingCopyRequest): Promise<WorkspaceMutationResult>;
  checkpoint(request: CheckpointRequest): Promise<WorkspaceMutationResult>;
  restoreRevision(request: RestoreRevisionRequest): Promise<WorkspaceMutationResult>;
  updateRevisionRefs(request: UpdateRevisionRefsRequest): Promise<WorkspaceMutationResult>;
  switchRevisionLine(request: SwitchRevisionLineRequest): Promise<WorkspaceMutationResult>;
  fork(sessionId: string, revisionId: Sha256, targetRootPath: string, newWorkspaceId: Sha256): Promise<WorkspaceOpenSnapshot>;
  close(sessionId: string): Promise<void>;
  verify(sessionId: string): Promise<WorkspaceVerificationResult>;
  repair(sessionId: string, transactionId: Sha256, action: 'complete' | 'roll-back'): Promise<WorkspaceVerificationResult>;
  cacheLookup(request: CacheLookupRequest): Promise<CacheLookupResult>;
  cacheQuarantine(sessionId: string, keyHash: Sha256, reason: string): Promise<CacheQuarantineResult>;
  cacheWriteBegin(request: CacheWriteBeginRequest): Promise<CacheWriteBeginResult>;
  cacheWriteChunk(request: CacheWriteChunkRequest): Promise<void>;
  cacheWriteCommit(request: CacheWriteCommitRequest): Promise<CacheLookupResult>;
  cacheReadChunk(request: CacheReadChunkRequest): Promise<CacheReadChunkResult>;
  cacheStats(sessionId: string): Promise<CacheStats>;
  cachePrunePreview(sessionId: string, limitBytes: number): Promise<CachePrunePreview>;
  cachePruneApply(sessionId: string, previewId: Sha256): Promise<CachePruneResult>;
  cacheVerifyRepair(sessionId: string): Promise<CacheRepairResult>;
  recordBuild(sessionId: string, binding: NativeBuildBinding, buildRecordDocument: CanonicalDocument): Promise<WorkspaceMutationResult>;
  exportPortable(sessionId: string, archivePath: string): Promise<PortableExportResult>;
  importPortable(archivePath: string, targetRootPath: string, newWorkspaceId: Sha256): Promise<WorkspaceOpenSnapshot>;
  recentList(): Promise<RecentWorkspace[]>;
  recentRemove(workspaceId: Sha256): Promise<void>;
}
