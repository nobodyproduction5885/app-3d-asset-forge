import type {
  CacheLookupRequest,
  CacheLookupResult,
  CacheQuarantineResult,
  CachePrunePreview,
  CachePruneResult,
  CacheReadChunkRequest,
  CacheReadChunkResult,
  CacheRepairResult,
  CacheStats,
  CacheWriteBeginRequest,
  CacheWriteBeginResult,
  CacheWriteChunkRequest,
  CacheWriteCommitRequest,
  CheckpointRequest,
  NativeWorkspaceCreateRequest,
  NativeWorkspaceOpenRequest,
  PortableExportResult,
  RecentWorkspace,
  RestoreRevisionRequest,
  SaveWorkingCopyRequest,
  UpdateRevisionRefsRequest,
  SwitchRevisionLineRequest,
  WorkspaceBackend,
  WorkspaceMutationResult,
  WorkspaceOpenSnapshot,
  WorkspaceVerificationResult
} from './backend';
import { WorkspaceBackendError, type WorkspaceFailure } from './backend';
import type { NativeBuildBinding, Sha256 } from './contracts';
import { restoreAppStateFromDocuments } from './sourceSnapshot';

type NativeWireSnapshot = Omit<WorkspaceOpenSnapshot, 'sourceState'>;

function hydrateSnapshot(snapshot: NativeWireSnapshot): WorkspaceOpenSnapshot {
  return {
    ...snapshot,
    sourceState: restoreAppStateFromDocuments(snapshot.documents, snapshot.buildRecords, undefined, snapshot.inventory?.schemaVersion)
  };
}

async function nativeSnapshot(command: string, request?: unknown): Promise<WorkspaceOpenSnapshot> {
  return hydrateSnapshot(await nativeInvoke<NativeWireSnapshot>(command, request));
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
let invokeLoader: Promise<Invoke> | undefined;

async function nativeInvoke<T>(command: string, request?: unknown): Promise<T> {
  invokeLoader ??= import('@tauri-apps/api/core').then((module) => module.invoke as Invoke);
  const invoke = await invokeLoader;
  try {
    return await invoke<T>(command, request === undefined ? undefined : { request });
  } catch (error) {
    const candidate = error as Partial<WorkspaceFailure> | string;
    if (typeof candidate === 'object' && candidate && typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      throw new WorkspaceBackendError({
        code: candidate.code,
        message: candidate.message,
        recoverable: candidate.recoverable === true,
        path: typeof candidate.path === 'string' ? candidate.path : null
      });
    }
    throw new WorkspaceBackendError({
      code: 'NATIVE_COMMAND_FAILED',
      message: typeof candidate === 'string' ? candidate : error instanceof Error ? error.message : `Native command ${command} failed.`,
      recoverable: false,
      path: null
    });
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export class NativeWorkspaceBackend implements WorkspaceBackend {
  readonly kind = 'native' as const;

  create(request: NativeWorkspaceCreateRequest): Promise<WorkspaceOpenSnapshot> { return nativeSnapshot('workspace_create', request); }
  open(request: NativeWorkspaceOpenRequest): Promise<WorkspaceOpenSnapshot> { return nativeSnapshot('workspace_open', request); }
  read(sessionId: string, revisionId?: Sha256): Promise<WorkspaceOpenSnapshot> { return nativeSnapshot('workspace_read', { sessionId, revisionId: revisionId ?? null }); }
  saveWorkingCopy(request: SaveWorkingCopyRequest): Promise<WorkspaceMutationResult> { return nativeInvoke('workspace_save_working_copy', request); }
  checkpoint(request: CheckpointRequest): Promise<WorkspaceMutationResult> { return nativeInvoke('workspace_checkpoint', request); }
  restoreRevision(request: RestoreRevisionRequest): Promise<WorkspaceMutationResult> { return nativeInvoke('workspace_restore_revision', request); }
  updateRevisionRefs(request: UpdateRevisionRefsRequest): Promise<WorkspaceMutationResult> { return nativeInvoke('workspace_update_revision_refs', request); }
  switchRevisionLine(request: SwitchRevisionLineRequest): Promise<WorkspaceMutationResult> { return nativeInvoke('workspace_switch_revision_line', request); }
  fork(sessionId: string, revisionId: Sha256, targetRootPath: string, newWorkspaceId: Sha256): Promise<WorkspaceOpenSnapshot> {
    return nativeSnapshot('workspace_fork', { sessionId, revisionId, targetRootPath, newWorkspaceId });
  }
  close(sessionId: string): Promise<void> { return nativeInvoke('workspace_close', { sessionId }); }
  verify(sessionId: string): Promise<WorkspaceVerificationResult> { return nativeInvoke('workspace_verify', { sessionId }); }
  repair(sessionId: string, transactionId: Sha256, action: 'complete' | 'roll-back'): Promise<WorkspaceVerificationResult> {
    return nativeInvoke('workspace_repair', { sessionId, transactionId, action });
  }
  cacheLookup(request: CacheLookupRequest): Promise<CacheLookupResult> { return nativeInvoke('cache_lookup', request); }
  cacheQuarantine(sessionId: string, keyHash: Sha256, reason: string): Promise<CacheQuarantineResult> { return nativeInvoke('cache_quarantine', { sessionId, keyHash, reason }); }
  cacheWriteBegin(request: CacheWriteBeginRequest): Promise<CacheWriteBeginResult> { return nativeInvoke('cache_write_begin', request); }
  cacheWriteChunk(request: CacheWriteChunkRequest): Promise<void> { return nativeInvoke('cache_write_chunk', request); }
  cacheWriteCommit(request: CacheWriteCommitRequest): Promise<CacheLookupResult> { return nativeInvoke('cache_write_commit', request); }
  cacheReadChunk(request: CacheReadChunkRequest): Promise<CacheReadChunkResult> { return nativeInvoke('cache_read_chunk', request); }
  cacheStats(sessionId: string): Promise<CacheStats> { return nativeInvoke('cache_stats', { sessionId }); }
  cachePrunePreview(sessionId: string, limitBytes: number): Promise<CachePrunePreview> { return nativeInvoke('cache_prune_preview', { sessionId, limitBytes }); }
  cachePruneApply(sessionId: string, previewId: Sha256): Promise<CachePruneResult> { return nativeInvoke('cache_prune_apply', { sessionId, previewId }); }
  cacheVerifyRepair(sessionId: string): Promise<CacheRepairResult> { return nativeInvoke('cache_verify_repair', { sessionId }); }
  recordBuild(sessionId: string, binding: NativeBuildBinding, buildRecordDocument: import('./contracts').CanonicalDocument): Promise<WorkspaceMutationResult> {
    return nativeInvoke('workspace_record_build', { sessionId, binding, buildRecordDocument });
  }
  exportPortable(sessionId: string, archivePath: string): Promise<PortableExportResult> { return nativeInvoke('portable_workspace_export', { sessionId, archivePath }); }
  importPortable(archivePath: string, targetRootPath: string, newWorkspaceId: Sha256): Promise<WorkspaceOpenSnapshot> {
    return nativeSnapshot('portable_workspace_import', { archivePath, targetRootPath, newWorkspaceId });
  }
  recentList(): Promise<RecentWorkspace[]> { return nativeInvoke('recent_workspaces_list'); }
  recentRemove(workspaceId: Sha256): Promise<void> { return nativeInvoke('recent_workspace_remove', { workspaceId }); }
}
