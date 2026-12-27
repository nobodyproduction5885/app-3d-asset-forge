import { useEffect, useRef, useState } from 'react';
import { Archive, Copy, Plus, Save, Trash2 } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { LazyContent } from '../components/LazyContent';
const loadCollectionPreview = () => import('../components/CollectionPreview').then(module => ({ default: module.CollectionPreview }));
import { useAppState } from '../state/AppState';
import { CollectionOperationGuard, createOutpostStarter, refreshCollectionBuildability, resolveCollectionMember, type CollectionMember, type CollectionSource } from '../core/collections';
import { productionSelectionForRepresentative, productionSelectionKey } from '../core/productionSelection';
import type { ProductionAssetState, ProductionSelection, QualityProfile } from '../types';
import type { CollectionMemberResult } from '../workspace/collectionBuild';
import type { createCollectionArchive } from '../core/collectionArchive';
import { createCollectionImportPlan, type CollectionEngineSnapshot, type CollectionImportPlan } from '../core/collectionImportPlan';
import { downloadBlob, downloadJson } from '../core/download';
import { resolveRenderProfile } from '../core/presentation';

function selectionOptions(archetype: string): ProductionSelection[] {
  const representatives = archetype === 'axe' ? ['bound-stone-new', 'bound-stone-used', 'bound-stone-weathered', 'forged-iron-new', 'forged-iron-used', 'forged-iron-weathered', 'forged-steel-new', 'forged-steel-used', 'forged-steel-weathered'] : archetype === 'foundation' ? ['modular-foundation'] : archetype === 'wall' ? ['straight', 'supported-wall', 'corner-assembly'] : ['signal-beacon'];
  const states: ProductionAssetState[] = ['foundation', 'wall'].includes(archetype) ? ['complete', 'construction-frame', 'damaged'] : ['complete'];
  // This finite menu does not build combinations. Only checked rows become requests (maximum eight).
  return representatives.flatMap((representative) => states.map((state) => productionSelectionForRepresentative(archetype, representative, state)));
}

export function CollectionsPage() {
  const { state, actions, workspace } = useAppState();
  const collections = state.collections ?? [];
  const [selectedId, setSelectedId] = useState(collections[0]?.id ?? '');
  const source = collections.find((entry) => entry.id === selectedId) ?? collections[0];
  const [message, setMessage] = useState('Choose exact members, review them together, then save and build a native collection.');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<CollectionMemberResult[]>([]);
  const [delivery, setDelivery] = useState<Awaited<ReturnType<typeof createCollectionArchive>>>();
  const [plan, setPlan] = useState<CollectionImportPlan>();
  const [inspection, setInspection] = useState<CollectionEngineSnapshot>();
  const [addFamilyId, setAddFamilyId] = useState('');
  const current = useRef('');
  const guard = useRef<CollectionOperationGuard | undefined>(undefined);
  const identity = JSON.stringify({ session: workspace.status.sessionId, source, families: state.families });
  useEffect(() => { current.current = identity; }, [identity]);
  useEffect(() => () => guard.current?.cancel(), []);
  const writable = workspace.status.access === 'writer';
  const supportedFamilies = state.families.filter((family) => ['axe', 'foundation', 'wall', 'beacon'].includes(family.spec.family.classification.archetype));

  const saveSource = (next: CollectionSource) => {
    guard.current?.cancel(); setDelivery(undefined); setPlan(undefined); setInspection(undefined); setResults([]);
    actions.setCollections(collections.map((entry) => entry.id === next.id ? refreshCollectionBuildability(next, state.families) : entry));
  };
  const patchMember = (id: string, patch: Partial<CollectionMember>) => { if (source) saveSource({ ...source, members: source.members.map((member) => member.id === id ? { ...member, ...patch } : member) }); };
  const run = async () => {
    if (!source) return;
    setBusy(true); setDelivery(undefined); setPlan(undefined); setResults([]);
    const operation = new CollectionOperationGuard(() => current.current); guard.current = operation;
    let evidence: InstanceType<typeof import('../core/browserEvidence')['BrowserVisualEvidenceProvider']> | undefined;
    let board: InstanceType<typeof import('../core/browserFamilyBoard')['BrowserFamilyBoardRenderer']> | undefined;
    try {
      const [{ BrowserVisualEvidenceProvider, probeBrowserRenderEnvironment }, { BrowserFamilyBoardRenderer }, { buildCollection }, { createCollectionArchive }] = await Promise.all([import('../core/browserEvidence'), import('../core/browserFamilyBoard'), import('../workspace/collectionBuild'), import('../core/collectionArchive')]);
      operation.assertCurrent(); evidence = new BrowserVisualEvidenceProvider(); board = new BrowserFamilyBoardRenderer();
      const build = await buildCollection(state, source, { controller: workspace.controller, evidenceProvider: evidence, boardRenderer: board, renderFingerprint: async (archetype) => (await probeBrowserRenderEnvironment(resolveRenderProfile(archetype))).fingerprint, guard: operation, onProgress: (members, progress) => { operation.assertCurrent(); setResults(members); setMessage(progress); } });
      operation.assertCurrent();
      if (!build.complete) { setMessage('Collection incomplete. Resolve every failed or blocked member before delivery.'); return; }
      const { renderCollectionDeliveryPreview } = await import('../core/collectionPreview');
      operation.assertCurrent();
      const preview = await renderCollectionDeliveryPreview(build, () => operation.assertCurrent());
      const archive = await createCollectionArchive(build, preview, 'final-glb-coordinated-scene');
      operation.assertCurrent(); setDelivery(archive);
      const engine = source.members.every((member) => member.targetProfile === 'unity-hdrp-realtime') ? 'unity-6000.5-hdrp' : 'unreal-5.3';
      const snapshot = inspection ?? { schemaVersion: '1.0', engine, collectionId: source.id, dirty: false, members: [], occupiedSlots: [] };
      const nextPlan = await createCollectionImportPlan(archive.manifest, snapshot);
      operation.assertCurrent(); setPlan(nextPlan);
      setMessage(`Complete: ${build.members.length} exact family packages. Archive reopened and verified. SHA-256 ${archive.sha256}`);
    } catch (failure) { if (current.current === identity) setMessage(failure instanceof Error ? failure.message : String(failure)); }
    finally { evidence?.dispose(); board?.dispose(); if (guard.current === operation) guard.current = undefined; setBusy(false); }
  };
  return <section>
    <PageHeader title="Collections" description="Choose exact family directions and production states, preview their scale together, and deliver one verified collection." actions={<button className="primary-button" disabled={!writable || busy} onClick={() => { try { const id = collections.some((entry) => entry.id === 'outpost-starter') ? `outpost-${crypto.randomUUID().slice(0, 8)}` : 'outpost-starter'; const next = createOutpostStarter(state, id); actions.setCollections([...collections, next]); setSelectedId(id); setDelivery(undefined); setPlan(undefined); setInspection(undefined); } catch (failure) { setMessage(String(failure)); } }}><Plus size={16} />New Outpost Starter</button>} />
    <p role="status" className="collection-message">{message}</p>
    <div className="collections-layout"><aside className="panel collection-list"><h2>Saved collections</h2>{collections.length ? collections.map((entry) => <button className={source?.id === entry.id ? 'primary-button' : 'ghost-button'} key={entry.id} onClick={() => { guard.current?.cancel(); setSelectedId(entry.id); setDelivery(undefined); setPlan(undefined); setInspection(undefined); setResults([]); }}>{entry.name}<small>{entry.members.length} members · Reopen</small></button>) : <p>Create Outpost Starter to begin with the four existing production families.</p>}</aside>
      {source ? <div className="collection-workflow"><div className="panel collection-editor"><div className="inline-actions"><button className="ghost-button" disabled={!writable || busy} onClick={() => void workspace.controller.saveNow(state, 'explicit-save').then(() => setMessage('Collection source saved through the workspace backend.')).catch((error) => setMessage(String(error)))}><Save size={15} />Save collection</button><button className="ghost-button" disabled={!writable || busy} onClick={() => { const id = `collection-${crypto.randomUUID().slice(0, 8)}`; actions.setCollections([...collections, { ...structuredClone(source), id, slug: id, name: `${source.name} copy` }]); setSelectedId(id); setDelivery(undefined); setPlan(undefined); setInspection(undefined); }}><Copy size={15} />Duplicate</button><button className="danger-button" disabled={!writable || busy} onClick={() => { actions.setCollections(collections.filter((entry) => entry.id !== source.id)); setSelectedId(''); setDelivery(undefined); setPlan(undefined); setInspection(undefined); }}><Trash2 size={15} />Delete collection</button></div>
        <label className="form-field"><span>Name</span><input aria-label="Collection name" value={source.name} maxLength={120} disabled={!writable || busy} onChange={(event) => { if (event.target.value.trim()) saveSource({ ...source, name: event.target.value }); }} /></label><label className="form-field"><span>Description</span><textarea aria-label="Collection description" value={source.description} maxLength={2048} disabled={!writable || busy} onChange={(event) => saveSource({ ...source, description: event.target.value })} /></label>
        <LazyContent load={loadCollectionPreview} label="collection preview" componentProps={{ source, families: state.families }} />
        {source.members.map((member, index) => { const resolved = resolveCollectionMember(member, state.families); const family = state.families.find((entry) => entry.id === member.familyId); return <fieldset className="collection-member" key={member.id} disabled={!writable || busy}><legend>{index + 1}. {family?.spec.family.displayName ?? member.familyId}</legend><p><strong>{resolved.status.state}</strong> · {resolved.status.reason}</p><div className="collection-fields"><label className="form-field"><span>Family</span><select aria-label={`Family for ${member.id}`} value={member.familyId} onChange={(event) => { const next = supportedFamilies.find((entry) => entry.id === event.target.value)!; patchMember(member.id, { familyId: next.id, candidateId: next.selectedCandidateId ?? next.candidates[0]?.id ?? 'missing', selections: [] }); }}>{supportedFamilies.map((entry) => <option value={entry.id} key={entry.id}>{entry.spec.family.displayName} · {entry.id}</option>)}</select></label><label className="form-field"><span>Exact candidate</span><select aria-label={`Exact candidate for ${member.id}`} value={member.candidateId} onChange={(event) => patchMember(member.id, { candidateId: event.target.value })}>{!family?.candidates.some((entry) => entry.id === member.candidateId) ? <option value={member.candidateId}>Missing: {member.candidateId}</option> : null}{family?.candidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name} · {candidate.id}</option>)}</select></label><label className="form-field"><span>Target profile</span><select aria-label={`Target profile for ${member.id}`} value={member.targetProfile} onChange={(event) => patchMember(member.id, { targetProfile: event.target.value })}>{['unreal-realtime', 'unity-hdrp-realtime', 'engine-neutral-glb'].map((target) => <option key={target}>{target}</option>)}</select></label><label className="form-field"><span>Quality</span><select aria-label={`Quality for ${member.id}`} value={member.quality} onChange={(event) => patchMember(member.id, { quality: event.target.value as QualityProfile })}><option>game-ready</option><option>project-ready</option></select></label></div>
          <div className="collection-selections" aria-label={`Selections for ${member.id}`}>{family ? selectionOptions(family.spec.family.classification.archetype).map((selection) => { const key = productionSelectionKey(selection); const checked = member.selections.some((entry) => productionSelectionKey(entry) === key); return <label key={key}><input type="checkbox" checked={checked} disabled={!checked && member.selections.length >= 8} onChange={() => patchMember(member.id, { selections: checked ? member.selections.filter((entry) => productionSelectionKey(entry) !== key) : [...member.selections, selection] })} />{key}</label>; }) : null}</div>
          <div className="collection-fields">{(['X', 'Y', 'Z'] as const).map((axis, axisIndex) => <label className="form-field" key={axis}><span>{axis} position (meters)</span><input type="number" min={-1000} max={1000} step={0.25} value={member.presentation.positionMeters[axisIndex]} onChange={(event) => { const value = Number(event.target.value); if (Number.isFinite(value) && Math.abs(value) <= 1000) { const positionMeters = [...member.presentation.positionMeters] as [number, number, number]; positionMeters[axisIndex] = value; patchMember(member.id, { presentation: { ...member.presentation, positionMeters } }); } }} /></label>)}</div><button className="danger-button" onClick={() => saveSource({ ...source, members: source.members.filter((entry) => entry.id !== member.id) })}>Remove member</button></fieldset>; })}
        <div className="inline-actions"><select aria-label="Family to add" value={addFamilyId} onChange={(event) => setAddFamilyId(event.target.value)}><option value="">Choose family to add</option>{supportedFamilies.map((family) => <option key={family.id} value={family.id}>{family.spec.family.displayName}</option>)}</select><button className="ghost-button" disabled={!writable || busy || !addFamilyId || source.members.length >= 16} onClick={() => { const family = supportedFamilies.find((entry) => entry.id === addFamilyId)!; saveSource({ ...source, members: [...source.members, { id: `member-${crypto.randomUUID().slice(0, 8)}`, familyId: family.id, candidateId: family.selectedCandidateId ?? family.candidates[0]?.id ?? 'missing', selections: [], targetProfile: 'unreal-realtime', quality: 'game-ready', buildability: { state: 'missing-selection', reason: 'Choose an explicit production selection.' }, presentation: { positionMeters: [0, 0, 0], yawDegrees: 0 } }] }); }}>Add member</button></div></div>
        <div className="panel collection-editor"><h2>Build and delivery</h2><p>{workspace.status.backendKind === 'native' ? 'Every member resolves through native production cache and immutable build records.' : 'Open or migrate to a native workspace to build a collection delivery. Browser recovery preserves editing only.'}</p><button className="primary-button" disabled={!writable || busy || workspace.status.backendKind !== 'native' || !source.members.length} onClick={() => void run()}><Archive size={16} />{busy ? 'Building collection…' : 'Build collection'}</button>{busy ? <button className="ghost-button" onClick={() => guard.current?.cancel()}>Cancel</button> : null}
        {results.map((result) => <p key={result.member.id}><strong>{result.member.id}: {result.disposition}</strong> · {result.reason}</p>)}{delivery ? <div><p>Delivery {delivery.manifest.deliveryId}</p><button className="primary-button" onClick={() => downloadBlob(new Blob([delivery.bytes.slice().buffer as ArrayBuffer], { type: 'application/zip' }), `${source.slug}.forgecollection.zip`)}>Download verified collection</button><h3>Engine action preview</h3><p>{inspection ? 'Based on the supplied engine inspection. The adapter rechecks before mutation.' : 'Preview assumes an empty disposable fixture. Import an engine inspection for existing placements.'}</p><label className="form-field"><span>Engine inspection JSON</span><input type="file" accept="application/json,.json" onChange={(event) => { const file = event.target.files?.[0]; if (file) { const fileGuard = new CollectionOperationGuard(() => current.current); void file.text().then(async (text) => { fileGuard.assertCurrent(); const snapshot = JSON.parse(text) as CollectionEngineSnapshot; const nextPlan = await createCollectionImportPlan(delivery.manifest, snapshot); fileGuard.assertCurrent(); setInspection(snapshot); setPlan(nextPlan); }).catch((error) => setMessage(String(error))); } }} /></label>{plan ? <><ul>{plan.actions.map((action) => <li key={action.memberId}><strong>{action.memberId}: {action.action}</strong> — {action.reason}</li>)}</ul><button className="ghost-button" onClick={() => downloadJson(plan, `${source.slug}.import-plan.json`)}>Download import plan</button><p>Use the repository collection adapter in the disposable engine fixture to verify, import and place this plan.</p></> : null}</div> : null}</div>
      </div> : null}</div>
  </section>;
}
