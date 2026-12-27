import type { AppState } from '../types';
import { normalizeWorkspace } from './workspace';

export const BROWSER_WORKSPACE_STORAGE_KEY = 'app-3d-asset-forge:workspace:v1';
export const BROWSER_MIGRATION_MARKER_KEY = 'app-3d-asset-forge:native-migration:v1';
let recoveryFailure: string | null = null;
export function browserRecoveryFailure(): string | null { return recoveryFailure; }
export type BrowserSaveResult =
  | { ok: true; byteLength: number; retainedPrevious: false }
  | { ok: false; code: 'quota-exceeded' | 'storage-unavailable' | 'serialization-failed' | 'recovery-required'; message: string; retainedPrevious: boolean };

export function loadState(): AppState | undefined {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(BROWSER_WORKSPACE_STORAGE_KEY);
    if (!raw) return undefined;
    return normalizeWorkspace(JSON.parse(raw));
  } catch (error) {
    recoveryFailure = 'Existing recovery data could not be loaded: ' + (error instanceof Error ? error.message : String(error));
    if (raw) {
      try {
        const source = JSON.parse(raw);
        return normalizeWorkspace({ ...source, catalogIntake: undefined });
      } catch { /* The protected original remains available for export. */ }
    }
    return undefined;
  }
}

export function saveState(state: AppState): BrowserSaveResult {
  if (recoveryFailure) return { ok: false, code: 'recovery-required', message: recoveryFailure, retainedPrevious: safeHasPriorRecovery() };
  let serialized: string;
  try {
    serialized = JSON.stringify({ ...state, lastSavedAt: new Date().toISOString() });
  } catch (error) {
    return { ok: false, code: 'serialization-failed', message: error instanceof Error ? error.message : 'Browser recovery serialization failed.', retainedPrevious: safeHasPriorRecovery() };
  }
  try {
    localStorage.setItem(BROWSER_WORKSPACE_STORAGE_KEY, serialized);
    return { ok: true, byteLength: new TextEncoder().encode(serialized).byteLength, retainedPrevious: false };
  } catch (error) {
    const quotaExceeded = typeof DOMException !== 'undefined' && error instanceof DOMException
      && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED');
    return {
      ok: false,
      code: quotaExceeded ? 'quota-exceeded' : 'storage-unavailable',
      message: quotaExceeded ? 'Browser recovery quota was exceeded.' : error instanceof Error ? error.message : 'Browser recovery storage is unavailable.',
      retainedPrevious: safeHasPriorRecovery()
    };
  }
}

function safeHasPriorRecovery(): boolean {
  try { return localStorage.getItem(BROWSER_WORKSPACE_STORAGE_KEY) !== null; }
  catch { return false; }
}

export function clearState(): void {
  localStorage.removeItem(BROWSER_WORKSPACE_STORAGE_KEY);
  recoveryFailure = null;
}

export function readRawBrowserWorkspace(): string | null {
  return localStorage.getItem(BROWSER_WORKSPACE_STORAGE_KEY);
}

export function writeBrowserMigrationMarker(workspaceId: string, sourceHash: string): void {
  localStorage.setItem(BROWSER_MIGRATION_MARKER_KEY, JSON.stringify({ schemaVersion: '1.0', workspaceId, sourceHash, browserRecoveryRetained: true }));
}

export function clearBrowserRecoveryCopy(): void {
  localStorage.removeItem(BROWSER_WORKSPACE_STORAGE_KEY);
  localStorage.removeItem(BROWSER_MIGRATION_MARKER_KEY);
  recoveryFailure = null;
}
