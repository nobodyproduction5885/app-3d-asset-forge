import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Filter,
  FolderInput,
  GitBranch,
  Search,
  Upload,
  X
} from 'lucide-react';
import { useDeferredValue, useMemo, useRef, useState } from 'react';
import type {
  AppPage,
  CatalogFacetKind,
  CatalogGeneratorCapability,
  CatalogMappingDisposition,
  CatalogPhysicalMapping,
  CatalogPhysicalRelationship,
  CatalogSourceRecord,
  CatalogSourceRole,
  NormalizedDomain
} from '../types';
import { PageHeader } from '../components/PageHeader';
import { StatusPill } from '../components/StatusPill';
import {
  catalogMappingLedgerExport,
  activeCatalogMappings,
  catalogSourceReferenceExport,
  CatalogImportGate,
  latestCatalogDisposition,
  parseCatalogSnapshot,
  recordCatalogDecision,
  recordCatalogDecisions,
  reviseCatalogMapping,
  selectCatalogTemplate,
  summarizeCatalogIntake,
  type CatalogSnapshotInput
} from '../core/catalogIntake';
import { materializeAcceptedCatalogMapping } from '../core/catalogMapping';
import { downloadJson } from '../core/download';
import { useAppState } from '../state/AppState';

const PAGE_SIZE = 50;
const relationshipOptions: CatalogPhysicalRelationship[] = [
  'canonical-family',
  'child-family',
  'structural-direction',
  'construction-material-variant',
  'condition-damage-state',
  'assembly-component',
  'project-only-alias-binding',
  'no-physical-asset',
  'unresolved'
];
const referenceExample = JSON.stringify({
  authority: 'local-files',
  repository: 'local-user-source',
  branch: 'local',
  commitSha: null,
  treeSha: null
}, null, 2);

function roleForFile(name: string): CatalogSourceRole {
  const lower = name.toLowerCase();
  if (lower === 'assetcatalog.md') return 'primary-catalog';
  if (lower === 'assets.md') return 'secondary-hints';
  if (lower.includes('asset_pipeline')) return 'pipeline-reference';
  if (lower.includes('naming')) return 'naming-reference';
  if (lower === 'iconcatalog.md') return 'icon-catalog';
  if (lower.endsWith('.py')) return 'parser-reference';
  return 'secondary-hints';
}

function basename(path: string): string {
  return path.replace(/\\/g, '/').split('/').at(-1)?.toLowerCase() ?? '';
}

async function snapshotInputFromFiles(files: File[], referenceText: string): Promise<CatalogSnapshotInput> {
  const parsed = JSON.parse(referenceText) as Record<string, unknown>;
  const authority = parsed.authority === 'git-object' ? 'git-object' : 'local-files';
  const repository = typeof parsed.repository === 'string' ? parsed.repository : 'local-user-source';
  const branch = typeof parsed.branch === 'string' ? parsed.branch : 'local';
  const commitSha = typeof parsed.commitSha === 'string' ? parsed.commitSha : null;
  const treeSha = typeof parsed.treeSha === 'string' ? parsed.treeSha : null;
  const references = Array.isArray(parsed.documents) ? parsed.documents : [];
  const documents = await Promise.all(files.map(async (file) => {
    const match = references.find((value) => {
      if (!value || typeof value !== 'object') return false;
      const path = (value as Record<string, unknown>).path;
      return typeof path === 'string' && basename(path) === file.name.toLowerCase();
    }) as Record<string, unknown> | undefined;
    const path = typeof match?.path === 'string' ? match.path : file.name;
    const role = typeof match?.role === 'string' ? match.role as CatalogSourceRole : roleForFile(file.name);
    const gitBlobSha = typeof match?.gitBlobSha === 'string' ? match.gitBlobSha : null;
    return { path, role, gitBlobSha, text: await file.text() };
  }));
  return { authority, repository, branch, commitSha, treeSha, documents };
}

function toneForDisposition(disposition: CatalogMappingDisposition): 'success' | 'warning' | 'neutral' | 'danger' | 'accent' {
  if (disposition === 'accepted') return 'success';
  if (disposition === 'rejected' || disposition === 'excluded') return 'danger';
  if (disposition === 'deferred' || disposition === 'unresolved') return 'warning';
  if (disposition === 'superseded') return 'neutral';
  return 'accent';
}

function latestPhysicalCapability(
  mapping: CatalogPhysicalMapping | undefined,
  facets: ReturnType<typeof useAppState>['state']['catalogIntake']['facets'],
  capabilities: ReturnType<typeof useAppState>['state']['catalogIntake']['capabilities']
) {
  if (!mapping) return undefined;
  const facetIds = new Set(mapping.facetIds);
  const physical = facets.find((facet) => facetIds.has(facet.id) && facet.kind === 'generate-3d');
  return physical ? capabilities.find((capability) => capability.facetId === physical.id) : undefined;
}

function currentProposalId(intake: Parameters<typeof reviseCatalogMapping>[0], id: string): string {
  let current = id;
  const visited = new Set<string>();
  while (!visited.has(current)) {
    visited.add(current);
    const successors = intake.mappings.filter((mapping) => mapping.supersedesMappingId === current);
    if (successors.length > 1) throw new Error('Ambiguous proposal history; select the exact active proposal.');
    if (!successors[0]) return current;
    current = successors[0].id;
  }
  throw new Error('Cyclic proposal history.');
}

export function CatalogPage({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const { state, actions } = useAppState();
  const intake = state.catalogIntake;
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [section, setSection] = useState('all');
  const [domain, setDomain] = useState<'all' | NormalizedDomain>('all');
  const [facet, setFacet] = useState<'all' | CatalogFacetKind>('all');
  const [capability, setCapability] = useState<'all' | CatalogGeneratorCapability>('all');
  const [disposition, setDisposition] = useState<'all' | CatalogMappingDisposition>('all');
  const [confidence, setConfidence] = useState<'all' | CatalogSourceRecord['confidence']>('all');
  const [flag, setFlag] = useState('all');
  const [page, setPage] = useState(0);
  const [expandedRecordId, setExpandedRecordId] = useState<string | null>(null);
  const [historicalProposalId, setHistoricalProposalId] = useState('');
  const [selectedMappingIds, setSelectedMappingIds] = useState<Set<string>>(() => new Set());
  const [showImporter, setShowImporter] = useState(false);
  const [referenceText, setReferenceText] = useState(referenceExample);
  const [message, setMessage] = useState('Import local source files or a pinned source-reference manifest to begin review.');
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importButtonRef = useRef<HTMLButtonElement>(null);
  const importGate = useRef(new CatalogImportGate());

  const summary = useMemo(() => summarizeCatalogIntake(intake), [intake]);
  const historicalMappings = useMemo(() => {
    const priorIds = new Set(intake.mappings.map((mapping) => mapping.supersedesMappingId));
    return intake.mappings.filter((mapping) => mapping.snapshotId !== intake.activeSnapshotId || priorIds.has(mapping.id));
  }, [intake.activeSnapshotId, intake.mappings]);
  const historicalProposal = historicalMappings.find((mapping) => mapping.id === historicalProposalId) ?? historicalMappings[0];
  const activeSnapshot = intake.snapshots.find((snapshot) => snapshot.snapshotId === intake.activeSnapshotId);
  const activeRecords = useMemo(
    () => intake.records.filter((record) => record.snapshotId === intake.activeSnapshotId && record.presence === 'current'),
    [intake.activeSnapshotId, intake.records]
  );
  const facetsByRecord = useMemo(() => {
    const result = new Map<string, typeof intake.facets>();
    for (const item of intake.facets) result.set(item.recordId, [...(result.get(item.recordId) ?? []), item]);
    return result;
  }, [intake]);
  const mappingsByRecord = useMemo(() => {
    const result = new Map<string, CatalogPhysicalMapping[]>();
    for (const mapping of activeCatalogMappings(intake)) {
      if (mapping.snapshotId !== intake.activeSnapshotId) continue;
      for (const recordId of mapping.recordIds) result.set(recordId, [...(result.get(recordId) ?? []), mapping]);
    }
    for (const mappings of result.values()) mappings.sort((left, right) => left.id.localeCompare(right.id));
    return result;
  }, [intake]);
  const dispositionByMapping = useMemo(() => {
    const result = new Map<string, CatalogMappingDisposition>();
    for (const mapping of intake.mappings) result.set(mapping.id, latestCatalogDisposition(intake, mapping.id));
    return result;
  }, [intake]);
  const options = useMemo(() => ({
    sections: [...new Set(activeRecords.map((record) => record.location.section))].sort(),
    domains: [...new Set(activeRecords.map((record) => record.normalizedDomain))].sort(),
    facets: [...new Set(intake.facets.filter((item) => activeRecords.some((record) => record.id === item.recordId)).map((item) => item.kind))].sort(),
    capabilities: [...new Set(intake.capabilities.map((item) => item.state))].sort(),
    flags: [...new Set(activeRecords.flatMap((record) => record.flags))].sort()
  }), [activeRecords, intake.capabilities, intake.facets]);

  const filtered = useMemo(() => {
    const normalizedQuery = deferredQuery.trim().toLowerCase();
    return activeRecords.filter((record) => {
      const recordFacets = facetsByRecord.get(record.id) ?? [];
      const mappings = mappingsByRecord.get(record.id) ?? [];
      const recordCapabilities = recordFacets.map((item) => intake.capabilities.find((candidate) => candidate.facetId === item.id)).filter(Boolean);
      if (section !== 'all' && record.location.section !== section) return false;
      if (domain !== 'all' && record.normalizedDomain !== domain) return false;
      if (facet !== 'all' && !recordFacets.some((item) => item.kind === facet)) return false;
      if (capability !== 'all' && !recordCapabilities.some((item) => item?.state === capability)) return false;
      if (disposition !== 'all' && !mappings.some((mapping) => dispositionByMapping.get(mapping.id) === disposition)) return false;
      if (confidence !== 'all' && record.confidence !== confidence) return false;
      if (flag !== 'all' && !record.flags.includes(flag)) return false;
      if (!normalizedQuery) return true;
      return [
        record.sourceKey,
        record.displayName,
        record.location.section,
        record.location.subsection,
        record.normalizedDomain,
        ...record.flags,
        ...Object.values(record.rawFields)
      ].filter(Boolean).join(' ').toLowerCase().includes(normalizedQuery);
    });
  }, [activeRecords, capability, confidence, deferredQuery, disposition, dispositionByMapping, domain, facet, facetsByRecord, flag, intake.capabilities, mappingsByRecord, section]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const visible = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const latestParse = intake.parseResults.find((result) => result.snapshotId === intake.activeSnapshotId);
  const latestDiff = intake.diffs.at(-1);
  const currentLedger = intake.ledgers.find((ledger) => ledger.snapshotId === intake.activeSnapshotId);

  const updateFilter = (setter: (value: never) => void, value: string) => {
    setter(value as never);
    setPage(0);
  };

  const runImport = async () => {
    const files = [...(fileInputRef.current?.files ?? [])];
    if (files.length === 0) {
      setMessage('Choose one or more bounded source files first.');
      return;
    }
    const sequence = importGate.current.begin();
    setBusy(true);
    setMessage('Parsing source evidence and building deterministic mappings…');
    try {
      const input = await snapshotInputFromFiles(files, referenceText);
      const next = await parseCatalogSnapshot(input, intake);
      if (!importGate.current.isCurrent(sequence)) return;
      const sameSnapshot = next.activeSnapshotId === intake.activeSnapshotId;
      actions.replaceCatalogIntake(next, intake.activeSnapshotId ? 'source-snapshot-reconciled' : 'source-snapshot-imported');
      setShowImporter(false);
      setMessage(sameSnapshot
        ? 'The exact snapshot is already present; import was a semantic no-op.'
        : 'Imported ' + next.parseResults.at(-1)?.recordCount + ' records and ' + next.parseResults.at(-1)?.facetCount + ' atomic facets.');
    } catch (error) {
      if (importGate.current.isCurrent(sequence)) setMessage(error instanceof Error ? error.message : 'Catalog import failed.');
    } finally {
      if (importGate.current.isCurrent(sequence)) setBusy(false);
    }
  };

  const closeImporter = () => {
    importGate.current.cancel();
    setShowImporter(false);
    setBusy(false);
    requestAnimationFrame(() => importButtonRef.current?.focus());
  };

  const reviewMapping = async (
    mappingId: string,
    nextDisposition: Extract<CatalogMappingDisposition, 'accepted' | 'rejected' | 'deferred' | 'superseded'>
  ) => {
    try {
      const reason = nextDisposition === 'accepted'
        ? 'mapping-accepted'
        : nextDisposition === 'rejected'
          ? 'mapping-rejected'
          : nextDisposition === 'superseded' ? 'mapping-superseded' : 'mapping-deferred';
      await actions.updateCatalogIntake((current) => recordCatalogDecision(current, mappingId, nextDisposition, 'Explicit Catalog Intake review.'), reason);
      setMessage('Recorded ' + nextDisposition + ' as an immutable mapping decision.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Mapping review failed.');
    }
  };

  const reviseMapping = async (
    mappingId: string,
    patch: Parameters<typeof reviseCatalogMapping>[2]
  ) => {
    try {
      await actions.updateCatalogIntake((current) => reviseCatalogMapping(current, currentProposalId(current, mappingId), patch), 'mapping-proposal-revised');
      setMessage('Updated the reviewable mapping proposal. Acceptance remains an independent decision.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Mapping proposal update failed.');
    }
  };

  const chooseTemplate = async (mappingId: string, templateId: string) => {
    if (!templateId) return;
    try {
      await actions.updateCatalogIntake((current) => selectCatalogTemplate(current, currentProposalId(current, mappingId), templateId), 'mapping-template-selected');
      setMessage('Selected exact generator template ' + templateId + '. Mapping acceptance remains an independent review.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Template selection failed.');
    }
  };

  const applyBulkDefer = async () => {
    try {
      const ids = [...selectedMappingIds];
      await actions.updateCatalogIntake((current) => recordCatalogDecisions(current, ids, 'deferred', 'Bounded bulk review: defer for later evidence.'), 'bulk-review-applied');
      setSelectedMappingIds(new Set());
      setMessage('Deferred ' + ids.length + ' mappings in one coalesced review checkpoint.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Bulk review failed.');
    }
  };

  const materialize = (mappingId: string) => {
    try {
      const result = materializeAcceptedCatalogMapping(intake, mappingId, state.families);
      const existing = result.existingFamilyId ? state.families.find((family) => family.id === result.existingFamilyId) : undefined;
      if (existing) {
        const spec = structuredClone(existing.spec);
        for (const binding of result.spec.projectBindings) {
          const target = spec.projectBindings.find((candidate) => candidate.projectId === binding.projectId);
          if (target) {
            target.externalAssetIds = [...new Set([...target.externalAssetIds, ...binding.externalAssetIds])].sort();
            target.notes = [target.notes, binding.notes].filter(Boolean).join(' ');
          } else spec.projectBindings.push(binding);
        }
        spec.updatedAt = new Date().toISOString();
        actions.updateSpec(existing.id, spec, 'accepted-mapping-materialized');
        actions.setActiveFamily(existing.id);
      } else actions.addFamily(result.spec, undefined, 'accepted-mapping-materialized');
      setMessage('Materialized the accepted mapping through explicit template ' + result.templateId + '.');
      onNavigate('studio');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Family materialization was blocked.');
    }
  };

  return (
    <section>
      <PageHeader
        title="Catalog intake"
        description="Review pinned source evidence, atomic work facets, capability, physical relationships, and immutable mapping decisions independently."
        actions={<button ref={importButtonRef} type="button" className="primary-button" onClick={() => setShowImporter(true)}><Upload size={16} /> Import source snapshot</button>}
      />

      <div className="catalog-source-card panel">
        <div>
          <span>Active source snapshot</span>
          <strong>{activeSnapshot ? activeSnapshot.repository + ' @ ' + (activeSnapshot.commitSha?.slice(0, 12) ?? activeSnapshot.snapshotId.slice(0, 12)) : 'No v3 snapshot imported'}</strong>
          <span>{activeSnapshot ? 'Parser ' + activeSnapshot.parserVersion + ' · ' + activeSnapshot.authorityEvidence.byteVerification + ' · repository reference ' + activeSnapshot.authorityEvidence.repositoryAttestation : null}</span>
          <code>{activeSnapshot?.snapshotId ?? 'Legacy demo records are preserved separately until an explicit import.'}</code>
        </div>
        <div className="catalog-source-actions">
          <StatusPill tone={latestParse?.status === 'complete' ? 'success' : latestParse ? 'warning' : 'neutral'}>{latestParse?.status ?? 'not parsed'}</StatusPill>
          <button type="button" className="ghost-button" disabled={!activeSnapshot} onClick={() => downloadJson(catalogSourceReferenceExport(intake), 'catalog-source-references.json')}><Download size={14} /> Source refs</button>
          <button type="button" className="ghost-button" disabled={!activeSnapshot} onClick={() => downloadJson(catalogMappingLedgerExport(intake), 'catalog-mapping-ledgers.json')}><Download size={14} /> Mapping ledger</button>
        </div>
        {activeSnapshot ? <div className="catalog-documents" aria-label="Source document inventory">
          {activeSnapshot.documents.map((document) => <div key={document.documentId}><code>{document.path}</code><span>{document.role} · {document.byteLength.toLocaleString()} bytes · {(document.gitBlobSha ?? document.contentSha256).slice(0, 12)}</span></div>)}
        </div> : null}
      </div>

      <div className="summary-strip summary-strip--catalog">
        <div><FolderInput size={18} /><strong>{summary.records}</strong><span>Source records</span></div>
        <div><AlertTriangle size={18} /><strong>{summary.flagged}</strong><span>Flagged review</span></div>
        <div><Check size={18} /><strong>{summary.byDisposition.accepted ?? 0}</strong><span>Accepted mappings</span></div>
        <div><X size={18} /><strong>{summary.byCapability.unsupported ?? 0}</strong><span>Unsupported facets</span></div>
      </div>

      <div className="catalog-controls panel">
        <label className="search-field"><Search size={16} /><span className="sr-only">Search catalog</span><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="Search source evidence, IDs, sections, and flags" /></label>
        <label><Filter size={15} /><span className="sr-only">Section</span><select value={section} onChange={(event) => updateFilter(setSection, event.target.value)}><option value="all">All sections</option>{options.sections.map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span className="sr-only">Domain</span><select value={domain} onChange={(event) => updateFilter(setDomain, event.target.value)}><option value="all">All domains</option>{options.domains.map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span className="sr-only">Facet</span><select value={facet} onChange={(event) => updateFilter(setFacet, event.target.value)}><option value="all">All facets</option>{options.facets.map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span className="sr-only">Capability</span><select value={capability} onChange={(event) => updateFilter(setCapability, event.target.value)}><option value="all">All capabilities</option>{options.capabilities.map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span className="sr-only">Disposition</span><select value={disposition} onChange={(event) => updateFilter(setDisposition, event.target.value)}><option value="all">All dispositions</option>{['proposed', 'accepted', 'rejected', 'deferred', 'superseded'].map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span className="sr-only">Confidence</span><select value={confidence} onChange={(event) => updateFilter(setConfidence, event.target.value)}><option value="all">All confidence</option>{['high', 'medium', 'low'].map((value) => <option key={value}>{value}</option>)}</select></label>
        <label><span className="sr-only">Flag</span><select value={flag} onChange={(event) => updateFilter(setFlag, event.target.value)}><option value="all">All flags</option>{options.flags.map((value) => <option key={value}>{value}</option>)}</select></label>
        <span className="catalog-count">{query !== deferredQuery ? 'Filtering… ' : ''}Showing {visible.length} of {filtered.length}</span>
      </div>

      <div className="catalog-bulk-bar panel">
        <span>{selectedMappingIds.size} mappings selected</span>
        <button type="button" className="ghost-button" disabled={selectedMappingIds.size === 0} onClick={() => void applyBulkDefer()}>Defer selected</button>
      </div>

      <div className="catalog-table-wrap panel">
        <table className="catalog-table">
          <thead><tr><th scope="col">Select</th><th scope="col">Source record</th><th scope="col">Atomic facets</th><th scope="col">Physical mapping</th><th scope="col">Capability</th><th scope="col">Review</th></tr></thead>
          <tbody>
            {visible.map((record) => {
              const recordFacets = facetsByRecord.get(record.id) ?? [];
              const mappings = mappingsByRecord.get(record.id) ?? [];
              const expanded = expandedRecordId === record.id;
              return [
                <tr key={record.id} className="catalog-record-row">
                  <td><strong>{mappings.length}</strong><small> proposals</small></td>
                  <td>
                    <button type="button" className="catalog-identity-button" aria-expanded={expanded} onClick={() => setExpandedRecordId(expanded ? null : record.id)}>
                      <span><code>{record.sourceKey ?? 'NO SOURCE ID'}</code><strong>{record.displayName}</strong><small>{record.location.section} · line {record.location.lineStart}</small></span>
                      <ChevronDown size={14} />
                    </button>
                  </td>
                  <td><div className="catalog-flags">{recordFacets.map((item) => <StatusPill key={item.id} tone={item.kind === 'terrain-world' ? 'neutral' : 'accent'}>{item.kind}</StatusPill>)}</div></td>
                  <td colSpan={3}><div className="catalog-proposal-list">{mappings.length === 0 ? <strong>unresolved</strong> : mappings.map((mapping) => {
                    const mappingDisposition = dispositionByMapping.get(mapping.id) ?? 'proposed';
                    const physicalCapability = latestPhysicalCapability(mapping, intake.facets, intake.capabilities);
                    const readOnly = mappingDisposition === 'accepted';
                    const nonPhysical = ['no-physical-asset', 'project-only-alias-binding', 'unresolved'].includes(mapping.relationship);
                    return <article key={mapping.id} className={'catalog-proposal-card' + (nonPhysical ? ' catalog-proposal-card--nonphysical' : '')} data-mapping-id={mapping.id}>
                      <div className="catalog-proposal-heading">
                        <label><input aria-label={'Select proposal ' + mapping.id} type="checkbox" checked={selectedMappingIds.has(mapping.id)} onChange={(event) => setSelectedMappingIds((current) => {
                          const next = new Set(current);
                          if (event.target.checked) next.add(mapping.id); else next.delete(mapping.id);
                          return next;
                        })} /><code>{mapping.id.slice(0, 16)}</code></label>
                        <StatusPill tone={toneForDisposition(mappingDisposition)}>{mappingDisposition}</StatusPill>
                        {nonPhysical ? <StatusPill tone="neutral">non-physical</StatusPill> : null}
                      </div>
                      <div className="catalog-mapping-cell">
                        <select aria-label={'Physical relationship for proposal ' + mapping.id} value={mapping.relationship} disabled={readOnly} onChange={(event) => void reviseMapping(mapping.id, { relationship: event.target.value as CatalogPhysicalRelationship })}>{relationshipOptions.map((value) => <option key={value} value={value}>{value}</option>)}</select>
                        <code>{mapping.proposedFamilySlug ?? 'no physical family'}</code>
                      </div>
                      <div className="catalog-capability-cell">
                        <StatusPill tone={physicalCapability?.state === 'unsupported' ? 'danger' : physicalCapability ? 'warning' : 'neutral'}>{physicalCapability?.state ?? 'not-applicable'}</StatusPill>
                        {physicalCapability && physicalCapability.compatibleTemplateIds.length > 0 && !nonPhysical ? <select aria-label={'Generator template for proposal ' + mapping.id} value={mapping.selectedTemplateId ?? ''} disabled={readOnly} onChange={(event) => void chooseTemplate(mapping.id, event.target.value)}>
                          <option value="">Choose exact template</option>
                          {physicalCapability.compatibleTemplateIds.map((value) => <option key={value} value={value}>{value}</option>)}
                        </select> : null}
                      </div>
                      <div className="catalog-review-actions">
                        <button type="button" className="ghost-button" disabled={readOnly} onClick={() => void reviewMapping(mapping.id, 'accepted')}>Accept</button>
                        <button type="button" className="ghost-button" disabled={readOnly} onClick={() => void reviewMapping(mapping.id, 'rejected')}>Reject</button>
                        <button type="button" className="ghost-button" disabled={readOnly} onClick={() => void reviewMapping(mapping.id, 'deferred')}>Defer</button>
                        <button type="button" className="ghost-button" disabled={mappingDisposition === 'superseded'} onClick={() => void reviewMapping(mapping.id, 'superseded')}>Supersede</button>
                        <button type="button" className="primary-button primary-button--small" disabled={mapping.relationship !== 'canonical-family' || mappingDisposition !== 'accepted' || !mapping.selectedTemplateId} onClick={() => materialize(mapping.id)}>Create / map family</button>
                        {!nonPhysical && (mapping.relationship !== 'canonical-family' || !mapping.selectedTemplateId) ? <small>Planning-only; no supported materialization bound.</small> : null}
                      </div>
                    </article>;
                  })}</div></td>
                </tr>,
                expanded ? <tr key={record.id + '-detail'} className="catalog-detail-row"><td colSpan={6}>
                  <div className="catalog-record-detail">
                    <div><span>Source status</span><strong>{record.sourceStatus ?? 'not stated'}</strong></div>
                    <div><span>Proposal count</span><strong>{mappings.length}</strong></div>
                    <div><span>Row hash</span><code>{record.normalizedRowHash}</code></div>
                  </div>
                  <dl className="catalog-raw-fields">{Object.entries(record.rawFields).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value || 'empty'}</dd></div>)}</dl>
                  {mappings.map((mapping) => {
                    const readOnly = dispositionByMapping.get(mapping.id) === 'accepted';
                    return <div key={mapping.id} className="catalog-proposal-fields" data-mapping-id={mapping.id}>
                      <code>{mapping.id}</code>
                      <label><span>Family slug</span><input key={mapping.id + '-family-' + mapping.proposedFamilySlug} defaultValue={mapping.proposedFamilySlug ?? ''} disabled={readOnly} onBlur={(event) => void reviseMapping(mapping.id, { proposedFamilySlug: event.target.value || null })} /></label>
                      <label><span>Parent family slug</span><input key={mapping.id + '-parent-' + mapping.parentFamilySlug} defaultValue={mapping.parentFamilySlug ?? ''} disabled={readOnly} onBlur={(event) => void reviseMapping(mapping.id, { parentFamilySlug: event.target.value || null })} /></label>
                      <label><span>Variant / state key</span><input key={mapping.id + '-variant-' + mapping.variantKey} defaultValue={mapping.variantKey ?? ''} disabled={readOnly} onBlur={(event) => void reviseMapping(mapping.id, { variantKey: event.target.value || null })} /></label>
                      <label><span>Assembly component key</span><input key={mapping.id + '-component-' + mapping.componentKey} defaultValue={mapping.componentKey ?? ''} disabled={readOnly} onBlur={(event) => void reviseMapping(mapping.id, { componentKey: event.target.value || null })} /></label>
                    </div>;
                  })}
                  <div className="catalog-flags">{record.flags.map((value) => <StatusPill key={value} tone="warning">{value}</StatusPill>)}</div>
                </td></tr> : null
              ];
            })}
          </tbody>
        </table>
        {visible.length === 0 ? <div className="table-empty">No current source records match these filters.</div> : null}
      </div>
      <div className="catalog-pagination" aria-label="Catalog pagination">
        <button type="button" className="ghost-button" disabled={safePage === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}><ChevronLeft size={14} /> Previous</button>
        <span>Page {safePage + 1} of {pageCount}</span>
        <button type="button" className="ghost-button" disabled={safePage + 1 >= pageCount} onClick={() => setPage((value) => Math.min(pageCount - 1, value + 1))}>Next <ChevronRight size={14} /></button>
      </div>

      <div className="catalog-review-grid">
        <details className="panel catalog-rollup">
          <summary>Retained proposal history (read-only evidence)</summary>
          <select aria-label="Historical proposal evidence" value={historicalProposal?.id ?? ''} onChange={(event) => setHistoricalProposalId(event.target.value)}>
            {historicalMappings.length === 0 ? <option value="">No historical proposals</option> : historicalMappings.map((mapping) => <option key={mapping.id} value={mapping.id} data-historical-mapping-id={mapping.id}>{mapping.id} — {mapping.relationship}</option>)}
          </select>
          {historicalProposal ? <pre>{JSON.stringify({ proposal: historicalProposal, decisions: intake.ledgers.flatMap((ledger) => ledger.decisions).filter((decision) => decision.mappingId === historicalProposal.id) }, null, 2)}</pre> : null}
        </details>
        <div className="panel catalog-rollup">
          <div className="panel-heading"><div><span>Deterministic rollup</span><strong>Facet and capability counts</strong></div></div>
          <dl>{Object.entries(summary.byFacet).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
          <dl>{Object.entries(summary.byCapability).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
        </div>
        <div className="panel catalog-rollup">
          <div className="panel-heading"><div><span>Snapshot reconciliation</span><strong>{latestDiff ? 'Latest semantic diff' : 'No later snapshot yet'}</strong></div></div>
          {latestDiff ? <dl>
            <div><dt>Added</dt><dd>{latestDiff.added.length}</dd></div>
            <div><dt>Removed / absent</dt><dd>{latestDiff.removed.length}</dd></div>
            <div><dt>Changed</dt><dd>{latestDiff.changed.length}</dd></div>
            <div><dt>Probable rename</dt><dd>{latestDiff.probableRenames.length}</dd></div>
            <div><dt>Alias groups</dt><dd>{latestDiff.aliases.length}</dd></div>
            <div><dt>Split / combined</dt><dd>{latestDiff.splits.length} / {latestDiff.combined.length}</dd></div>
            <div><dt>Unchanged</dt><dd>{latestDiff.unchanged.length}</dd></div>
          </dl> : <p className="catalog-empty-copy">Import a changed snapshot to produce an explicit reconciliation record.</p>}
        </div>
        <div className="panel catalog-rollup">
          <div className="panel-heading"><div><span>Accepted-decision history</span><strong>{currentLedger?.decisions.length ?? 0} decisions</strong></div></div>
          <div className="catalog-history">{currentLedger?.decisions.slice(-8).reverse().map((decision) => <div key={decision.id}><StatusPill tone={toneForDisposition(decision.disposition)}>{decision.disposition}</StatusPill><code>{decision.mappingId.slice(0, 12)}</code><span>#{decision.sequence} {decision.rationale}</span></div>) ?? <p>No decisions recorded.</p>}</div>
        </div>
      </div>

      <p className="message-line message-line--floating" role="status" aria-live="polite">{message}</p>

      {showImporter ? <div className="modal-backdrop">
        <div className="modal catalog-import-modal" role="dialog" aria-modal="true" aria-labelledby="catalog-import-title" onKeyDown={(event) => { if (event.key === 'Escape') closeImporter(); }}>
          <div className="modal-heading"><div><span>Catalog Intake v3</span><strong id="catalog-import-title">Import bounded source files</strong></div><button autoFocus type="button" className="icon-button" aria-label="Close importer" onClick={closeImporter}><X size={16} /></button></div>
          <p>Files are read only during parsing. Full raw bytes are not retained in React state or portable workspace data.</p>
          <label className="catalog-file-picker"><FolderInput size={18} /><span><strong>Source files</strong><small>AssetCatalog.md, Assets.md, IconCatalog.md, and bounded reference files</small></span><input ref={fileInputRef} type="file" multiple accept=".md,.py,text/markdown,text/plain" /></label>
          <label><span>Portable source-reference JSON</span><textarea value={referenceText} onChange={(event) => setReferenceText(event.target.value)} rows={10} spellCheck={false} /></label>
          <div className="catalog-import-note"><GitBranch size={15} /><span>Git-object imports require exact commit, tree, and per-document blob SHAs. Local-file imports use SHA-256 content identity and never store absolute paths.</span></div>
          <div className="inline-actions">
            <button type="button" className="ghost-button" onClick={closeImporter}>Cancel</button>
            <button type="button" className="primary-button" disabled={busy} onClick={() => void runImport()}>{busy ? 'Parsing…' : 'Import and reconcile'}</button>
          </div>
        </div>
      </div> : null}
    </section>
  );
}
