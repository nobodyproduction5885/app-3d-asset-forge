import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FileJson,
  Loader2,
  PackageCheck,
  ShieldCheck,
  TriangleAlert,
  XCircle
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AssetCandidate, LodLevel, ProductionSelection, QualityProfile } from '../types';
import type { VisualEvidenceProvider } from '../core/evidence';
import type { FamilyBoardRenderer } from '../types';
import { PageHeader } from '../components/PageHeader';
import { StatusPill } from '../components/StatusPill';
import { ThreePreview } from '../components/LazyThreePreview';
import type { BuildProgressEvent } from '../core/exporter';
import { downloadBlob, downloadJson } from '../core/download';
import { createAssetObject, collectGeometryMetrics, disposeAssetObject } from '../core/geometry';
import { validateFamily } from '../core/validation';
import { getGeneratorCapability, resolveGeneratorQualityCompatibility } from '../core/generators';
import { resolveDetailProfile } from '../core/lodPolicy';
import { resolveRenderProfile } from '../core/presentation';
import { productionSelectionForRepresentative } from '../core/productionSelection';
import { useAppState } from '../state/AppState';

const qualityOptions: QualityProfile[] = ['concept-direction', 'draft', 'prototype-ready', 'game-ready', 'project-ready', 'production-candidate', 'hero-candidate'];

function productionRequests(archetype: string, variants: string[]): Array<{ selection: ProductionSelection }> {
  const complete = variants.map((variant) => ({ selection: productionSelectionForRepresentative(archetype, variant) }));
  if (archetype !== 'foundation') return complete;
  const representative = variants[0];
  return representative ? [
    { selection: productionSelectionForRepresentative(archetype, representative, 'complete') },
    { selection: productionSelectionForRepresentative(archetype, representative, 'construction-frame') },
    { selection: productionSelectionForRepresentative(archetype, representative, 'damaged') }
  ] : complete;
}

function reportTone(errors: number, warnings: number): 'success' | 'warning' | 'danger' {
  if (errors > 0) return 'danger';
  if (warnings > 0) return 'warning';
  return 'success';
}

export function ValidatePage() {
  const { state, activeFamily, actions, workspace } = useAppState();
  const [targetProfile, setTargetProfile] = useState(state.settings.defaultTarget);
  const [quality, setQuality] = useState<QualityProfile>(state.settings.defaultQuality);
  const [selectedVariants, setSelectedVariants] = useState<string[]>([]);
  const [compiling, setCompiling] = useState(false);
  const [previewLod, setPreviewLod] = useState<LodLevel>(0);
  const [buildProgress, setBuildProgress] = useState<BuildProgressEvent>();
  const [reviewEvidence, setReviewEvidence] = useState<Array<{ path: string; kind: string; url: string }>>([]);
  const [message, setMessage] = useState('Validation separates technical quality, project fit, art approval, and release evidence.');
  const buildAbortController = useRef<AbortController | undefined>(undefined);
  const evidenceProvider = useRef<VisualEvidenceProvider | undefined>(undefined);
  const familyBoardRenderer = useRef<FamilyBoardRenderer | undefined>(undefined);

  const candidate: AssetCandidate | undefined = activeFamily?.candidates.find((item) => item.id === activeFamily.selectedCandidateId)
    ?? activeFamily?.candidates[0];
  const variants = activeFamily?.spec.generation.representativeVariants ?? [];
  const generatorCapability = activeFamily ? getGeneratorCapability(activeFamily.spec.family.classification.archetype) : undefined;
  const effectiveVariants = selectedVariants.length > 0 ? selectedVariants : variants;
  const recentBuilds = useMemo(() => state.builds.filter((build) => build.familyId === activeFamily?.id), [activeFamily?.id, state.builds]);
  const latestBuild = recentBuilds.find((build) => build.candidateId === candidate?.id);
  const qualityCompatibility = generatorCapability
    ? resolveGeneratorQualityCompatibility(generatorCapability.archetype, quality)
    : undefined;
  const grammarAboveCeiling = !!candidate?.grammar && qualityOptions.indexOf(quality) > qualityOptions.indexOf('prototype-ready');
  const effectiveQuality = grammarAboveCeiling ? 'prototype-ready' : generatorCapability && qualityCompatibility && !qualityCompatibility.supported
    ? generatorCapability.supportedQualityCeiling
    : quality;

  useEffect(() => () => reviewEvidence.forEach((entry) => URL.revokeObjectURL(entry.url)), [reviewEvidence]);
  useEffect(() => () => {
    buildAbortController.current?.abort();
    evidenceProvider.current?.dispose?.();
    familyBoardRenderer.current?.dispose?.();
    evidenceProvider.current = undefined;
    familyBoardRenderer.current = undefined;
  }, []);

  const previewValidation = useMemo(() => {
    if (!activeFamily || !candidate || !generatorCapability) return undefined;
    const detailProfile = resolveDetailProfile(activeFamily.spec.family.classification.archetype, targetProfile, effectiveQuality, previewLod);
    const object = createAssetObject(activeFamily.spec, candidate, effectiveVariants[0], previewLod, detailProfile);
    const metrics = collectGeometryMetrics(object);
    disposeAssetObject(object);
    return {
      report: validateFamily(activeFamily.spec, candidate, metrics, undefined, { profile: targetProfile, quality: effectiveQuality }),
      metrics
    };
  }, [activeFamily, candidate, effectiveQuality, effectiveVariants, generatorCapability, previewLod, targetProfile]);

  if (!activeFamily || !candidate || !previewValidation || !generatorCapability) {
    return (
      <section>
        <PageHeader title="Validate & export" description="Select a family with a declared generator before compiling." />
        <div className="empty-state panel"><ShieldCheck size={34} /><h2>No buildable family selected</h2><p>{activeFamily && !generatorCapability ? `The ${activeFamily.spec.family.classification.archetype} family is planning-only until a generator is implemented or deliberately selected.` : 'Choose a family direction in Family Studio first.'}</p></div>
      </section>
    );
  }

  const toggleVariant = (variant: string) => {
    setSelectedVariants((current) => current.includes(variant) ? current.filter((item) => item !== variant) : [...current, variant]);
  };

  const compileAndDownload = async () => {
    if (effectiveVariants.length === 0) {
      setMessage('Select at least one representative variant.');
      return;
    }
    setCompiling(true);
    buildAbortController.current?.abort();
    const controller = new AbortController();
    buildAbortController.current = controller;
    setMessage('Rebuilding LOD0/1/2, validating every level, then rendering canonical evidence…');
    try {
      if (!candidate.grammar && effectiveQuality === 'game-ready' && generatorCapability.stage === 'realtime-production') {
        const requests = productionRequests(generatorCapability.archetype, effectiveVariants);
        let cacheDisposition: 'not-cacheable' | 'cache-miss' | 'stale-cache-entry' | 'corrupt-cache-entry' = 'not-cacheable';
        let cacheIdentity: import('../workspace/buildCache').ProductionCacheIdentity | undefined;
        let cacheService: import('../workspace/buildCache').NativeProductionCacheService | undefined;
        if (workspace.status.backendKind === 'native' && workspace.status.lifecycle !== 'no-workspace' && workspace.status.access === 'writer') {
          const [{ probeBrowserRenderEnvironment }, cacheModule] = await Promise.all([
            import('../core/browserEvidence'),
            import('../workspace/buildCache')
          ]);
          const probe = await probeBrowserRenderEnvironment(resolveRenderProfile(generatorCapability.archetype));
          cacheIdentity = await cacheModule.createProductionCacheIdentity(workspace.controller, state, activeFamily.spec, candidate, requests, targetProfile, probe.fingerprint);
          cacheService = new cacheModule.NativeProductionCacheService(workspace.controller);
          const cached = await cacheService.lookup(cacheIdentity, activeFamily.spec, candidate);
          if (cached.disposition === 'verified-cache-hit') {
            actions.addBuild(cached.result.record);
            await cacheService.recordBuild(cacheIdentity, cached.packageBytes, cached.result);
            setReviewEvidence([]);
            downloadBlob(new Blob([cached.packageBytes.slice().buffer as ArrayBuffer], { type: 'application/zip' }), `${activeFamily.spec.family.familySlug}__${cached.result.record.id}.forgepack.zip`);
            setMessage(`Verified cache hit ${cached.keyHash.slice(0, 12)}: every payload and the reopened v3 forgepack passed current validators; identical package bytes downloaded with no rendering.`);
            return;
          }
          cacheDisposition = cached.disposition;
          const cacheDetail = cached.errors.length > 0 ? ` (${cached.errors.join('; ')})` : '';
          setMessage(`${cached.disposition.replaceAll('-', ' ')}${cacheDetail}; rebuilding through the production WebGL pipeline…`);
        }
        const { BrowserVisualEvidenceProvider } = await import('../core/browserEvidence');
        evidenceProvider.current ??= new BrowserVisualEvidenceProvider();
        const { compileProductionBuild, createProductionDiagnosticPackage, createProductionForgePackage } = await import('../core/productionPack');
        const { BrowserFamilyBoardRenderer } = await import('../core/browserFamilyBoard');
        familyBoardRenderer.current ??= new BrowserFamilyBoardRenderer();
        const result = await compileProductionBuild(activeFamily.spec, candidate, requests, targetProfile, evidenceProvider.current, familyBoardRenderer.current);
        actions.addBuild(result.record);
        setReviewEvidence([{ path: result.record.manifest.familyReview.boardPath, kind: 'final-GLB-family-board', url: URL.createObjectURL(new Blob([result.familyBoard.buffer as ArrayBuffer], { type: 'image/png' })) }, ...result.variants.flatMap((variant) => variant.evidence.map((evidence) => ({
          path: evidence.manifest.path,
          kind: evidence.manifest.kind,
          url: URL.createObjectURL(new Blob([Uint8Array.from(evidence.bytes).buffer], { type: evidence.manifest.mediaType }))
        })))]);
        const blocked = result.record.manifest.approvalStatus === 'blocked';
        const blob = blocked
          ? await createProductionDiagnosticPackage(activeFamily.spec, candidate, result)
          : await createProductionForgePackage(activeFamily.spec, candidate, result);
        if (cacheIdentity && cacheService) {
          const packageBytes = new Uint8Array(await blob.arrayBuffer());
          if (!blocked) await cacheService.store(cacheIdentity, packageBytes, result, activeFamily.spec, candidate);
          await cacheService.recordBuild(cacheIdentity, packageBytes, result);
        }
        downloadBlob(blob, `${activeFamily.spec.family.familySlug}__${result.record.id}${blocked ? '__blocked-diagnostic' : ''}.forgepack.zip`);
        setMessage(blocked
          ? `AssetBuildManifest v3.0 ${result.record.id} is BLOCKED with ${result.record.validation.errors} errors. Diagnostic package only.`
          : `AssetBuildManifest v3.0 ${result.record.id} was built fresh${cacheDisposition === 'not-cacheable' ? ' and is not cacheable in Browser Recovery / Sandbox' : cacheDisposition === 'cache-miss' ? ' after a cache miss' : ` after ${cacheDisposition}`}. Human art, native-engine, and project acceptance remain pending.`);
        return;
      }
      const { BrowserVisualEvidenceProvider } = await import('../core/browserEvidence');
      evidenceProvider.current ??= new BrowserVisualEvidenceProvider();
      const { compileBuild, createForgePackage } = await import('../core/exporter');
      const { record, variants: compiledVariants } = await compileBuild(activeFamily.spec, candidate, effectiveVariants, targetProfile, effectiveQuality, evidenceProvider.current, setBuildProgress, controller.signal);
      actions.addBuild(record);
      setReviewEvidence(compiledVariants.flatMap((variant) => variant.evidence.map((evidence) => ({
        path: evidence.manifest.path,
        kind: evidence.manifest.kind,
        url: URL.createObjectURL(new Blob([Uint8Array.from(evidence.bytes).buffer], { type: evidence.manifest.mediaType }))
      }))));
      const blob = await createForgePackage(activeFamily.spec, candidate, record, compiledVariants);
      const blocked = record.manifest.approvalStatus === 'blocked';
      const suffix = blocked ? '__blocked-diagnostic' : '';
      downloadBlob(blob, `${activeFamily.spec.family.familySlug}__${record.id}${suffix}.forgepack.zip`);
      const referenceStats = evidenceProvider.current.referenceStoreStats?.();
      const referenceSummary = referenceStats ? ` Visual references: ${referenceStats.entryCount}/${referenceStats.maxEntries} entries, ${referenceStats.retainedBytes}/${referenceStats.maxBytes} bytes.` : '';
      setMessage(blocked
        ? `Build ${record.id} is BLOCKED with ${record.validation.errors} errors. A clearly labeled diagnostic package was downloaded and is not approved for promotion.${referenceSummary}`
        : `Build ${record.id} is eligible for review with ${record.validation.warnings} warnings. Package downloaded.${referenceSummary}`);
    } catch (error) {
      const referenceStats = evidenceProvider.current?.referenceStoreStats?.();
      const referenceSummary = referenceStats ? ` Committed visual references remain ${referenceStats.entryCount}/${referenceStats.maxEntries} entries and ${referenceStats.retainedBytes}/${referenceStats.maxBytes} bytes.` : '';
      setMessage(error instanceof Error ? `Build failed: ${error.message}${referenceSummary}` : `Build failed unexpectedly.${referenceSummary}`);
    } finally {
      if (buildAbortController.current === controller) buildAbortController.current = undefined;
      setCompiling(false);
      setBuildProgress(undefined);
    }
  };

  const downloadSource = () => {
    downloadJson({ spec: activeFamily.spec, selectedCandidate: candidate }, `${activeFamily.spec.family.familySlug}.forgeasset.json`);
    setMessage('Editable family source exported.');
  };

  return (
    <section>
      <PageHeader
        title="Validate & export"
        description="Compile selected family variants, run structured checks, and package source, locks, provenance, reports, and GLB output."
        actions={<button type="button" className="primary-button" disabled={compiling} onClick={compileAndDownload}>{compiling ? <Loader2 className="spin" size={16} /> : <Archive size={16} />} Build forge package</button>}
      />

      <div className="validate-layout">
        <div className="validation-preview panel">
          <div className="panel-heading"><div><span>Selected direction</span><strong>{candidate.name}</strong></div><StatusPill tone="accent">seed {candidate.seed}</StatusPill></div>
          <div className="lod-toolbar" aria-label="Validation preview level of detail">{([0, 1, 2] as LodLevel[]).map((level) => <button key={level} type="button" aria-pressed={previewLod === level} className={previewLod === level ? 'is-active' : ''} onClick={() => setPreviewLod(level)}>LOD{level}</button>)}</div>
          <ThreePreview spec={activeFamily.spec} candidate={candidate} variantKey={effectiveVariants[0]} lodLevel={previewLod} targetProfile={targetProfile} quality={effectiveQuality} interactive autoRotate />
          <div className="metrics-grid">
            <div><strong>{previewValidation.metrics.meshCount}</strong><span>Meshes</span></div>
            <div><strong>{previewValidation.metrics.vertexCount.toLocaleString()}</strong><span>Vertices</span></div>
            <div><strong>{previewValidation.metrics.triangleCount.toLocaleString()}</strong><span>Triangles</span></div>
            <div><strong>{previewValidation.metrics.materialCount}</strong><span>Materials</span></div>
            <div><strong>{previewValidation.metrics.socketCount}</strong><span>Sockets</span></div>
            <div><strong>{previewValidation.metrics.colliderCount}</strong><span>Colliders</span></div>
            <div><strong>{Math.round(previewValidation.metrics.uvCoverage * 100)}%</strong><span>UV coverage</span></div>
            <div><strong>{previewValidation.metrics.bounds.height}m</strong><span>Height</span></div>
          </div>
        </div>

        <aside className="build-config panel">
          <div className="panel-heading"><div><span>Build configuration</span><strong>Target package</strong></div><PackageCheck size={17} /></div>
          <label className="form-field"><span>Target profile</span><select value={targetProfile} onChange={(event) => setTargetProfile(event.target.value)}><option value="unity-hdrp-realtime">Unity HDRP realtime</option><option value="unreal-realtime">Unreal realtime</option><option value="cinematic-usd">Cinematic / USD handoff</option><option value="engine-neutral-glb">Engine-neutral GLB</option></select></label>
          {candidate.grammar ? <p className="review-boundary">This structural thesis is limited to prototype-ready. Diversity is a technical gate; production, human art and engine approval remain pending.</p> : null}
          <label className="form-field"><span>Quality claim</span><select value={effectiveQuality} onChange={(event) => setQuality(event.target.value as QualityProfile)}>{qualityOptions.map((value) => { const support = resolveGeneratorQualityCompatibility(generatorCapability.archetype, value); return <option key={value} value={value} disabled={!support.supported || (!!candidate.grammar && qualityOptions.indexOf(value) > qualityOptions.indexOf('prototype-ready'))}>{value}{support.supported ? '' : ` — unsupported above ${support.ceiling}`}</option>; })}</select></label>
          <p className="build-config__quality-note"><strong>{generatorCapability.stage}</strong> generator · supported ceiling <strong>{candidate.grammar ? 'prototype-ready' : generatorCapability.supportedQualityCeiling}</strong>. Requests above the ceiling are blocked diagnostic builds, never ordinary review packages.</p>
          <div className="build-variant-list"><span className="field-label">Representative variants</span>{variants.map((variant) => { const checked = effectiveVariants.includes(variant); return <label key={variant}><input type="checkbox" checked={checked} onChange={() => toggleVariant(variant)} /><span>{variant}</span></label>; })}</div>
          <div className="package-inventory">
            <span className="field-label">Forge package contents</span>
            {['AssetFamilySpec source', 'selected candidate and fixed seed', 'recipe lockfile', 'variant/state/LOD GLBs', 'material records and final-byte texture maps', 'UV, tangent, pivot, socket, and compound-collider audits', 'synchronized family board and independent review record', 'project bindings and provenance', `byte hashes and ${effectiveQuality === 'game-ready' ? 'v3' : 'v2'} manifest`].map((item) => <span key={item}><CheckCircle2 size={13} />{item}</span>)}
          </div>
          <div className="gate-boundaries">
            <span className="field-label">Independent acceptance gates</span>
            <span><strong>Technical</strong>{latestBuild?.manifest.approvalStatus ?? 'not run'}</span>
            <span><strong>Performance</strong>{latestBuild?.manifest.schemaVersion === '2.0' || latestBuild?.manifest.schemaVersion === '3.0' ? 'repository LOD checked' : 'not run'}</span>
            <span><strong>Artistic</strong>pending human review</span>
            <span><strong>Engine</strong>pending native import</span>
            <span><strong>Project</strong>pending consumer acceptance</span>
            <span><strong>Provenance</strong>{latestBuild?.manifest.provenanceStatus ?? 'not run'}</span>
          </div>
          {buildProgress ? <div className="build-progress" role="status"><Loader2 className="spin" size={14} /><span>{buildProgress.phase.replaceAll('-', ' ')} · {buildProgress.variantKey}</span><strong>{buildProgress.completedVariants}/{buildProgress.totalVariants}</strong></div> : null}
          <button type="button" className="secondary-button build-config__source" onClick={downloadSource}><FileJson size={15} /> Export editable source</button>
        </aside>

        <div className="validation-report panel">
          <div className="panel-heading"><div><span>Preflight report</span><strong>{previewValidation.report.profile}</strong></div><StatusPill tone={reportTone(previewValidation.report.errors, previewValidation.report.warnings)}>{previewValidation.report.passed} pass · {previewValidation.report.warnings} warn · {previewValidation.report.errors} error</StatusPill></div>
          <div className="finding-list">
            {previewValidation.report.findings.map((finding) => (
              <div key={finding.id} className={`finding finding--${finding.severity}`}>
                {finding.severity === 'pass' ? <CheckCircle2 size={17} /> : finding.severity === 'warning' ? <TriangleAlert size={17} /> : <XCircle size={17} />}
                <div><strong>{finding.title}</strong><p>{finding.detail}</p></div>
                <span>{finding.category}</span>
              </div>
            ))}
          </div>
        </div>

        <aside className="build-history panel">
          <div className="panel-heading"><div><span>Build evidence</span><strong>Local history</strong></div><Download size={17} /></div>
          {recentBuilds.length > 0 ? recentBuilds.map((build, index) => (
            <div key={`${build.id}:${index}`} className="build-history__item">
              <div><strong>{build.id}</strong><StatusPill tone={reportTone(build.validation.errors, build.validation.warnings)}>{build.status}</StatusPill></div>
              <span>{new Date(build.createdAt).toLocaleString()}</span>
              <p>{build.variantKeys.length} variants · {build.targetProfile} · {build.quality}</p>
              {build.manifest.schemaVersion === '2.0' || build.manifest.schemaVersion === '3.0' ? <p>{build.manifest.variants.length * 3} GLBs · {build.manifest.variants.reduce((total, variant) => total + variant.evidence.length, 0)} evidence images · {build.manifest.approvalStatus}</p> : <p>Historical v1 record · rebuild required for current packaging</p>}
              <code>{build.manifest.recipeChecksum}</code>
            </div>
          )) : <div className="build-history__empty"><AlertTriangle size={20} /><p>No compiled build records for this family yet.</p></div>}
        </aside>
      </div>

      {reviewEvidence.length > 0 ? (
        <div className="review-gallery panel">
          <div className="panel-heading"><div><span>Canonical review gallery</span><strong>Fresh browser-rendered evidence</strong></div><StatusPill tone="accent">{reviewEvidence.length} images</StatusPill></div>
          <div className="review-gallery__grid">{reviewEvidence.map((entry) => <figure key={entry.path}><img src={entry.url} alt={`${entry.kind} evidence`} /><figcaption><strong>{entry.kind}</strong><code>{entry.path}</code></figcaption></figure>)}</div>
        </div>
      ) : null}

      <div className="message-line"><ShieldCheck size={15} /> {message}</div>
    </section>
  );
}
