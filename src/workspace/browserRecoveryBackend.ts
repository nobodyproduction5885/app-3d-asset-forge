import type { AppState } from '../types';
import { clearState, loadState, saveState } from '../core/storage';
import { normalizeWorkspace } from '../core/workspace';
import type {
  CacheLookupResult,
  CachePrunePreview,
  CachePruneResult,
  CacheQuarantineResult,
  CacheReadChunkResult,
  CacheRepairResult,
  CacheStats,
  CacheWriteBeginResult,
  PortableExportResult,
  RecentWorkspace,
  WorkspaceBackend,
  WorkspaceMutationResult,
  WorkspaceOpenSnapshot,
  WorkspaceVerificationResult
} from './backend';
import { WorkspaceBackendError } from './backend';

const BROWSER_SESSION = 'browser-recovery-sandbox';

function unavailable(operation: string): never {
  throw new WorkspaceBackendError({
    code: 'NATIVE_WORKSPACE_REQUIRED',
    message: `${operation} requires the Tauri native workspace backend. Browser Recovery / Sandbox does not claim atomic saves, locks, revisions, or native caching.`,
    recoverable: true,
    path: null
  });
}

export class BrowserRecoveryBackend implements WorkspaceBackend {
  readonly kind = 'browser-recovery' as const;

  constructor(private stateFactory: () => AppState) {}

  current(): WorkspaceOpenSnapshot {
    const sourceState = loadState() ?? this.stateFactory();
    return {
      schemaVersion: '1.0', backendKind: 'browser-recovery', sessionId: BROWSER_SESSION,
      workspaceRootDisplay: null, access: 'writer', index: null, indexSha256: null, inventory: null, refs: null,
      documents: [], buildRecords: sourceState.builds, revisions: [], recovery: [], sourceState
    };
  }

  replace(state: AppState): WorkspaceOpenSnapshot {
    const normalized = normalizeWorkspace(state);
    const result = saveState(normalized);
    if (!result.ok) throw new WorkspaceBackendError({ code: 'BROWSER_RECOVERY_SAVE_FAILED', message: result.message, recoverable: true, path: null });
    return { ...this.current(), sourceState: normalized, buildRecords: normalized.builds };
  }

  reset(): WorkspaceOpenSnapshot {
    clearState();
    return this.current();
  }

  async create(): Promise<WorkspaceOpenSnapshot> { return unavailable('Creating a native workspace'); }
  async open(): Promise<WorkspaceOpenSnapshot> { return unavailable('Opening a native workspace'); }
  async read(): Promise<WorkspaceOpenSnapshot> { return this.current(); }
  async saveWorkingCopy(): Promise<WorkspaceMutationResult> { return unavailable('Native working-copy save'); }
  async checkpoint(): Promise<WorkspaceMutationResult> { return unavailable('Revision checkpoint'); }
  async restoreRevision(): Promise<WorkspaceMutationResult> { return unavailable('Revision restore'); }
  async updateRevisionRefs(): Promise<WorkspaceMutationResult> { return unavailable('Revision refs'); }
  async switchRevisionLine(): Promise<WorkspaceMutationResult> { return unavailable('Named-line switching'); }
  async fork(): Promise<WorkspaceOpenSnapshot> { return unavailable('Workspace fork'); }
  async close(): Promise<void> {}
  async verify(): Promise<WorkspaceVerificationResult> { return unavailable('Native workspace verification'); }
  async repair(): Promise<WorkspaceVerificationResult> { return unavailable('Transaction repair'); }
  async cacheLookup(): Promise<CacheLookupResult> { return unavailable('Native cache lookup'); }
  async cacheQuarantine(): Promise<CacheQuarantineResult> { return unavailable('Native cache quarantine'); }
  async cacheWriteBegin(): Promise<CacheWriteBeginResult> { return unavailable('Native cache write'); }
  async cacheWriteChunk(): Promise<void> { unavailable('Native cache write'); }
  async cacheWriteCommit(): Promise<CacheLookupResult> { return unavailable('Native cache write'); }
  async cacheReadChunk(): Promise<CacheReadChunkResult> { return unavailable('Native cache read'); }
  async cacheStats(): Promise<CacheStats> { return unavailable('Native cache statistics'); }
  async cachePrunePreview(): Promise<CachePrunePreview> { return unavailable('Native cache pruning'); }
  async cachePruneApply(): Promise<CachePruneResult> { return unavailable('Native cache pruning'); }
  async cacheVerifyRepair(): Promise<CacheRepairResult> { return unavailable('Native cache repair'); }
  async recordBuild(): Promise<WorkspaceMutationResult> { return unavailable('Native build record'); }
  async exportPortable(): Promise<PortableExportResult> { return unavailable('Portable native workspace export'); }
  async importPortable(): Promise<WorkspaceOpenSnapshot> { return unavailable('Portable native workspace import'); }
  async recentList(): Promise<RecentWorkspace[]> { return []; }
  async recentRemove(): Promise<void> {}
}
