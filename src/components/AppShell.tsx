import {
  Boxes,
  CircleGauge,
  ChevronDown,
  Database,
  FolderKanban,
  Hammer,
  HardDrive,
  History,
  LibraryBig,
  Map,
  Menu,
  Settings,
  ShieldCheck,
  Sparkles,
  Upload,
  TriangleAlert,
  X
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { AppPage } from '../types';
import { useAppState } from '../state/AppState';

type NavigationItem = { page: AppPage; label: string; icon: typeof LibraryBig };

// The ordinary workflow stays visible; specialist tools are still one disclosure away.
const primaryNavItems: NavigationItem[] = [
  { page: 'library', label: 'Library', icon: LibraryBig },
  { page: 'create', label: 'Create', icon: Sparkles },
  { page: 'studio', label: 'Family Studio', icon: Hammer },
  { page: 'validate', label: 'Validate & Export', icon: ShieldCheck },
  { page: 'collections', label: 'Collections', icon: Boxes },
  { page: 'settings', label: 'Settings', icon: Settings }
];

const specialistNavItems: NavigationItem[] = [
  { page: 'catalog', label: 'Catalog Intake', icon: FolderKanban },
  { page: 'revisions', label: 'Revision History', icon: History },
  { page: 'cache', label: 'Build Cache', icon: Database },
  { page: 'roadmap', label: 'Benchmark Roadmap', icon: Map }
];

// Keep native disclosure state local. A route-keyed remount opens the active
// specialist tool even when navigation originates outside the sidebar.
function SpecialistToolsDisclosure({ initiallyOpen, children }: { initiallyOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      className="sidebar__more"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary><span>More tools</span><ChevronDown size={15} aria-hidden="true" /></summary>
      <div className="sidebar__more-links">{children}</div>
    </details>
  );
}

export function AppShell({ page, onNavigate, children }: { page: AppPage; onNavigate: (page: AppPage) => void; children: ReactNode }) {
  const { state, actions, activeFamily, workspace } = useAppState();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [recoveryMessage, setRecoveryMessage] = useState('Choose only the action allowed by the journal classification. Manual conflicts are never guessed.');
  const navigate = (next: AppPage) => {
    onNavigate(next);
    setMobileOpen(false);
  };
  const specialistPage = specialistNavItems.some((item) => item.page === page);
  const navigationButton = (item: NavigationItem) => {
    const Icon = item.icon;
    return (
      <button
        key={item.page}
        type="button"
        className={page === item.page ? 'is-active' : ''}
        aria-current={page === item.page ? 'page' : undefined}
        onClick={() => navigate(item.page)}
      >
        <Icon size={17} aria-hidden="true" /><span>{item.label}</span>
      </button>
    );
  };
  const workspaceStatus = workspace.status.error || workspace.status.externalConflict || workspace.status.recoveryRequired
    ? 'Needs attention'
    : workspace.status.lifecycle === 'saving' || workspace.status.lifecycle === 'checkpointing'
      ? 'Saving…'
      : workspace.status.dirty ? 'Unsaved changes' : 'Saved';
  return (
    <div className="app-shell">
      <header className="titlebar">
        <button type="button" className="titlebar__menu" onClick={() => setMobileOpen((value) => !value)} aria-label="Toggle navigation">
          {mobileOpen ? <X size={18} /> : <Menu size={18} />}
        </button>
        <div className="brand-mark" aria-hidden="true"><Hammer size={17} /></div>
        <strong>3D ASSET FORGE</strong>
        <div className="titlebar__status">
          <span className="status-dot" />
          <span>{workspace.status.backendKind === 'browser-recovery' ? 'Browser Recovery / Sandbox' : workspace.status.lifecycle.replaceAll('-', ' ')}</span>
        </div>
      </header>
      <aside className={`sidebar ${mobileOpen ? 'is-open' : ''}`}>
        <div className="sidebar__brand">
          <div className="sidebar__anvil"><Hammer size={25} /></div>
          <div><strong>Asset Forge</strong><span>Family production studio</span></div>
        </div>
        <nav className="sidebar__nav" aria-label="Main navigation">
          {primaryNavItems.map(navigationButton)}
          <SpecialistToolsDisclosure
            key={specialistPage ? `specialist-${page}` : 'primary'}
            initiallyOpen={specialistPage}
          >
            {specialistNavItems.map(navigationButton)}
          </SpecialistToolsDisclosure>
        </nav>
        <div className="sidebar__context">
          <span className="sidebar__label">Workspace</span>
          <button type="button" className="context-row" onClick={() => navigate('revisions')}>
            <HardDrive size={15} /><span>{workspace.status.workspaceName}</span><span className="context-row__live" />
          </button>
          {workspace.status.workspaceRootDisplay ? <small className="workspace-path" title={workspace.status.workspaceRootDisplay}>{workspace.status.workspaceRootDisplay}</small> : null}
          <small
            className="workspace-path"
            title={`Line: ${workspace.status.activeLine} · Revision: ${workspace.status.activeRevisionId ?? 'none'}`}
            aria-live="polite"
          >
            {workspace.status.access === 'read-only' ? 'Read-only' : 'Editable'} · {workspaceStatus}
          </small>
          <span className="sidebar__label">Active project</span>
          <button type="button" className="context-row" onClick={() => navigate('catalog')}>
            <CircleGauge size={15} /><span>{state.settings.activeProject}</span><span className="context-row__live" />
          </button>
          <span className="sidebar__label">Active family</span>
          <button type="button" className="context-row" onClick={() => navigate('studio')}>
            <Boxes size={15} /><span title={activeFamily?.spec.family.familySlug}>{activeFamily?.spec.family.displayName ?? 'None selected'}</span><span className="context-row__live" />
          </button>
        </div>
        <div className="sidebar__footer">
          <span>v0.1.0</span><span className="status-dot" /> <span>{workspace.status.backendKind === 'native' ? 'Native durable' : 'Browser sandbox'}</span>
        </div>
      </aside>
      <main className="app-main">
        <div className="app-toolbar">
          <div className="app-toolbar__path">
            <span>{state.settings.activeProject}</span>
            <span>/</span>
            <strong>{activeFamily?.spec.family.displayName ?? 'Workspace'}</strong>
          </div>
          <div className="app-toolbar__actions">
            <button type="button" className="ghost-button" onClick={() => navigate('create')}><Sparkles size={15} /> New family</button>
            <button type="button" className="primary-button primary-button--small" onClick={() => navigate('validate')}><Upload size={15} /> Validate &amp; Export</button>
          </div>
        </div>
        {workspace.status.backendKind === 'browser-recovery' && workspace.browserPersistence.state === 'unsaved' ? <section className="workspace-recovery panel" role="alert" aria-labelledby="browser-persistence-title">
          <div className="panel-heading"><div><span>Browser recovery storage</span><strong id="browser-persistence-title">Current changes are not saved</strong></div><TriangleAlert size={18} /></div>
          <p>{workspace.browserPersistence.failure?.message} {workspace.browserPersistence.failure?.retainedPrevious
            ? 'The previously stored recovery bytes remain intact. Export them before explicitly clearing recovery; catalog migration failures require source re-import and re-review.'
            : 'No earlier browser recovery snapshot could be confirmed.'} Move this workspace to native storage or export a portable browser recovery copy before closing.</p>
          <div className="inline-actions">
            <button type="button" className="primary-button" onClick={() => navigate('settings')}>Open migration and export</button>
            <button type="button" className="ghost-button" onClick={actions.resolveBrowserPersistenceWarning}>Retry browser save</button>
          </div>
        </section> : null}
        {workspace.status.recoveryRequired ? <section className="workspace-recovery panel" role="alert" aria-labelledby="workspace-recovery-title">
          <div className="panel-heading"><div><span>Native transaction journal</span><strong id="workspace-recovery-title">Recovery decision required</strong></div><TriangleAlert size={18} /></div>
          <p>{recoveryMessage}</p>
          {workspace.controller.currentSnapshot.recovery.map((record) => <div className="workspace-recovery__record" key={record.transactionId}>
            <div><strong>{record.operation} · {record.transactionId.slice(0, 12)}</strong><span>{record.phase} · {record.classification}</span>{record.conflictingPaths.length ? <small>{record.conflictingPaths.join(', ')}</small> : null}</div>
            <div className="inline-actions">
              {record.classification === 'safe-to-complete' ? <button type="button" className="primary-button" onClick={() => void workspace.controller.repairTransaction(record.transactionId, 'complete').then(() => { actions.replaceWorkspace(workspace.controller.currentState); setRecoveryMessage('Transaction completed and the workspace was reopened and verified.'); }).catch((error) => setRecoveryMessage(String(error)))}>Complete transaction</button> : null}
              {record.classification === 'safe-to-roll-back' ? <button type="button" className="danger-button" onClick={() => void workspace.controller.repairTransaction(record.transactionId, 'roll-back').then(() => { actions.replaceWorkspace(workspace.controller.currentState); setRecoveryMessage('Transaction rolled back and the workspace was reopened and verified.'); }).catch((error) => setRecoveryMessage(String(error)))}>Roll back transaction</button> : null}
              {record.classification === 'manual-conflict' ? <span className="status-pill status-pill--warning">Manual inspection required</span> : null}
            </div>
          </div>)}
        </section> : null}
        <div className="page-content">{children}</div>
      </main>
      {mobileOpen ? <button type="button" className="sidebar-backdrop" aria-label="Close navigation" onClick={() => setMobileOpen(false)} /> : null}
    </div>
  );
}
