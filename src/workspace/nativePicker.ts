export type WorkspacePickerKind = 'parent' | 'workspace' | 'archive';

/** This command returns a user-selected path only; it grants no frontend filesystem scope. */
export async function pickWorkspaceLocation(kind: WorkspacePickerKind): Promise<string | null> {
  const { invoke, isTauri } = await import('@tauri-apps/api/core');
  if (!isTauri()) throw new Error('Folder browsing is available in the desktop app.');
  try {
    const result = await invoke<unknown>('workspace_pick_location', { kind });
    if (result === null) return null;
    if (typeof result !== 'string' || !result || result.length > 32_768) {
      throw new Error('The native picker returned an invalid location.');
    }
    return result;
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : typeof error === 'string' ? error : 'Folder browsing failed. Use Advanced to enter a location.',
      { cause: error }
    );
  }
}
