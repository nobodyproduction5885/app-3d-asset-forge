import { FileArchive, FolderOpen, HardDrive, History, Plus, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { readRawBrowserWorkspace } from '../core/storage';
import { useAppState } from '../state/AppState';
import type { AppState } from '../types';
import { loadRecentWorkspaces, openPickedWorkspace, workspaceTarget, type RecentWorkspaceState } from '../workspace/launcher';
import { pickWorkspaceLocation, type WorkspacePickerKind } from '../workspace/nativePicker';
import './WorkspaceLauncher.css';

export function WorkspaceLauncher() {
  const { state, actions, workspace } = useAppState();
  const [name, setName] = useState('My Workspace');
  const [parent, setParent] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [archivePath, setArchivePath] = useState('');
  const [recent, setRecent] = useState<RecentWorkspaceState>({ status: 'loading' });
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const busy = pending || ['opening', 'migrating', 'closing'].includes(workspace.status.lifecycle);
  const rawRecovery = readRawBrowserWorkspace();
  let destination = '';
  let nameError = '';
  try { destination = workspaceTarget(parent || '/', name); }
  catch (error) { nameError = error instanceof Error ? error.message : 'Check the workspace name.'; }
  if (!parent) destination = '';

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void loadRecentWorkspaces(() => workspace.controller.recentWorkspaces()).then((next) => {
      if (active) setRecent(next);
    });
    return () => { active = false; };
  }, [workspace.controller, reload]);

  const isCurrent = () => mounted.current && workspace.controller.status.sessionId === null;
  const retryRecent = () => { setRecent({ status: 'loading' }); setReload((value) => value + 1); };

  const run = async (operation: () => Promise<AppState | null | undefined>) => {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setPending(true);
    setNotice(null);
    try {
      const next = await operation();
      if (next && workspace.controller.currentState === next) actions.replaceWorkspace(next);
      else if (mounted.current && next === null) setNotice({ error: false, text: 'Cancelled. No workspace was changed.' });
    } catch (error) {
      if (mounted.current) setNotice({ error: true, text: error instanceof Error ? error.message : 'The operation failed. Your existing workspace was not overwritten.' });
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(false);
    }
  };

  const browse = (kind: WorkspacePickerKind, accept: (path: string) => void) => run(async () => {
    const selected = await pickWorkspaceLocation(kind);
    if (selected === null) return null;
    if (!isCurrent()) throw new Error('Workspace changed while browsing. Select a location again.');
    accept(selected);
  });

  const newWorkspace = () => run(async () => {
    const target = workspaceTarget(parent, name);
    return workspace.controller.createNative(target, { ...state, settings: { ...state.settings, workspaceName: name.trim() } });
  });

  return (
    <main className="workspace-launcher launcher-v2">
      <header className="workspace-launcher__hero">
        <HardDrive size={26} aria-hidden="true" />
        <h1>Open or create a workspace</h1>
        <p>A workspace keeps your asset families and saved changes together in a folder you choose.</p>
      </header>

      <section className="panel launcher-recent" aria-labelledby="recent-title" aria-busy={recent.status === 'loading'}>
        <div className="launcher-heading"><h2 id="recent-title">Continue working</h2><button type="button" className="ghost-button" disabled={busy || recent.status === 'loading'} onClick={retryRecent}><RefreshCw size={15} /> Refresh</button></div>
        {recent.status === 'loading' ? <p role="status">Loading recent workspaces…</p> : null}
        {recent.status === 'error' ? <div role="alert"><p>Recent workspaces could not be loaded. This does not mean your files are missing.</p><p>{recent.message}</p><button type="button" className="secondary-button" disabled={busy} onClick={retryRecent}>Retry recent workspaces</button></div> : null}
        {recent.status === 'ready' && recent.items.length === 0 ? <p>No recent workspaces yet. Create your first workspace below, or open an existing one.</p> : null}
        {recent.status === 'ready' ? recent.items.map((item) => <button key={item.workspaceId} type="button" className="launcher-recent-item" disabled={busy} onClick={() => void run(() => workspace.controller.openNative(item.pathDisplay, true))}><span><strong>{item.workspaceName}</strong><small>{item.pathDisplay}</small></span><FolderOpen size={18} aria-hidden="true" /></button>) : null}
      </section>

      <fieldset className="launcher-actions" disabled={busy} aria-busy={busy}>
        <legend className="launcher-legend">Choose a workspace</legend>
        <section className="panel workspace-launcher__panel" aria-labelledby="new-title">
          <h2 id="new-title">New workspace</h2>
          <label className="form-field"><span>Workspace name</span><input value={name} maxLength={80} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? 'workspace-name-error' : undefined} onChange={(event) => setName(event.target.value)} /></label>
          {nameError ? <p id="workspace-name-error" role="alert">{nameError}</p> : null}
          <div className="launcher-location"><span>Save location</span><p>{parent || 'Choose a folder for your work.'}</p><button type="button" className="secondary-button" onClick={() => void browse('parent', setParent)}><FolderOpen size={16} /> Browse folders…</button></div>
          {destination ? <p className="launcher-destination">A new folder will be created at <code>{destination}</code></p> : null}
          <button type="button" className="primary-button" disabled={!destination || Boolean(nameError)} onClick={() => void newWorkspace()}><Plus size={16} /> Create workspace</button>
        </section>
        <section className="panel workspace-launcher__panel" aria-labelledby="open-title">
          <h2 id="open-title">Open existing workspace</h2>
          <p>Choose a workspace folder you saved earlier. Asset Forge checks it before opening.</p>
          <button type="button" className="secondary-button" onClick={() => void run(() => openPickedWorkspace(() => pickWorkspaceLocation('workspace'), (path) => workspace.controller.openNative(path, true), isCurrent))}><FolderOpen size={16} /> Open workspace…</button>
          <details className="launcher-disclosure"><summary>Import a portable workspace</summary><p>Choose your exported ZIP, then use the name and save location on the left. Existing folders are never overwritten.</p><button type="button" className="secondary-button" onClick={() => void browse('archive', setArchivePath)}><FileArchive size={16} /> Choose archive…</button><p className="launcher-destination">{archivePath || 'No archive selected.'}</p><button type="button" className="secondary-button" disabled={!archivePath || !destination || Boolean(nameError)} onClick={() => void run(() => workspace.controller.importPortable(archivePath, workspaceTarget(parent, name)))}>Import workspace</button></details>
        </section>
      </fieldset>

      <details className="panel launcher-disclosure"><summary>Advanced / browser recovery</summary><fieldset className="launcher-advanced" disabled={busy}><legend>Manual locations and migration</legend><p>These tools are optional. Normal creation and opening use the Browse buttons above.</p><label className="form-field"><span>Full workspace folder path</span><input value={workspacePath} onChange={(event) => setWorkspacePath(event.target.value)} placeholder="Full path ending in .forgeworkspace" /></label><label className="form-field"><span>Full portable archive path</span><input value={archivePath} onChange={(event) => setArchivePath(event.target.value)} /></label><div className="button-row"><button type="button" className="secondary-button" disabled={!workspacePath} onClick={() => void run(() => workspace.controller.openNative(workspacePath, true))}>Open typed path</button><button type="button" className="secondary-button" disabled={!workspacePath} onClick={() => void run(() => workspace.controller.createNative(workspacePath, state))}>Create at typed path</button><button type="button" className="secondary-button" disabled={!workspacePath || !archivePath} onClick={() => void run(() => workspace.controller.importPortable(archivePath, workspacePath))}>Import to typed path</button><button type="button" className="secondary-button" disabled={!workspacePath || !rawRecovery} onClick={() => void run(async () => { const raw = readRawBrowserWorkspace(); if (!raw) throw new Error('No browser recovery data is available in this desktop profile.'); return workspace.controller.migrateBrowserWorkspace(workspacePath, raw); })}><History size={16} /> Migrate browser recovery</button></div><p>Browser recovery is specific to this app profile. A workspace in your web browser may need to be exported there before importing it here.</p></fieldset></details>
      <div className="launcher-notice" role={notice?.error ? 'alert' : 'status'}>{pending ? 'Waiting for the picker or checking your workspace…' : notice?.text || 'Choose a workspace to get started. Your files stay on this computer.'}</div>
    </main>
  );
}
