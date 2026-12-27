import { Database, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { useAppState } from '../state/AppState';
import type { CachePrunePreview, CacheStats } from '../workspace/backend';

export function CachePage() {
  const { workspace } = useAppState();
  const [stats, setStats] = useState<CacheStats>();
  const [preview, setPreview] = useState<CachePrunePreview>();
  const [limitMiB, setLimitMiB] = useState(2048);
  const [message, setMessage] = useState('Cache hits are reused only after key, schema, byte-hash, target, quality, version, and environment verification.');
  const mutable = workspace.status.access === 'writer' && !workspace.status.recoveryRequired;
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (workspace.status.backendKind !== 'native') return;
    setStats(await workspace.controller.cacheStats());
  }, [workspace.controller, workspace.status.backendKind]);
  useEffect(() => {
    if (workspace.status.backendKind !== 'native') return;
    let active = true;
    workspace.controller.cacheStats().then((result) => { if (active) setStats(result); }).catch((error) => { if (active) setMessage(String(error)); });
    return () => { active = false; };
  }, [workspace.controller, workspace.status.backendKind]);

  if (workspace.status.backendKind !== 'native') return <section><PageHeader title="Build cache" description="Native content-addressed caching is unavailable in Browser Recovery / Sandbox." /><div className="panel empty-state"><Database size={34} /><h2>No native cache</h2><p>The browser workflow never claims native cache durability or repair.</p></div></section>;

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    try { await operation(); await refresh(); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Cache operation failed.'); }
    finally { setBusy(false); }
  };

  return (
    <section>
      <PageHeader title="Build cache" description="Verified content-addressed artifacts, deterministic LRU previews, measured pruning, and cache-owned quarantine repair." actions={<button type="button" className="secondary-button" disabled={busy || !mutable} onClick={() => void run(async () => { const result = await workspace.controller.cacheVerifyRepair(); setMessage(`Repair verified ${result.verified.length}, quarantined ${result.quarantined.length}, and indexed ${result.indexedOrphans.length} orphan(s).`); })}><ShieldCheck size={16} /> Verify & repair</button>} />
      <div className="cache-stats panel">
        <div><strong>{stats?.entryCount ?? 0}</strong><span>entries</span></div><div><strong>{((stats?.totalBytes ?? 0) / 1048576).toFixed(2)} MiB</strong><span>payload bytes</span></div><div><strong>{stats?.verifiedCount ?? 0}</strong><span>verified</span></div><div><strong>{stats?.staleCount ?? 0}</strong><span>stale</span></div><div><strong>{stats?.corruptCount ?? 0}</strong><span>corrupt</span></div><div><strong>{stats?.orphanCount ?? 0}</strong><span>orphan</span></div>
      </div>
      <div className="cache-layout">
        <div className="panel">
          <div className="panel-heading"><div><span>Bounded policy</span><strong>Deterministic LRU</strong></div><Database size={17} /></div>
          <label className="form-field"><span>Limit (MiB)</span><input type="number" min="0" step="1" value={limitMiB} onChange={(event) => setLimitMiB(Number(event.target.value))} /></label>
          <div className="inline-actions"><button type="button" className="secondary-button" disabled={busy || !mutable} onClick={() => void run(async () => { const result = await workspace.controller.cachePrunePreview(Math.max(0, limitMiB) * 1048576); setPreview(result); setMessage(`Dry run selected ${result.entries.length} entries and ${result.expectedReclaimedBytes} expected bytes.`); })}><RefreshCw size={15} /> Dry-run prune</button><button type="button" className="secondary-button" disabled={busy || !mutable} onClick={() => void run(async () => { const result = await workspace.controller.cachePrunePreview(0); setPreview(result); setMessage(`Clear-cache preview selected ${result.entries.length} entries and ${result.expectedReclaimedBytes} expected bytes. Apply remains an explicit second step.`); })}><Trash2 size={15} /> Clear cache preview</button><button type="button" className="danger-button" disabled={busy || !mutable || !preview} onClick={() => preview && void run(async () => { const result = await workspace.controller.cachePruneApply(preview.previewId); setPreview(undefined); setMessage(`Removed ${result.removedKeys.length} entries; measured ${result.actualReclaimedBytes} reclaimed bytes.`); })}><Trash2 size={15} /> Apply exact preview</button></div>
        </div>
        <div className="panel">
          <div className="panel-heading"><div><span>Preview</span><strong>{preview ? `${preview.entries.length} entries` : 'No pending deletion'}</strong></div><Trash2 size={17} /></div>
          {preview?.entries.map((entry) => <div className="cache-entry" key={entry.keyHash}><strong>{entry.keyHash.slice(0, 12)}</strong><span>{entry.artifactKind}</span><small>{entry.byteSize} bytes · {entry.reason} · {entry.lastAccessedAt}</small></div>) ?? <p>Create a dry-run preview before deletion. Applying an expired or changed preview fails closed.</p>}
        </div>
      </div>
      <div className="message-line"><Database size={15} /> {message}</div>
    </section>
  );
}
