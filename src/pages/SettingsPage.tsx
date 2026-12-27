import { Download, FileUp, FolderX, History, RotateCcw, Save, Settings2, ShieldAlert } from 'lucide-react';
import { useRef, useState } from 'react';
import type { QualityProfile } from '../types';
import { PageHeader } from '../components/PageHeader';
import { downloadBlob, downloadJson } from '../core/download';
import { useAppState } from '../state/AppState';
import { normalizeWorkspace } from '../core/workspace';
import { clearBrowserRecoveryCopy, readRawBrowserWorkspace } from '../core/storage';

const qualities: QualityProfile[] = ['concept-direction', 'draft', 'prototype-ready', 'game-ready', 'project-ready', 'production-candidate', 'hero-candidate'];

export function SettingsPage() {
  const { state, actions, workspace } = useAppState();
  const fileRef = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState(workspace.status.backendKind === 'native' ? 'Native working-copy autosave and immutable checkpoints are separate operations.' : 'Browser Recovery / Sandbox remains in this browser profile unless exported.');
  const [confirmReset, setConfirmReset] = useState(false);
  const [portablePath, setPortablePath] = useState('');
  const [saveAsPath, setSaveAsPath] = useState('');

  const exportWorkspace = () => {
    downloadJson(state, `asset-forge-workspace-${new Date().toISOString().slice(0, 10)}.json`);
    setMessage('Complete workspace snapshot exported.');
  };

  const importWorkspace = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = normalizeWorkspace(JSON.parse(await file.text()));
      actions.replaceWorkspace(parsed);
      setMessage(`Imported workspace snapshot with ${parsed.families.length} families and ${parsed.catalogRecords.length} catalog records.`);
    } catch (error) {
      setMessage(error instanceof Error ? `Import failed: ${error.message}` : 'Import failed.');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const reset = () => {
    if (!confirmReset) {
      setConfirmReset(true);
      setMessage('Reset is armed. Press the button again to delete local changes and restore benchmark seed data.');
      return;
    }
    actions.resetWorkspace();
    setConfirmReset(false);
    setMessage('Workspace reset to the bundled benchmark state.');
  };

  const runNative = async (operation: () => Promise<unknown>, success: string) => {
    try { await operation(); setMessage(success); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Native workspace operation failed.'); }
  };

  return (
    <section>
      <PageHeader title="Settings" description="Local workspace, default targets, preference controls, and portable snapshot management." />
      <div className="settings-layout">
        <div className="settings-section panel">
          <div className="panel-heading"><div><span>Workspace</span><strong>Identity and project context</strong></div><Settings2 size={17} /></div>
          <label className="form-field"><span>Workspace name</span><input value={state.settings.workspaceName} onChange={(event) => actions.updateSettings({ workspaceName: event.target.value })} /></label>
          <label className="form-field"><span>Active consumer project</span><input value={state.settings.activeProject} onChange={(event) => actions.updateSettings({ activeProject: event.target.value })} /></label>
          <p>Consumer-project terminology is stored in bindings. It never becomes canonical Asset Forge family identity automatically.</p>
        </div>

        <div className="settings-section panel">
          <div className="panel-heading"><div><span>Generation defaults</span><strong>Build policy</strong></div><Save size={17} /></div>
          <label className="form-field"><span>Default target</span><select value={state.settings.defaultTarget} onChange={(event) => actions.updateSettings({ defaultTarget: event.target.value })}><option value="unity-hdrp-realtime">Unity HDRP realtime</option><option value="unreal-realtime">Unreal realtime</option><option value="engine-neutral-glb">Engine-neutral GLB</option><option value="cinematic-usd">Cinematic / USD handoff</option></select></label>
          <label className="form-field"><span>Default quality</span><select value={state.settings.defaultQuality} onChange={(event) => actions.updateSettings({ defaultQuality: event.target.value as QualityProfile })}>{qualities.map((quality) => <option key={quality} value={quality}>{quality}</option>)}</select></label>
          <label className="toggle-field"><input type="checkbox" checked={state.settings.autosave} onChange={(event) => actions.updateSettings({ autosave: event.target.checked })} /><span><strong>Working-copy autosave</strong><small>{workspace.status.backendKind === 'native' ? 'Transactionally persist semantic source edits after a bounded debounce. Revisions remain explicit or reasoned checkpoints.' : 'Persist the versioned browser recovery snapshot in localStorage; native locking and history are unavailable.'}</small></span></label>
          <label className="toggle-field"><input type="checkbox" checked={state.settings.reduceMotion} onChange={(event) => actions.updateSettings({ reduceMotion: event.target.checked })} /><span><strong>Reduce motion</strong><small>Disable nonessential rotation and transition effects.</small></span></label>
        </div>

        <div className="settings-section panel">
          <div className="panel-heading"><div><span>AI handoff</span><strong>Schema-first, no embedded credential</strong></div><ShieldAlert size={17} /></div>
          <label className="form-field"><span>Mode</span><select value={state.settings.aiMode} onChange={(event) => actions.updateSettings({ aiMode: event.target.value as 'manual-schema' | 'local-template' })}><option value="manual-schema">ChatGPT schema handoff</option><option value="local-template">Local template resolver only</option></select></label>
          <p>ChatGPT can receive a constrained prompt and return an AssetFamilySpec. This build deliberately does not store an API key or execute model-authored code. The local compiler remains authoritative.</p>
        </div>

        <div className="settings-section settings-section--portable panel">
          <div className="panel-heading"><div><span>Portable workspace</span><strong>Export, import, and recover</strong></div><FileUp size={17} /></div>
          {workspace.status.backendKind === 'native' ? <>
            <p>Native Save updates the crash-recoverable working copy. Checkpoint creates an immutable revision. Portable export verifies source and history, excludes cache/locks/journals, and writes a new cache-free archive.</p>
            <label className="form-field"><span>Native Save As destination</span><input value={saveAsPath} onChange={(event) => setSaveAsPath(event.target.value)} placeholder="C:\\path\\Workspace Copy.forgeworkspace" /></label>
            <label className="form-field"><span>Portable archive destination</span><input value={portablePath} onChange={(event) => setPortablePath(event.target.value)} placeholder="C:\\path\\workspace.forgeworkspace.zip" /></label>
            <div className="button-column">
              <button type="button" className="primary-button" disabled={workspace.status.access !== 'writer'} onClick={() => void runNative(() => workspace.controller.saveNow(state, 'explicit-save'), 'Native working copy saved transactionally.')}><Save size={16} /> Save working copy</button>
              <button type="button" className="secondary-button" disabled={workspace.status.access !== 'writer'} onClick={() => void runNative(() => workspace.controller.checkpointNow(state, 'explicit-checkpoint'), 'Immutable checkpoint created.')}><History size={16} /> Create checkpoint</button>
              <button type="button" className="secondary-button" disabled={workspace.status.access !== 'writer' || !saveAsPath || !workspace.status.activeRevisionId} onClick={() => workspace.status.activeRevisionId && void runNative(async () => { const next = await workspace.controller.forkWorkspace(workspace.status.activeRevisionId!, saveAsPath); actions.replaceWorkspace(next); }, 'Native Save As created a new workspace identity with explicit fork provenance.')}><FolderX size={16} /> Native Save As (fork)</button>
              <button type="button" className="secondary-button" disabled={!portablePath} onClick={() => void runNative(() => workspace.controller.exportPortable(portablePath), 'Portable cache-free workspace exported and hashed.')}><Download size={16} /> Export portable workspace</button>
              <button type="button" className="ghost-button" onClick={() => void runNative(() => workspace.controller.verifyWorkspace(), 'Native source, revisions, refs, and hashes verified.')}><ShieldAlert size={16} /> Verify workspace</button>
              {readRawBrowserWorkspace() ? <button type="button" className="ghost-button" onClick={() => { clearBrowserRecoveryCopy(); setMessage('Legacy browser recovery copy removed explicitly; native workspace was unchanged.'); }}><FolderX size={16} /> Remove legacy browser recovery copy</button> : null}
              <button type="button" className="ghost-button" onClick={() => void workspace.controller.close().then(() => actions.replaceWorkspace(workspace.controller.currentState))}><FolderX size={16} /> Close native workspace</button>
            </div>
          </> : <>
            <p>Browser recovery JSON retains the versioned source state, including saved collections. It does not include native locking, atomic transactions, immutable revisions, or native cache records.</p>
            <div className="button-column">
              <button type="button" className="primary-button" onClick={exportWorkspace}><Download size={16} /> Export browser recovery JSON</button>
              <button type="button" className="secondary-button" onClick={() => {
                try {
                  const raw = readRawBrowserWorkspace();
                  if (raw === null) { setMessage('No stored recovery bytes are available.'); return; }
                  downloadBlob(new Blob([raw], { type: 'application/json' }), 'asset-forge-original-recovery.json');
                  setMessage('Original stored bytes exported without normalization. Export is not a successful browser save. Re-import source evidence and explicitly re-review legacy decisions.');
                } catch (error) { setMessage(error instanceof Error ? error.message : 'Recovery export failed.'); }
              }}><Download size={16} /> Export original stored recovery bytes</button>
              <button type="button" className="secondary-button" onClick={() => fileRef.current?.click()}><FileUp size={16} /> Import browser recovery JSON</button>
              <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(event) => void importWorkspace(event.target.files?.[0])} />
              <button type="button" className={confirmReset ? 'danger-button' : 'ghost-button'} onClick={reset}><RotateCcw size={16} /> {confirmReset ? 'Confirm browser reset' : 'Reset bundled browser workspace'}</button>
            </div>
          </>}
        </div>

        <div className="settings-stats panel">
          <div><strong>{state.families.length}</strong><span>families</span></div>
          <div><strong>{state.ratings.length}</strong><span>preference events</span></div>
          <div><strong>{state.builds.length}</strong><span>build records</span></div>
          <div><strong>{state.pairwiseEvents.length}</strong><span>pairwise choices</span></div>
          <div><strong>{state.catalogRecords.length}</strong><span>demand records</span></div>
        </div>
      </div>
      <div className="message-line"><Save size={15} /> {message}</div>
    </section>
  );
}
