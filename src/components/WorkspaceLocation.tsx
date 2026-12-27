import { useAppState } from '../state/AppState';
import './WorkspaceLauncher.css';

export function WorkspaceLocation({ onChangeWorkspace }: { onChangeWorkspace: () => void }) {
  const { workspace } = useAppState();
  const { status } = workspace;
  if (status.backendKind !== 'native') return null;
  const fullPath = workspace.controller.currentSnapshot.workspaceRootDisplay;
  const saving = status.lifecycle === 'saving' || status.lifecycle === 'checkpointing';
  const blocked = ['opening', 'migrating', 'closing'].includes(status.lifecycle);
  const saveStatus = status.error || status.recoveryRequired || status.externalConflict
    ? 'Needs attention' : saving ? 'Saving…' : status.dirty ? 'Unsaved changes' : 'Saved';
  return <section className="panel workspace-location-bar" aria-label="Current workspace">
    <div><strong>{status.workspaceName}</strong><small>{status.access === 'read-only' ? 'Read-only' : 'Read/write'} · {saveStatus}</small><details><summary>Workspace location</summary><code>{fullPath || status.workspaceRootDisplay || 'Location unavailable'}</code></details></div>
    <button type="button" className="secondary-button" disabled={blocked} onClick={onChangeWorkspace}>Change workspace</button>
  </section>;
}
