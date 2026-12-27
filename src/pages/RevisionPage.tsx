import { GitBranch, GitCompare, History, RotateCcw, Save, Tag } from 'lucide-react';
import { useMemo, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { useAppState } from '../state/AppState';
import type { Sha256 } from '../workspace/contracts';
import type { SemanticWorkspaceComparison } from '../workspace/sourceSnapshot';

export function RevisionPage() {
  const { state, actions, workspace } = useAppState();
  const [fromRevision, setFromRevision] = useState('');
  const [toRevision, setToRevision] = useState('');
  const [lineName, setLineName] = useState('');
  const [switchLineName, setSwitchLineName] = useState(workspace.status.activeLine);
  const [label, setLabel] = useState('');
  const [forkPath, setForkPath] = useState('');
  const [comparison, setComparison] = useState<SemanticWorkspaceComparison>();
  const [message, setMessage] = useState('Immutable checkpoints preserve parentage; restore always creates a new current revision.');
  const snapshot = workspace.controller.currentSnapshot;
  const revisions = useMemo(() => snapshot.revisions, [snapshot.revisions]);
  const mutable = workspace.status.backendKind === 'native' && workspace.status.access === 'writer' && !workspace.status.recoveryRequired;

  if (workspace.status.backendKind !== 'native') {
    return <section><PageHeader title="Revision history" description="Native immutable history is unavailable in Browser Recovery / Sandbox." /><div className="panel empty-state"><History size={34} /><h2>Browser recovery only</h2><p>Portable JSON snapshots do not claim native revision durability, locking, or crash recovery.</p></div></section>;
  }

  const applyState = (next: import('../types').AppState) => actions.replaceWorkspace(next);
  const compare = async () => {
    try { setComparison(await workspace.controller.compareRevisions(fromRevision as Sha256, toRevision as Sha256)); setMessage('Semantic comparison completed without a raw line-diff substitution.'); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Comparison failed.'); }
  };

  return (
    <section>
      <PageHeader title="Revision history" description="Content-addressed checkpoints, named lines, semantic comparison, non-destructive restore, and workspace forks." actions={<button type="button" className="primary-button" disabled={!mutable} onClick={() => void workspace.controller.checkpointNow(state, 'explicit-checkpoint').then(() => setMessage('Explicit checkpoint created.')).catch((error) => setMessage(String(error)))}><Save size={16} /> Checkpoint</button>} />
      <div className="revision-layout">
        <div className="panel revision-timeline">
          <div className="panel-heading"><div><span>{revisions.length} immutable records</span><strong>{workspace.status.activeLine}</strong></div><History size={17} /></div>
          {revisions.map((revision) => <article key={revision.revisionId} className={revision.revisionId === workspace.status.activeRevisionId ? 'revision-card is-active' : 'revision-card'}>
            <div><strong>{revision.revisionId.slice(0, 12)}</strong><span>{revision.reason}</span></div>
            <small>{revision.createdAt} · {revision.authorKind} · parent {revision.parentRevisionIds.map((id) => id.slice(0, 8)).join(', ') || 'root'}</small>
            <small>{revision.activeLine} · source {revision.sourceRootHash.slice(0, 12)}{revision.labels.length ? ' · ' + revision.labels.join(', ') : ''}</small>
            <div className="inline-actions">
              <button type="button" className="ghost-button" disabled={!mutable || !lineName} onClick={() => void workspace.controller.createNamedLineFromRevision(lineName, revision.revisionId).then(applyState).then(() => setMessage('Named line created from immutable revision.')).catch((error) => setMessage(String(error)))}><GitBranch size={14} /> Branch here</button>
              <button type="button" className="ghost-button" disabled={!mutable} onClick={() => void workspace.controller.restoreAsNewRevision(revision.revisionId).then(applyState).then(() => setMessage('Historical source restored as a new revision.')).catch((error) => setMessage(String(error)))}><RotateCcw size={14} /> Restore as new</button>
              <button type="button" className="ghost-button" disabled={!mutable || !label} onClick={() => void workspace.controller.labelRevision(label, revision.revisionId).then(() => setMessage('Revision label updated.')).catch((error) => setMessage(String(error)))}><Tag size={14} /> Label</button>
              <button type="button" className="ghost-button" disabled={!mutable || !forkPath} onClick={() => void workspace.controller.forkWorkspace(revision.revisionId, forkPath).then(applyState).then(() => setMessage('Workspace fork created with explicit provenance.')).catch((error) => setMessage(String(error)))}><GitBranch size={14} /> Fork workspace</button>
            </div>
          </article>)}
        </div>
        <aside className="panel revision-tools">
          <div className="panel-heading"><div><span>Revision tools</span><strong>Safe history operations</strong></div><GitCompare size={17} /></div>
          <label className="form-field"><span>Named line</span><input value={lineName} onChange={(event) => setLineName(event.target.value)} placeholder="experiment-iron-head" /></label>
          <label className="form-field"><span>Switch named line</span><select value={switchLineName} onChange={(event) => setSwitchLineName(event.target.value)}>{snapshot.refs?.lines.map((line) => <option key={line.name} value={line.name}>{line.name} · {line.headRevisionId?.slice(0, 12) ?? 'empty'}</option>)}</select></label>
          <button type="button" className="secondary-button" disabled={!mutable || switchLineName === workspace.status.activeLine} onClick={() => void workspace.controller.switchNamedLine(switchLineName).then(applyState).then(() => setMessage(`Switched to ${switchLineName} atomically without creating a transient revision.`)).catch((error) => setMessage(String(error)))}><GitBranch size={16} /> Switch named line</button>
          <label className="form-field"><span>Revision label</span><input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="approved-direction" /></label>
          <label className="form-field"><span>Fork destination</span><input value={forkPath} onChange={(event) => setForkPath(event.target.value)} placeholder="C:\\path\\Axe Fork.forgeworkspace" /></label>
          <label className="form-field"><span>Compare from</span><select value={fromRevision} onChange={(event) => setFromRevision(event.target.value)}><option value="">Choose revision</option>{revisions.map((revision) => <option key={revision.revisionId} value={revision.revisionId}>{revision.revisionId.slice(0, 12)} · {revision.reason}</option>)}</select></label>
          <label className="form-field"><span>Compare to</span><select value={toRevision} onChange={(event) => setToRevision(event.target.value)}><option value="">Choose revision</option>{revisions.map((revision) => <option key={revision.revisionId} value={revision.revisionId}>{revision.revisionId.slice(0, 12)} · {revision.reason}</option>)}</select></label>
          <button type="button" className="secondary-button" disabled={!fromRevision || !toRevision} onClick={() => void compare()}><GitCompare size={16} /> Compare semantically</button>
          {comparison ? <div className="semantic-comparison">{comparison.groups.map((group) => <div key={group.category}><strong>{group.category}</strong><span>{group.disposition}</span><small>{group.changedIdentities.join(', ') || 'No semantic change'}</small></div>)}</div> : null}
        </aside>
      </div>
      <div className="message-line"><History size={15} /> {message}</div>
    </section>
  );
}
