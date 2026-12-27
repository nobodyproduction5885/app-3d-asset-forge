import { useEffect, useRef, useState } from 'react';
import type { AppPage } from './types';
import { LazyContent } from './components/LazyContent';
import { AppShell } from './components/AppShell';
import { WorkspaceLauncher } from './components/WorkspaceLauncher';
import { WorkspaceLocation } from './components/WorkspaceLocation';
import { useAppState } from './state/AppState';
import { workspaceShortcut } from './workspace/sessionController';

const pages = {
  library: { label: 'Library', load: () => import('./pages/LibraryPage').then(module => ({ default: module.LibraryPage })) },
  create: { label: 'Create', load: () => import('./pages/CreatePage').then(module => ({ default: module.CreatePage })) },
  studio: { label: 'Family Studio', load: () => import('./pages/StudioPage').then(module => ({ default: module.StudioPage })) },
  roadmap: { label: 'Benchmark Roadmap', load: () => import('./pages/RoadmapPage').then(module => ({ default: module.RoadmapPage })) },
  settings: { label: 'Settings', load: () => import('./pages/SettingsPage').then(module => ({ default: module.SettingsPage })) },
  validate: { label: 'Validate & Export', load: () => import('./pages/ValidatePage').then(module => ({ default: module.ValidatePage })) },
  collections: { label: 'Collections', load: () => import('./pages/CollectionsPage').then(module => ({ default: module.CollectionsPage })) },
  revisions: { label: 'Revision History', load: () => import('./pages/RevisionPage').then(module => ({ default: module.RevisionPage })) },
  cache: { label: 'Build Cache', load: () => import('./pages/CachePage').then(module => ({ default: module.CachePage })) },
  catalog: { label: 'Catalog Intake', load: () => import('./pages/CatalogPage').then(module => ({ default: module.CatalogPage })) }
};

export default function App() {
  const [page, setPage] = useState<AppPage>('studio');
  const [openWorkspacePrompt, setOpenWorkspacePrompt] = useState(false);
  const [promptMessage, setPromptMessage] = useState('Save and close the current workspace before choosing another one.');
  const [changingWorkspace, setChangingWorkspace] = useState(false);
  const changeInFlight = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const { state, actions, workspace } = useAppState();

  useEffect(() => {
    if (openWorkspacePrompt && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [openWorkspacePrompt]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (event.altKey || openWorkspacePrompt) return;
      const shortcut = workspaceShortcut(event);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === 'checkpoint') void workspace.controller.checkpointNow(state, 'explicit-checkpoint');
      else if (shortcut === 'save') void workspace.controller.saveNow(state, 'explicit-save');
      else if (workspace.status.backendKind === 'native') setOpenWorkspacePrompt(true);
      else setPage('settings');
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [state, workspace.controller, workspace.status.backendKind, openWorkspacePrompt]);

  const changeWorkspace = async () => {
    if (changeInFlight.current) return;
    changeInFlight.current = true;
    setChangingWorkspace(true);
    try {
      if (workspace.status.access === 'writer') await workspace.controller.saveNow(state, 'explicit-save');
      await workspace.controller.close();
      actions.replaceWorkspace(workspace.controller.currentState);
      setOpenWorkspacePrompt(false);
    } catch (error) {
      setPromptMessage(error instanceof Error ? error.message : 'Workspace could not be closed safely.');
    } finally {
      changeInFlight.current = false;
      setChangingWorkspace(false);
    }
  };

  if (workspace.status.backendKind === 'native' && workspace.status.sessionId === null) return <WorkspaceLauncher />;
  return (
    <AppShell page={page} onNavigate={setPage}>
      <WorkspaceLocation onChangeWorkspace={() => {
        setPromptMessage('Save and close the current workspace before choosing another one. Finish and save any in-progress Create form first; an unsaved family is not part of the workspace yet.');
        setOpenWorkspacePrompt(true);
      }} />
      {openWorkspacePrompt ? <dialog ref={dialog} className="workspace-change-dialog panel" aria-labelledby="workspace-open-title" onCancel={(event) => { event.preventDefault(); if (!changeInFlight.current) setOpenWorkspacePrompt(false); }}>
        <h2 id="workspace-open-title">Change workspace</h2><p role="status">{promptMessage}</p>
        <div className="inline-actions">
          <button type="button" className="ghost-button" disabled={changingWorkspace} onClick={() => setOpenWorkspacePrompt(false)}>Cancel</button>
          <button type="button" className="primary-button" disabled={changingWorkspace} onClick={() => void changeWorkspace()}>{changingWorkspace ? 'Saving and closing…' : workspace.status.access === 'writer' ? 'Save, close, and choose' : 'Close and choose'}</button>
        </div>
      </dialog> : null}
      <LazyContent key={page} load={pages[page].load} label={pages[page].label} componentProps={{ onNavigate: setPage }} />
    </AppShell>
  );
}
