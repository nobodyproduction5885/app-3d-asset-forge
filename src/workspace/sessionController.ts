import type { AppState } from '../types';
import { normalizeWorkspace } from '../core/workspace';
import {
  type CacheLookupResult,
  type CachePrunePreview,
  type CachePruneResult,
  type CacheRepairResult,
  type CacheStats,
  type CacheWriteBeginResult,
  type CheckpointRequest,
  type PortableExportResult,
  type RecentWorkspace,
  type SaveReason,
  type WorkspaceBackend,
  type WorkspaceLifecycle,
  type WorkspaceOpenSnapshot,
  WorkspaceBackendError
} from './backend';
import { writeBrowserMigrationMarker } from '../core/storage';
import { BrowserRecoveryBackend } from './browserRecoveryBackend';
import {
  type CanonicalDocument,
  type NativeBuildBinding,
  type NativeCacheKey,
  NATIVE_WORKSPACE_SUFFIX,
  type NativeRevisionRecord,
  type NativeRevisionRefs,
  type NativeWorkspaceIndex,
  type Sha256,
  canonicalJson,
  createCanonicalDocument,
  sha256Bytes,
  validateNativeRevisionRefs
} from './contracts';
import { NativeWorkspaceBackend, isTauriRuntime } from './nativeWorkspaceBackend';
import {
  compareWorkspaceSemantically,
  createNativeSourceSnapshot,
  nativeBuildSourceIdentity,
  createRevisionRecord,
  createRevisionRefs,
  createWorkspaceIdentity,
  createWorkspaceIndex,
  secureWorkspaceNonce,
  type SemanticWorkspaceComparison
} from './sourceSnapshot';

const AUTOSAVE_DEBOUNCE_MS = 650;
const SEMANTIC_CHECKPOINT_DEBOUNCE_MS = 2200;

const SEMANTIC_REASONS = new Set<SaveReason>([
  'family-created',
  'family-deleted',
  'specification-replaced',
  'candidate-generation-round',
  'candidate-promoted',
  'parameter-change',
  'project-binding-change',
  'catalog-mapping-accepted',
  'source-snapshot-imported',
  'source-snapshot-reconciled',
  'mapping-accepted',
  'mapping-rejected',
  'mapping-proposal-revised',
  'mapping-deferred',
  'mapping-superseded',
  'mapping-template-selected',
  'bulk-review-applied',
  'accepted-mapping-materialized',
  'feedback-recorded',
  'assistance-decision-recorded',
  'settings-changed'
]);

export interface WorkspaceSessionStatus {
  lifecycle: WorkspaceLifecycle;
  backendKind: 'native' | 'browser-recovery';
  sessionId: string | null;
  workspaceId: Sha256 | null;
  workspaceName: string;
  workspaceRootDisplay: string | null;
  access: 'writer' | 'read-only';
  activeRevisionId: Sha256 | null;
  activeLine: string;
  sourceRootHash: Sha256 | null;
  indexSha256: Sha256 | null;
  dirty: boolean;
  pendingReason: SaveReason | null;
  lastSavedAt: string | null;
  lastCheckpointAt: string | null;
  recoveryRequired: boolean;
  externalConflict: boolean;
  message: string;
  error: { code: string; message: string } | null;
}

type StatusListener = (status: WorkspaceSessionStatus) => void;

function initialStatus(nativeRuntime: boolean): WorkspaceSessionStatus {
  return {
    lifecycle: nativeRuntime ? 'no-workspace' : 'ready-clean',
    backendKind: nativeRuntime ? 'native' : 'browser-recovery',
    sessionId: nativeRuntime ? null : 'browser-recovery-sandbox',
    workspaceId: null,
    workspaceName: nativeRuntime ? 'No native workspace' : 'Browser Recovery / Sandbox',
    workspaceRootDisplay: null,
    access: 'writer',
    activeRevisionId: null,
    activeLine: 'main',
    sourceRootHash: null,
    indexSha256: null,
    dirty: false,
    pendingReason: null,
    lastSavedAt: null,
    lastCheckpointAt: null,
    recoveryRequired: false,
    externalConflict: false,
    message: nativeRuntime
      ? 'Choose, create, migrate, or import a native .forgeworkspace.'
      : 'Browser Recovery / Sandbox uses the versioned browser source snapshot and does not claim native durability.',
    error: null
  };
}

function assertNativeSnapshot(snapshot: WorkspaceOpenSnapshot): asserts snapshot is WorkspaceOpenSnapshot & {
  index: NativeWorkspaceIndex;
  indexSha256: Sha256;
  inventory: NonNullable<WorkspaceOpenSnapshot['inventory']>;
  refs: NativeRevisionRefs;
} {
  if (snapshot.backendKind !== 'native' || !snapshot.index || !snapshot.indexSha256 || !snapshot.inventory || !snapshot.refs) {
    throw new Error('Native backend returned an incomplete workspace snapshot.');
  }
}

function errorStatus(error: unknown): { code: string; message: string } {
  return error instanceof WorkspaceBackendError
    ? { code: error.failure.code, message: error.failure.message }
    : { code: 'WORKSPACE_OPERATION_FAILED', message: error instanceof Error ? error.message : String(error) };
}

export function hasOnlyCatalogIntakeChanges(left: AppState, right: AppState): boolean {
  return nativeBuildSourceIdentity(left) === nativeBuildSourceIdentity(right);
}

function isTextEditorTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return target.matches('textarea, [contenteditable="true"], [role="textbox"][contenteditable]');
}

export function workspaceShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'target'>):
  'save' | 'checkpoint' | 'open' | null {
  if (!(event.ctrlKey || event.metaKey) || isTextEditorTarget(event.target)) return null;
  const key = event.key.toLowerCase();
  if (key === 's') return event.shiftKey ? 'checkpoint' : 'save';
  if (key === 'o' && !event.shiftKey) return 'open';
  return null;
}

export function abbreviateWorkspacePath(path: string | null): string | null {
  if (!path) return null;
  const normalized = path.replaceAll('\\', '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 3) return normalized;
  return '…/' + segments.slice(-3).join('/');
}

export class WorkspaceSessionController {
  private readonly browserBackend: BrowserRecoveryBackend;
  private nativeBackend: NativeWorkspaceBackend | undefined;
  private backend: WorkspaceBackend;
  private snapshot: WorkspaceOpenSnapshot;
  private statusValue: WorkspaceSessionStatus;
  private listeners = new Set<StatusListener>();
  private autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  private checkpointTimer: ReturnType<typeof setTimeout> | undefined;
  private epoch = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(stateFactory: () => AppState, nativeRuntime = isTauriRuntime()) {
    this.browserBackend = new BrowserRecoveryBackend(stateFactory);
    this.backend = this.browserBackend;
    this.snapshot = this.browserBackend.current();
    this.statusValue = initialStatus(nativeRuntime);
  }

  get status(): WorkspaceSessionStatus { return this.statusValue; }
  get currentSnapshot(): WorkspaceOpenSnapshot { return this.snapshot; }
  get currentState(): AppState { return this.snapshot.sourceState; }
  get isNativeReady(): boolean {
    return this.snapshot.backendKind === 'native'
      && ['ready-clean', 'ready-dirty', 'saving', 'checkpointing', 'read-only'].includes(this.statusValue.lifecycle);
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    listener(this.statusValue);
    return () => this.listeners.delete(listener);
  }

  private publish(patch: Partial<WorkspaceSessionStatus>): void {
    this.statusValue = { ...this.statusValue, ...patch };
    for (const listener of this.listeners) listener(this.statusValue);
  }

  private native(): NativeWorkspaceBackend {
    this.nativeBackend ??= new NativeWorkspaceBackend();
    return this.nativeBackend;
  }

  private clearTimers(): void {
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    if (this.checkpointTimer) clearTimeout(this.checkpointTimer);
    this.autosaveTimer = undefined;
    this.checkpointTimer = undefined;
  }

  private activate(snapshot: WorkspaceOpenSnapshot, epoch: number): AppState {
    if (epoch !== this.epoch) throw new Error('STALE_WORKSPACE_COMPLETION');
    assertNativeSnapshot(snapshot);
    this.backend = this.native();
    this.snapshot = snapshot;
    const recoveryRequired = snapshot.recovery.length > 0;
    this.publish({
      lifecycle: recoveryRequired ? 'recovering' : snapshot.access === 'read-only' ? 'read-only' : 'ready-clean',
      backendKind: 'native',
      sessionId: snapshot.sessionId,
      workspaceId: snapshot.index.workspaceId,
      workspaceName: snapshot.index.workspaceName,
      workspaceRootDisplay: abbreviateWorkspacePath(snapshot.workspaceRootDisplay),
      access: snapshot.access,
      activeRevisionId: snapshot.index.headRevisionId,
      activeLine: snapshot.index.activeLine,
      sourceRootHash: snapshot.index.sourceRootHash,
      indexSha256: snapshot.indexSha256,
      dirty: false,
      pendingReason: null,
      lastSavedAt: snapshot.index.updatedAt,
      lastCheckpointAt: snapshot.revisions.find((revision) => revision.revisionId === snapshot.index.headRevisionId)?.createdAt ?? null,
      recoveryRequired,
      externalConflict: false,
      message: recoveryRequired
        ? String(snapshot.recovery.length) + ' interrupted transaction(s) require recovery review.'
        : snapshot.access === 'read-only'
          ? 'Workspace opened read-only because another process holds the writer lock.'
          : 'Native workspace opened and verified.',
      error: null
    });
    return snapshot.sourceState;
  }

  async createNative(rootPath: string, state: AppState): Promise<AppState> {
    return this.createOrMigrate(rootPath, state, null);
  }

  async migrateBrowserWorkspace(rootPath: string, rawLegacyJson: string): Promise<AppState> {
    const parsed = JSON.parse(rawLegacyJson) as unknown;
    const legacy = normalizeWorkspace(parsed);
    const legacySourceHash = await sha256Bytes(rawLegacyJson);
    const state = await this.createOrMigrate(rootPath, legacy, {
      legacySchemaVersion: legacy.schemaVersion,
      legacySourceHash,
      browserRecoveryRetained: true
    });
    if (this.statusValue.workspaceId) writeBrowserMigrationMarker(this.statusValue.workspaceId, legacySourceHash);
    return state;
  }

  private async createOrMigrate(
    rootPath: string,
    state: AppState,
    migration: NativeRevisionRecord['migration']
  ): Promise<AppState> {
    if (!rootPath.toLocaleLowerCase('en-US').endsWith(NATIVE_WORKSPACE_SUFFIX)) {
      throw new Error('Native workspace directory must end with ' + NATIVE_WORKSPACE_SUFFIX + '.');
    }
    const epoch = ++this.epoch;
    this.clearTimers();
    this.publish({ lifecycle: migration ? 'migrating' : 'opening', error: null, message: migration ? 'Validating browser recovery data for migration…' : 'Creating native workspace…' });
    try {
      const timestamp = new Date().toISOString();
      const source = await createNativeSourceSnapshot(state);
      const workspaceId = await createWorkspaceIdentity(source.sourceRootHash, secureWorkspaceNonce());
      const revision = await createRevisionRecord(source, {
        parentRevisionIds: [],
        activeLine: 'main',
        createdAt: timestamp,
        authorKind: migration ? 'migration' : 'user',
        reason: migration ? 'Migrate validated browser workspace schema v' + migration.legacySchemaVersion : 'Create native workspace',
        migration
      });
      const refs = await createRevisionRefs('main', revision.record.revisionId);
      const index = await createWorkspaceIndex(workspaceId, state.settings.workspaceName, source, timestamp, 'main', revision.record.revisionId);
      const opened = await this.native().create({
        rootPath,
        indexDocument: index.document,
        inventoryDocument: source.inventoryDocument,
        sourceDocuments: source.documents,
        sourceRootIdentityCanonicalJson: source.sourceRootIdentityCanonicalJson,
        refsDocument: refs.document,
        initialRevisionDocument: revision.document,
        revisionIdentityCanonicalJson: revision.identityCanonicalJson,
        browserMigrationMarker: migration
      });
      return this.activate(opened, epoch);
    } catch (error) {
      if (epoch === this.epoch) {
        const failure = errorStatus(error);
        this.publish({ lifecycle: 'error', error: failure, message: failure.message });
      }
      throw error;
    }
  }

  async openNative(rootPath: string, allowReadOnly = true): Promise<AppState> {
    const epoch = ++this.epoch;
    this.clearTimers();
    this.publish({ lifecycle: 'opening', error: null, message: 'Opening and verifying native workspace…' });
    try {
      const opened = await this.native().open({ rootPath, allowReadOnly });
      return this.activate(opened, epoch);
    } catch (error) {
      if (epoch === this.epoch) {
        const failure = errorStatus(error);
        this.publish({ lifecycle: 'error', error: failure, message: failure.message });
      }
      throw error;
    }
  }

  async importPortable(archivePath: string, targetRootPath: string): Promise<AppState> {
    const epoch = ++this.epoch;
    this.clearTimers();
    this.publish({ lifecycle: 'opening', error: null, message: 'Inspecting portable archive before creating a new native workspace…' });
    try {
      const newWorkspaceId = await sha256Bytes(secureWorkspaceNonce());
      const opened = await this.native().importPortable(archivePath, targetRootPath, newWorkspaceId);
      return this.activate(opened, epoch);
    } catch (error) {
      if (epoch === this.epoch) {
        const failure = errorStatus(error);
        this.publish({ lifecycle: 'error', error: failure, message: failure.message });
      }
      throw error;
    }
  }

  async recentWorkspaces(): Promise<RecentWorkspace[]> { return this.native().recentList(); }
  async removeRecent(workspaceId: Sha256): Promise<void> { await this.native().recentRemove(workspaceId); }

  async verifyWorkspace() {
    if (this.snapshot.backendKind !== 'native') throw new Error('Workspace verification requires native mode.');
    return this.backend.verify(this.snapshot.sessionId);
  }

  async repairTransaction(transactionId: Sha256, action: 'complete' | 'roll-back') {
    if (this.snapshot.backendKind !== 'native') throw new Error('Transaction recovery requires native mode.');
    const result = await this.backend.repair(this.snapshot.sessionId, transactionId, action);
    const refreshed = await this.backend.read(this.snapshot.sessionId);
    this.activate(refreshed, this.epoch);
    this.publish({ recoveryRequired: result.recovery.length > 0, lifecycle: result.recovery.length > 0 ? 'recovering' : 'ready-clean', message: result.recovery.length > 0 ? 'Recovery work remains.' : 'Interrupted transaction recovered and workspace verified.' });
    return result;
  }

  async exportPortable(archivePath: string): Promise<PortableExportResult> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Portable native export requires a native workspace.');
    await this.saveNow(this.snapshot.sourceState, 'explicit-save');
    return this.backend.exportPortable(this.snapshot.sessionId, archivePath);
  }

  async cacheStats(): Promise<CacheStats> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Cache statistics require a native workspace.');
    return this.backend.cacheStats(this.snapshot.sessionId);
  }

  async cachePrunePreview(limitBytes: number): Promise<CachePrunePreview> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Cache pruning requires a native workspace.');
    return this.backend.cachePrunePreview(this.snapshot.sessionId, limitBytes);
  }

  async cachePruneApply(previewId: Sha256): Promise<CachePruneResult> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Cache pruning requires a native workspace.');
    return this.backend.cachePruneApply(this.snapshot.sessionId, previewId);
  }

  async cacheVerifyRepair(): Promise<CacheRepairResult> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Cache repair requires a native workspace.');
    return this.backend.cacheVerifyRepair(this.snapshot.sessionId);
  }

  async lookupCache(key: NativeCacheKey, keyHash: Sha256): Promise<CacheLookupResult> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Content-addressed cache lookup requires a native workspace.');
    return this.backend.cacheLookup({ sessionId: this.snapshot.sessionId, key, keyHash });
  }

  async quarantineCache(keyHash: Sha256, reason: string): Promise<void> {
    if (this.snapshot.backendKind !== 'native' || this.snapshot.access !== 'writer') throw new Error('Cache quarantine requires a native writer workspace.');
    await this.backend.cacheQuarantine(this.snapshot.sessionId, keyHash, reason);
  }

  async beginCacheWrite(entryDocument: CanonicalDocument): Promise<CacheWriteBeginResult> {
    if (this.snapshot.backendKind !== 'native' || this.snapshot.access !== 'writer') throw new Error('Cache writes require a native writer workspace.');
    return this.backend.cacheWriteBegin({ sessionId: this.snapshot.sessionId, entryDocument });
  }

  async writeCacheChunk(transferId: Sha256, payloadPath: string, offset: number, base64Data: string): Promise<void> {
    if (this.snapshot.backendKind !== 'native' || this.snapshot.access !== 'writer') throw new Error('Cache writes require a native writer workspace.');
    await this.backend.cacheWriteChunk({ sessionId: this.snapshot.sessionId, transferId, payloadPath, offset, base64Data });
  }

  async commitCacheWrite(transferId: Sha256): Promise<CacheLookupResult> {
    if (this.snapshot.backendKind !== 'native' || this.snapshot.access !== 'writer') throw new Error('Cache writes require a native writer workspace.');
    return this.backend.cacheWriteCommit({ sessionId: this.snapshot.sessionId, transferId });
  }

  async readCacheChunk(keyHash: Sha256, payloadPath: string, offset: number, length: number) {
    if (this.snapshot.backendKind !== 'native') throw new Error('Cache reads require a native workspace.');
    return this.backend.cacheReadChunk({ sessionId: this.snapshot.sessionId, keyHash, payloadPath, offset, length });
  }

  async recordBuild(binding: NativeBuildBinding, buildRecordDocument: CanonicalDocument): Promise<void> {
    if (this.snapshot.backendKind !== 'native' || this.snapshot.access !== 'writer') throw new Error('Immutable build records require a native writer workspace.');
    const epoch = this.epoch;
    await this.backend.recordBuild(this.snapshot.sessionId, binding, buildRecordDocument);
    if (epoch !== this.epoch) throw new Error('STALE_WORKSPACE_COMPLETION');
    const buildRecord = JSON.parse(buildRecordDocument.canonicalJson).buildRecord;
    const buildRecords = [buildRecord, ...this.snapshot.buildRecords.filter((record) => record.id !== binding.buildId)];
    this.snapshot = { ...this.snapshot, buildRecords, sourceState: { ...this.snapshot.sourceState, builds: buildRecords } };
  }

  scheduleWorkingCopy(state: AppState, reason: SaveReason): void {
    if (this.snapshot.backendKind !== 'native' || this.statusValue.access !== 'writer' || this.statusValue.recoveryRequired) return;
    this.publish({ lifecycle: 'ready-dirty', dirty: true, pendingReason: reason, message: 'Working copy changed: ' + reason.replaceAll('-', ' ') + '.' });
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => void this.saveNow(state, reason), AUTOSAVE_DEBOUNCE_MS);
    if (SEMANTIC_REASONS.has(reason)) {
      if (this.checkpointTimer) clearTimeout(this.checkpointTimer);
      this.checkpointTimer = setTimeout(() => void this.checkpointNow(state, reason), SEMANTIC_CHECKPOINT_DEBOUNCE_MS);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const guarded = async () => {
      try {
        return await operation();
      } catch (error) {
        const failure = errorStatus(error);
        if (failure.message !== 'STALE_WORKSPACE_COMPLETION') {
          const conflict = failure.code === 'EXTERNAL_WORKSPACE_CONFLICT' || failure.code === 'EXTERNAL_FILE_CONFLICT';
          this.publish({
            lifecycle: conflict ? 'external-conflict' : 'error',
            externalConflict: conflict,
            error: failure,
            message: failure.message
          });
        }
        throw error;
      }
    };
    const next = this.queue.then(guarded, guarded);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async saveNow(state: AppState, reason: SaveReason = 'explicit-save'): Promise<Sha256 | null> {
    return this.enqueue(async () => {
      if (this.snapshot.backendKind !== 'native') {
        this.browserBackend.replace(state);
        this.publish({ lifecycle: 'ready-clean', dirty: false, pendingReason: null, lastSavedAt: new Date().toISOString(), message: 'Browser recovery snapshot saved.' });
        return null;
      }
      assertNativeSnapshot(this.snapshot);
      if (this.snapshot.access !== 'writer') throw new Error('Read-only workspaces cannot be saved.');
      const epoch = this.epoch;
      const source = await createNativeSourceSnapshot(state);
      if (source.sourceRootHash === this.snapshot.index.sourceRootHash) {
        this.publish({ lifecycle: 'ready-clean', dirty: false, pendingReason: null, message: 'Working copy already matches native storage.' });
        return source.sourceRootHash;
      }
      this.publish({ lifecycle: 'saving', message: 'Transactionally saving native working copy…', error: null });
      const timestamp = new Date().toISOString();
      const nextIndex: NativeWorkspaceIndex = {
        ...this.snapshot.index,
        schemaVersion: source.inventory.schemaVersion === '2.0' ? '2.0' : this.snapshot.index.schemaVersion,
        workspaceName: state.settings.workspaceName,
        updatedAt: timestamp,
        sourceRootHash: source.sourceRootHash
      };
      const indexDocument = await createCanonicalDocument('workspace.forgeworkspace.json', 'workspace-index', nextIndex);
      const result = await this.backend.saveWorkingCopy({
        sessionId: this.snapshot.sessionId,
        expectedIndexSha256: this.snapshot.indexSha256,
        indexDocument,
        inventoryDocument: source.inventoryDocument,
        sourceDocuments: source.documents,
        sourceRootIdentityCanonicalJson: source.sourceRootIdentityCanonicalJson,
        reason
      });
      if (epoch !== this.epoch) throw new Error('STALE_WORKSPACE_COMPLETION');
      this.snapshot = { ...this.snapshot, sourceState: state, documents: source.documents, inventory: source.inventory, index: nextIndex, indexSha256: result.indexSha256 };
      this.publish({
        lifecycle: 'ready-clean', dirty: false, pendingReason: null,
        sourceRootHash: source.sourceRootHash, indexSha256: result.indexSha256,
        lastSavedAt: timestamp, message: 'Saved ' + String(result.writeCount) + ' native document(s) atomically.'
      });
      return source.sourceRootHash;
    });
  }

  async checkpointNow(
    state: AppState,
    reason: SaveReason = 'explicit-checkpoint',
    options: Partial<Pick<NativeRevisionRecord, 'authorKind' | 'restoredFromRevisionId' | 'forkedFrom' | 'migration'>> = {}
  ): Promise<Sha256 | null> {
    return this.enqueue(async () => {
      if (this.snapshot.backendKind !== 'native') throw new Error('Revision checkpoints require a native workspace.');
      assertNativeSnapshot(this.snapshot);
      if (this.snapshot.access !== 'writer') throw new Error('Read-only workspaces cannot create revisions.');
      const epoch = this.epoch;
      this.publish({ lifecycle: 'checkpointing', message: 'Creating immutable revision checkpoint…', error: null });
      const timestamp = new Date().toISOString();
      const source = await createNativeSourceSnapshot(state);
      const authorKind = options.authorKind ?? (reason === 'pre-build-checkpoint' ? 'system-pre-build' : 'user');
      const revision = await createRevisionRecord(source, {
        parentRevisionIds: this.snapshot.index.headRevisionId ? [this.snapshot.index.headRevisionId] : [],
        activeLine: this.snapshot.index.activeLine,
        createdAt: timestamp,
        authorKind,
        reason: reason.replaceAll('-', ' '),
        restoredFromRevisionId: options.restoredFromRevisionId ?? null,
        forkedFrom: options.forkedFrom ?? null,
        migration: options.migration ?? null
      });
      const refs = advanceRefs(this.snapshot.refs, this.snapshot.index.activeLine, revision.record.revisionId);
      const refsDocument = await createCanonicalDocument('revisions/refs.json', 'revision-refs', refs);
      const nextIndex: NativeWorkspaceIndex = {
        ...this.snapshot.index,
        schemaVersion: source.inventory.schemaVersion === '2.0' ? '2.0' : this.snapshot.index.schemaVersion,
        workspaceName: state.settings.workspaceName,
        updatedAt: timestamp,
        headRevisionId: revision.record.revisionId,
        sourceRootHash: source.sourceRootHash
      };
      const indexDocument = await createCanonicalDocument('workspace.forgeworkspace.json', 'workspace-index', nextIndex);
      const request: CheckpointRequest = {
        sessionId: this.snapshot.sessionId,
        expectedIndexSha256: this.snapshot.indexSha256,
        indexDocument,
        inventoryDocument: source.inventoryDocument,
        sourceDocuments: source.documents,
        sourceRootIdentityCanonicalJson: source.sourceRootIdentityCanonicalJson,
        reason,
        revisionDocument: revision.document,
        revisionIdentityCanonicalJson: revision.identityCanonicalJson,
        refsDocument
      };
      const result = await this.backend.checkpoint(request);
      if (epoch !== this.epoch) throw new Error('STALE_WORKSPACE_COMPLETION');
      this.snapshot = {
        ...this.snapshot,
        sourceState: state,
        documents: source.documents,
        inventory: source.inventory,
        index: nextIndex,
        indexSha256: result.indexSha256,
        refs,
        revisions: [revision.record, ...this.snapshot.revisions.filter((entry) => entry.revisionId !== revision.record.revisionId)]
      };
      this.publish({
        lifecycle: 'ready-clean', dirty: false, pendingReason: null,
        activeRevisionId: revision.record.revisionId, sourceRootHash: source.sourceRootHash,
        indexSha256: result.indexSha256, lastSavedAt: timestamp, lastCheckpointAt: timestamp,
        message: 'Checkpoint ' + revision.record.revisionId.slice(0, 12) + ' created on ' + revision.record.activeLine + '.'
      });
      return revision.record.revisionId;
    });
  }

  async ensureBuildRevision(state: AppState): Promise<{ revisionId: Sha256; sourceRootHash: Sha256 }> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Source-revision-bound native caching requires a native workspace.');
    assertNativeSnapshot(this.snapshot);
    const source = await createNativeSourceSnapshot(state);
    const headRevisionId = this.snapshot.index.headRevisionId;
    const head = this.snapshot.revisions.find((revision) => revision.revisionId === headRevisionId);
    if (head) {
      let cursor: NativeRevisionRecord | undefined = head;
      let reusable: NativeRevisionRecord | undefined;
      while (cursor) {
        const checkpoint = await this.backend.read(this.snapshot.sessionId, cursor.revisionId);
        if (!hasOnlyCatalogIntakeChanges(checkpoint.sourceState, state)) break;
        reusable = cursor;
        if (cursor.parentRevisionIds.length !== 1) break;
        cursor = this.snapshot.revisions.find((revision) => revision.revisionId === cursor!.parentRevisionIds[0]);
      }
      if (reusable) return { revisionId: reusable.revisionId, sourceRootHash: reusable.sourceRootHash };
    }
    const revisionId = await this.checkpointNow(state, 'pre-build-checkpoint');
    if (!revisionId) throw new Error('Pre-build checkpoint did not produce a revision.');
    return { revisionId, sourceRootHash: source.sourceRootHash };
  }

  /** Reuse only a verified immutable revision containing the byte-identical family source.
   * Collection layout, other families and catalog edits do not invalidate that family's cache. */
  async ensureCollectionMemberRevision(state: AppState, familyId: string): Promise<{ revisionId: Sha256; sourceRootHash: Sha256 }> {
    assertNativeSnapshot(this.snapshot);
    const source = await createNativeSourceSnapshot(state);
    const document = source.documents.find((entry) => entry.kind === 'family' && entry.path === `source/families/${familyId}.forgeasset.json`);
    if (!document) throw new Error('Collection family source is unavailable.');
    const headId = this.snapshot.index.headRevisionId;
    let cursor = this.snapshot.revisions.find((entry) => entry.revisionId === headId);
    let reusable: NativeRevisionRecord | undefined;
    while (cursor) {
      if (!cursor.contentObjects.some((entry) => entry.sourcePath === document.path && entry.sha256 === document.sha256 && entry.kind === 'family')) break;
      reusable = cursor;
      if (cursor.parentRevisionIds.length !== 1) break;
      const parentId = cursor.parentRevisionIds[0];
      cursor = this.snapshot.revisions.find((entry) => entry.revisionId === parentId);
    }
    if (!reusable) throw new Error('Collection must checkpoint its exact family sources before cache resolution.');
    const verified = await this.backend.read(this.snapshot.sessionId, reusable.revisionId);
    if (!verified.documents.some((entry) => entry.path === document.path && entry.sha256 === document.sha256)) throw new Error('Historical family source failed verification.');
    return { revisionId: reusable.revisionId, sourceRootHash: reusable.sourceRootHash };
  }

  async compareRevisions(fromRevisionId: Sha256, toRevisionId: Sha256): Promise<SemanticWorkspaceComparison> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Revision comparison requires a native workspace.');
    const [from, to] = await Promise.all([
      this.backend.read(this.snapshot.sessionId, fromRevisionId),
      this.backend.read(this.snapshot.sessionId, toRevisionId)
    ]);
    return compareWorkspaceSemantically(
      from.sourceState,
      to.sourceState,
      from.index?.sourceRootHash ?? fromRevisionId,
      to.index?.sourceRootHash ?? toRevisionId
    );
  }

  async restoreAsNewRevision(revisionId: Sha256): Promise<AppState> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Revision restore requires a native workspace.');
    const historical = await this.backend.read(this.snapshot.sessionId, revisionId);
    const state = historical.sourceState;
    await this.checkpointNow(state, 'restore', { authorKind: 'restore', restoredFromRevisionId: revisionId });
    return state;
  }

  async createNamedLineFromRevision(name: string, revisionId: Sha256): Promise<AppState> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error('Named revision line is not portable.');
    if (this.snapshot.backendKind !== 'native') throw new Error('Named revision lines require a native workspace.');
    assertNativeSnapshot(this.snapshot);
    if (this.snapshot.refs.lines.some((line) => line.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US'))) {
      throw new Error('Named line ' + name + ' already exists.');
    }
    const historical = await this.backend.read(this.snapshot.sessionId, revisionId);
    const state = historical.sourceState;
    const originalLine = this.snapshot.index.activeLine;
    const nextRefs: NativeRevisionRefs = {
      ...this.snapshot.refs,
      activeLine: name,
      lines: [...this.snapshot.refs.lines, { name, headRevisionId: revisionId }].sort((left, right) => left.name.localeCompare(right.name))
    };
    const nextIndex = { ...this.snapshot.index, activeLine: name, headRevisionId: revisionId };
    await this.updateRefs(nextIndex, nextRefs);
    try {
      await this.checkpointNow(state, 'fork', {
        authorKind: 'fork',
        forkedFrom: { workspaceId: this.snapshot.index.workspaceId, revisionId }
      });
      return state;
    } catch (error) {
      const rollbackRefs = {
        ...this.snapshot.refs,
        activeLine: originalLine,
        lines: this.snapshot.refs.lines.filter((line) => line.name !== name)
      };
      const rollbackIndex = { ...this.snapshot.index, activeLine: originalLine };
      await this.updateRefs(rollbackIndex, rollbackRefs);
      throw error;
    }
  }

  async switchNamedLine(name: string): Promise<AppState> {
    return this.enqueue(async () => {
      if (this.snapshot.backendKind !== 'native') throw new Error('Named revision lines require a native workspace.');
      assertNativeSnapshot(this.snapshot);
      if (this.snapshot.access !== 'writer') throw new Error('Read-only workspaces cannot switch named lines.');
      const line = this.snapshot.refs.lines.find((entry) => entry.name === name);
      if (!line?.headRevisionId) throw new Error('Named line does not identify an immutable revision.');
      if (name === this.snapshot.index.activeLine && line.headRevisionId === this.snapshot.index.headRevisionId) return this.snapshot.sourceState;
      const historical = await this.backend.read(this.snapshot.sessionId, line.headRevisionId);
      const source = await createNativeSourceSnapshot(historical.sourceState);
      if (source.sourceRootHash !== historical.inventory?.sourceRootHash) throw new Error('Named-line source failed immutable revision verification.');
      const timestamp = new Date().toISOString();
      const refs: NativeRevisionRefs = { ...this.snapshot.refs, activeLine: name };
      const nextIndex: NativeWorkspaceIndex = {
        ...this.snapshot.index,
        activeLine: name,
        headRevisionId: line.headRevisionId,
        sourceRootHash: source.sourceRootHash,
        updatedAt: timestamp
      };
      const [indexDocument, refsDocument] = await Promise.all([
        createCanonicalDocument('workspace.forgeworkspace.json', 'workspace-index', nextIndex),
        createCanonicalDocument('revisions/refs.json', 'revision-refs', refs)
      ]);
      const result = await this.backend.switchRevisionLine({
        sessionId: this.snapshot.sessionId,
        expectedIndexSha256: this.snapshot.indexSha256,
        indexDocument,
        inventoryDocument: source.inventoryDocument,
        sourceDocuments: source.documents,
        sourceRootIdentityCanonicalJson: source.sourceRootIdentityCanonicalJson,
        refsDocument
      });
      this.snapshot = {
        ...this.snapshot,
        sourceState: historical.sourceState,
        documents: source.documents,
        inventory: source.inventory,
        index: nextIndex,
        indexSha256: result.indexSha256,
        refs,
        buildRecords: historical.buildRecords
      };
      this.publish({
        lifecycle: 'ready-clean', activeLine: name, activeRevisionId: line.headRevisionId,
        sourceRootHash: source.sourceRootHash, indexSha256: result.indexSha256,
        dirty: false, pendingReason: null, lastSavedAt: timestamp,
        message: `Switched to named line ${name} without rewriting immutable history.`
      });
      return historical.sourceState;
    });
  }

  async labelRevision(label: string, revisionId: Sha256): Promise<void> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Revision labels require a native workspace.');
    assertNativeSnapshot(this.snapshot);
    const filtered = this.snapshot.refs.labels.filter((entry) => entry.label.toLocaleLowerCase('en-US') !== label.toLocaleLowerCase('en-US'));
    const refs = { ...this.snapshot.refs, labels: [...filtered, { label, revisionId }].sort((left, right) => left.label.localeCompare(right.label)) };
    await this.updateRefs(this.snapshot.index, refs);
  }

  private async updateRefs(index: NativeWorkspaceIndex, refs: NativeRevisionRefs): Promise<void> {
    assertNativeSnapshot(this.snapshot);
    const validation = validateNativeRevisionRefs(refs);
    if (!validation.accepted) throw new Error('Revision refs rejected: ' + validation.errors.join('; '));
    const timestamp = new Date().toISOString();
    const nextIndex = { ...index, updatedAt: timestamp };
    const [indexDocument, refsDocument] = await Promise.all([
      createCanonicalDocument('workspace.forgeworkspace.json', 'workspace-index', nextIndex),
      createCanonicalDocument('revisions/refs.json', 'revision-refs', refs)
    ]);
    const result = await this.backend.updateRevisionRefs({
      sessionId: this.snapshot.sessionId,
      expectedIndexSha256: this.snapshot.indexSha256,
      indexDocument,
      refsDocument
    });
    this.snapshot = { ...this.snapshot, index: nextIndex, indexSha256: result.indexSha256, refs };
    this.publish({ activeLine: nextIndex.activeLine, activeRevisionId: nextIndex.headRevisionId, indexSha256: result.indexSha256, lastSavedAt: timestamp });
  }

  async forkWorkspace(revisionId: Sha256, targetRootPath: string): Promise<AppState> {
    if (this.snapshot.backendKind !== 'native') throw new Error('Workspace fork requires a native workspace.');
    assertNativeSnapshot(this.snapshot);
    const sourceRevision = this.snapshot.revisions.find((revision) => revision.revisionId === revisionId);
    if (!sourceRevision) throw new Error('Fork source revision does not exist.');
    const sourceWorkspaceId = this.snapshot.index.workspaceId;
    const sourceSessionId = this.snapshot.sessionId;
    const newWorkspaceId = await createWorkspaceIdentity(sourceRevision.sourceRootHash, secureWorkspaceNonce());
    const epoch = ++this.epoch;
    this.clearTimers();
    this.publish({ lifecycle: 'opening', message: 'Forking immutable revision into a new workspace…' });
    const opened = await this.backend.fork(this.snapshot.sessionId, revisionId, targetRootPath, newWorkspaceId);
    await this.backend.close(sourceSessionId);
    const state = this.activate(opened, epoch);
    await this.checkpointNow(state, 'fork', {
      authorKind: 'fork',
      forkedFrom: { workspaceId: sourceWorkspaceId, revisionId }
    });
    return state;
  }

  async close(): Promise<void> {
    const snapshot = this.snapshot;
    ++this.epoch;
    this.clearTimers();
    this.publish({ lifecycle: 'closing', message: 'Closing workspace and releasing writer lock…' });
    if (snapshot.backendKind === 'native') await this.backend.close(snapshot.sessionId);
    this.backend = this.browserBackend;
    this.snapshot = this.browserBackend.current();
    this.statusValue = initialStatus(isTauriRuntime());
    for (const listener of this.listeners) listener(this.statusValue);
  }

  dispose(): void {
    this.clearTimers();
    this.listeners.clear();
  }
}

function advanceRefs(refs: NativeRevisionRefs, activeLine: string, headRevisionId: Sha256): NativeRevisionRefs {
  const lines = refs.lines.map((line) => line.name === activeLine ? { ...line, headRevisionId } : line);
  if (!lines.some((line) => line.name === activeLine)) lines.push({ name: activeLine, headRevisionId });
  return { ...refs, activeLine, lines: lines.sort((left, right) => left.name.localeCompare(right.name)) };
}

export async function sourceStateFingerprint(state: AppState): Promise<Sha256> {
  const source = await createNativeSourceSnapshot(state);
  return source.sourceRootHash;
}

export function browserWorkspaceHash(raw: string): Promise<Sha256> {
  JSON.parse(raw);
  return sha256Bytes(raw);
}

export function stableLifecycleIdentity(status: WorkspaceSessionStatus): string {
  return canonicalJson({
    backendKind: status.backendKind,
    sessionId: status.sessionId,
    workspaceId: status.workspaceId,
    activeRevisionId: status.activeRevisionId,
    activeLine: status.activeLine,
    sourceRootHash: status.sourceRootHash,
    lifecycle: status.lifecycle,
    access: status.access
  });
}
