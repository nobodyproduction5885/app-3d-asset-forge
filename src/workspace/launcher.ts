import type { RecentWorkspace } from './backend';

export type RecentWorkspaceState =
  | { status: 'loading' }
  | { status: 'ready'; items: RecentWorkspace[] }
  | { status: 'error'; message: string };

export async function loadRecentWorkspaces(load: () => Promise<RecentWorkspace[]>): Promise<RecentWorkspaceState> {
  try {
    return { status: 'ready', items: await load() };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : 'Recent workspaces could not be loaded.' };
  }
}

/** UI validation only. The existing native create/import authority still checks the target. */
export function workspaceTarget(parent: string, rawName: string): string {
  const name = rawName.trim();
  if (!name || name.length > 80 || name === '.' || name === '..' || /[<>:"/\\|?*]/.test(name)
    || [...name].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    || name.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new Error('Use a workspace name of 1–80 characters, without path separators, reserved device names, or a trailing dot.');
  }
  if (!/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/(?!\/))/i.test(parent)
    || parent.startsWith('\\\\?\\') || parent.startsWith('\\\\.\\')
    || [...parent].some((character) => character.charCodeAt(0) < 32)) {
    throw new Error('Choose an existing parent folder using Browse.');
  }
  const suffix = '.forgeworkspace';
  const directory = name.toLowerCase().endsWith(suffix) ? name : name + suffix;
  const separator = parent.includes('\\') ? '\\' : '/';
  return parent.replace(/[\\/]+$/, '') + separator + directory;
}

/** Cancellation and stale launcher completion must never call the mutation authority. */
export async function openPickedWorkspace<T>(
  pick: () => Promise<string | null>,
  open: (path: string) => Promise<T>,
  isCurrent: () => boolean
): Promise<T | null> {
  const path = await pick();
  if (path === null) return null;
  if (!isCurrent()) throw new Error('Workspace changed while the picker was open. No workspace was opened.');
  return open(path);
}
