import { Check, Clipboard, FileJson, LockKeyhole, RefreshCw, RotateCcw, Sparkles, Square, WandSparkles } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppPage, AssetFamilySpec } from '../types';
import { generateCandidates } from '../core/candidates';
import { buildChatGptSchemaPrompt } from '../core/prompt';
import { createFamilySpecFromDescription, normalizeImportedSpec } from '../core/spec';
import { findTemplateById } from '../core/taxonomy';
import {
  AssistanceRequestCoordinator,
  LocalGrammarAssistanceProvider,
  acceptRefinementChange,
  activeAssistedChanges,
  applyAuthoringAssumptions,
  assertAssistanceCurrent,
  assumptionsFromDraft,
  buildModelAssistanceRequest,
  candidatesForAssistedDirection,
  latestAcceptedDirectionId,
  recordAssistanceDecision,
  revertAssistedChange,
  type AssistanceDecision,
  type AuthoringAssumptions,
  type ModelAssistanceRequest,
  type ModelAssistanceResult
} from '../core/modelAssistance';
import { PageHeader } from '../components/PageHeader';
import { AssistedDirectionCard } from '../components/AssistedDirectionCard';
import { CreateReviewPanel } from '../components/CreateReviewPanel';
import { TemplatePicker } from '../components/TemplatePicker';
import { buildCreateReviewSummary } from '../core/createReview';
import { createPreviewCandidate, pommelRefinement, preparePommelRefinement, refinementLabel, type VisualRefinementReview } from '../core/createComparison';
import { ThreePreview } from '../components/LazyThreePreview';
import { useAppState } from '../state/AppState';
import './CreatePage.css';
import './CreateReviewThumbnails.css';

const defaultDescription = 'Create a grounded fantasy family of single-bit utility axes with bound-stone, forged-iron, and forged-steel construction. Keep the grip and overall proportions consistent. Make progression visible through craftsmanship rather than magical effects. Target third-person Unity HDRP gameplay.';

export function CreatePage({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const { actions, workspace } = useAppState();
  const [description, setDescription] = useState(defaultDescription);
  const [descriptionCustomized, setDescriptionCustomized] = useState(false);
  const [descriptionDirty, setDescriptionDirty] = useState(false);
  const [guidedSetupOpen, setGuidedSetupOpen] = useState(false);
  const [templateId, setTemplateId] = useState('single-bit-utility-axe');
  const [draft, setDraft] = useState<AssetFamilySpec>(() => createFamilySpecFromDescription(defaultDescription, 'single-bit-utility-axe'));
  const [assumptions, setAssumptions] = useState<AuthoringAssumptions>(() => assumptionsFromDraft(draft));
  const [jsonValue, setJsonValue] = useState(() => JSON.stringify(draft, null, 2));
  const [message, setMessage] = useState('Local draft ready. Integrated live-provider transport is not configured.');
  const [lifecycle, setLifecycle] = useState<'offline' | 'requesting' | 'ready' | 'cancelled' | 'error'>('offline');
  const [request, setRequest] = useState<ModelAssistanceRequest>();
  const [result, setResult] = useState<ModelAssistanceResult>();
  const [directionThumbnails, setDirectionThumbnails] = useState<Record<string, string>>({});
  const [thumbnailState, setThumbnailState] = useState<'idle' | 'rendering' | 'ready' | 'error'>('idle');
  const [selectedDirectionId, setSelectedDirectionId] = useState<string>();
  const [acceptedDirectionId, setAcceptedDirectionId] = useState<string>();
  const [directionRatings, setDirectionRatings] = useState<Record<string, number>>({});
  const [rejectedDirectionIds, setRejectedDirectionIds] = useState<string[]>([]);
  const [pendingReview, setPendingReview] = useState<VisualRefinementReview>();
  const [previewMode, setPreviewMode] = useState<'current' | 'proposed'>('current');
  const [reviewSaveOpen, setReviewSaveOpen] = useState(false);
  const [isWorking, setIsWorking] = useState(false);
  const [decisions, setDecisions] = useState<AssistanceDecision[]>([]);
  const coordinator = useRef(new AssistanceRequestCoordinator());
  const thumbnailController = useRef<AbortController | null>(null);
  const reviewEpoch = useRef(0);
  const actionInFlight = useRef(false);
  const workspaceSessionId = workspace.status.sessionId || 'browser-recovery-session';
  const liveSession = useRef(workspaceSessionId);
  useLayoutEffect(() => { liveSession.current = workspaceSessionId; }, [workspaceSessionId]);
  useEffect(() => () => { coordinator.current.cancel(); reviewEpoch.current += 1; }, []);

  useEffect(() => {
    if (!request || !result || result.requestId !== request.requestId || request.workspaceSessionId !== workspaceSessionId) return;
    const controller = new AbortController();
    thumbnailController.current = controller;

    // The coordinator validates result before it reaches this effect. Keep Three
    // lazy, and use the reviewed request rather than the mutable refinement draft.
    const renderThumbnails = async () => {
      try {
        const { renderDirectionThumbnails } = await import('../core/createDirectionThumbnails');
        if (controller.signal.aborted) return;
        const thumbnails = await renderDirectionThumbnails(request.draft, result.directions, controller.signal);
        if (controller.signal.aborted) return;
        setDirectionThumbnails(Object.fromEntries(thumbnails.map(({ directionId, dataUrl }) => [directionId, dataUrl])));
        setThumbnailState('ready');
      } catch {
        // Static-image failures never change assistance decisions or disable cards.
        if (!controller.signal.aborted) setThumbnailState('error');
      }
    };
    void renderThumbnails();

    return () => {
      controller.abort();
      if (thumbnailController.current === controller) thumbnailController.current = null;
    };
  }, [request, result, workspaceSessionId]);

  const pendingPatch = pendingReview?.patch;
  const previewSpec = pendingReview && previewMode === 'proposed' ? pendingReview.spec : draft;
  const displayedDirectionId = acceptedDirectionId ?? selectedDirectionId;
  const candidate = useMemo(() => createPreviewCandidate(previewSpec, selectedDirectionId, acceptedDirectionId), [previewSpec, selectedDirectionId, acceptedDirectionId]);
  const activeChanges = useMemo(() => activeAssistedChanges(decisions), [decisions]);
  const refinement = useMemo(() => pommelRefinement(draft), [draft]);
  const selectedDirection = result?.directions.find((item) => item.directionId === displayedDirectionId);
  const acceptedDirection = result?.directions.find((item) => item.directionId === acceptedDirectionId);
  const acceptedRating = acceptedDirectionId ? directionRatings[acceptedDirectionId] : undefined;
  const reviewSummary = acceptedDirection && acceptedRating !== undefined ? buildCreateReviewSummary({
    spec: draft,
    directionLabel: acceptedDirection.label,
    rating: acceptedRating,
    decisions,
    destination: workspace.status.backendKind === 'native'
      ? workspace.controller.currentSnapshot.workspaceRootDisplay ?? workspace.status.workspaceRootDisplay ?? 'Native workspace location unavailable'
      : 'Browser Recovery / Sandbox'
  }) : undefined;
  const workflowStep = result ? (acceptedDirectionId ? (reviewSaveOpen ? 4 : 3) : 2) : (lifecycle === 'requesting' ? 1 : 0);
  const sourceLocked = Boolean(acceptedDirectionId) || isWorking;
  const guidedTemplate = templateId === 'single-bit-utility-axe';

  // Serialize review decisions before their first await. A reset, unmount, or
  // workspace switch also prevents a late operation from committing UI state.
  const runReviewAction = async (action: (isCurrent: () => boolean) => Promise<void>) => {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    const epoch = ++reviewEpoch.current;
    const session = workspaceSessionId;
    setIsWorking(true);
    const isCurrent = () => {
      if (reviewEpoch.current !== epoch) return false;
      if (liveSession.current !== session) throw new Error('Workspace changed during review. Restart from your description.');
      return true;
    };
    try { await action(isCurrent); }
    catch (error) {
      if (reviewEpoch.current === epoch) {
        setLifecycle('error');
        setMessage(error instanceof Error ? error.message : 'The review could not be completed.');
      }
    } finally {
      if (reviewEpoch.current === epoch) { actionInFlight.current = false; setIsWorking(false); }
    }
  };

  const clearAssistance = (status: 'offline' | 'cancelled' = 'offline') => {
    coordinator.current.cancel(); thumbnailController.current?.abort(); reviewEpoch.current += 1; actionInFlight.current = false; setIsWorking(false);
    setDirectionThumbnails({}); setThumbnailState('idle'); setReviewSaveOpen(false);
    setRequest(undefined); setResult(undefined); setSelectedDirectionId(undefined); setAcceptedDirectionId(undefined); setDirectionRatings({}); setRejectedDirectionIds([]); setPendingReview(undefined); setPreviewMode('current'); setDecisions([]); setLifecycle(status);
  };
  const updateAssumptions = (next: AuthoringAssumptions) => {
    if (acceptedDirectionId || actionInFlight.current) return;
    setAssumptions(next); clearAssistance(); setMessage('Assumptions changed. Validate them before requesting fresh directions.');
  };
  const selectTemplate = (nextTemplateId: string) => {
    if (sourceLocked || nextTemplateId === templateId) return;
    const template = findTemplateById(nextTemplateId);
    if (!template) return;
    try {
      const nextDescription = descriptionCustomized ? description : nextTemplateId === 'single-bit-utility-axe' ? defaultDescription : template.description;
      const next = createFamilySpecFromDescription(nextDescription, nextTemplateId);
      clearAssistance();
      setTemplateId(nextTemplateId);
      setDescription(nextDescription);
      setDraft(next);
      setAssumptions(assumptionsFromDraft(next));
      setJsonValue(JSON.stringify(next, null, 2));
      setDescriptionDirty(false);
      setGuidedSetupOpen(false);
      setMessage(`${template.label} selected. The preview now matches this asset type.`);
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Template selection failed.'); }
  };

  const regenerateDraft = (openGuidedSetup = guidedTemplate) => {
    if (actionInFlight.current) return;
    try {
      const next = createFamilySpecFromDescription(description, templateId);
      clearAssistance();
      setDraft(next);
      setAssumptions(assumptionsFromDraft(next));
      setJsonValue(JSON.stringify(next, null, 2));
      setDescriptionDirty(false);
      setGuidedSetupOpen(openGuidedSetup);
      setMessage(openGuidedSetup
        ? 'Draft updated. Review the assumptions, then generate directions.'
        : 'Preview updated from the current description.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Local draft update failed.'); }
  };

  const createLocalFamily = () => {
    if (actionInFlight.current) return;
    try {
      const next = descriptionDirty ? createFamilySpecFromDescription(description, templateId) : draft;
      const candidates = generateCandidates(next);
      actions.addFamily(next, candidates, 'family-created');
      onNavigate('studio');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Local family creation failed.'); }
  };

  const reviewAssumptions = () => {
    if (acceptedDirectionId || actionInFlight.current) return;
    try {
      const next = applyAuthoringAssumptions(draft, assumptions);
      setDraft(next); setJsonValue(JSON.stringify(next, null, 2)); clearAssistance();
      setMessage('Editable assumptions validated locally. Any prior response was invalidated.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Assumption validation failed.'); }
  };

  const importJson = () => {
    if (acceptedDirectionId || actionInFlight.current) return;
    try {
      const next = normalizeImportedSpec(JSON.parse(jsonValue));
      setDraft(next); setDescription(next.family.summary); setAssumptions(assumptionsFromDraft(next)); clearAssistance();
      setMessage('Schema validated and loaded through the manual/offline path.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Schema import failed.'); }
  };

  const copyPrompt = async () => {
    await navigator.clipboard.writeText(buildChatGptSchemaPrompt(description, draft));
    setMessage('Manual schema prompt copied. Returned JSON still requires local validation before use.');
  };

  const requestDirections = async () => {
    if (acceptedDirectionId || actionInFlight.current) return;
    clearAssistance();
    await runReviewAction(async (isCurrent) => {
      setLifecycle('requesting'); setMessage('Requesting bounded directions from the local registered grammar…');
      const nextRequest = await buildModelAssistanceRequest({ description, draft, assumptions, workspaceSessionId });
      if (!isCurrent()) return;
      setRequest(nextRequest); setDraft(nextRequest.draft); setJsonValue(JSON.stringify(nextRequest.draft, null, 2));
      const nextResult = await coordinator.current.run(new LocalGrammarAssistanceProvider(), nextRequest);
      if (!isCurrent()) return;
      setResult(nextResult); setThumbnailState('rendering'); setSelectedDirectionId(nextResult.directions[0]?.directionId); setLifecycle('ready');
      setMessage(`${nextResult.directions.length} directions are ready. Preview and rate them, then choose one explicitly.`);
    });
  };

  const cancelRequest = () => { clearAssistance('cancelled'); setMessage('Request cancelled. A late or superseded response cannot be applied.'); };

  const decideDirection = async (outcome: 'accepted' | 'rejected', directionId: string) => {
    if (!request || !result || acceptedDirectionId) return;
    const direction = result.directions.find((item) => item.directionId === directionId);
    if (!direction) return;
    const rating = directionRatings[directionId];
    if (!rating) { setMessage(`Rate ${direction.label} from 1 to 5 stars before accepting or rejecting it.`); return; }
    await runReviewAction(async (isCurrent) => {
      await assertAssistanceCurrent(request, draft, workspaceSessionId);
      if (!isCurrent()) return;
      const decision = await recordAssistanceDecision({ request, result, outcome, directionId, rating });
      if (!isCurrent()) return;
      setDecisions((current) => [...current, decision]);
      if (outcome === 'accepted') {
        setDraft(structuredClone(direction.spec)); setJsonValue(JSON.stringify(direction.spec, null, 2)); setSelectedDirectionId(directionId); setAcceptedDirectionId(directionId);
        setMessage(`${direction.label} is chosen at ${rating} stars. Other directions are locked. Refine this direction, then continue to Review & Save.`);
      } else {
        setRejectedDirectionIds((current) => [...new Set([...current, directionId])]);
        setMessage(`${direction.label} rejected explicitly and retained in review history.`);
      }
    });
  };

  const selectDirection = (directionId: string, label: string) => {
    if (acceptedDirectionId || actionInFlight.current) return;
    setSelectedDirectionId(directionId);
    setMessage(`${label} selected for preview. Rate it, then choose it explicitly.`);
  };

  const rateDirection = (directionId: string, label: string, rating: number) => {
    if (acceptedDirectionId || actionInFlight.current) return;
    setSelectedDirectionId(directionId);
    setDirectionRatings((current) => ({ ...current, [directionId]: rating }));
    setMessage(`${label} rated ${rating} star${rating === 1 ? '' : 's'} and selected for preview. Rating does not choose it until you click Use this direction.`);
  };

  const proposeRefinement = async () => {
    if (!request || !acceptedDirectionId || pendingReview || reviewSaveOpen) return;
    await runReviewAction(async (isCurrent) => {
      const review = await preparePommelRefinement({ request, currentSpec: draft, workspaceSessionId });
      if (!isCurrent()) return;
      setPendingReview(review); setPreviewMode('proposed');
      setMessage('Compare Current and Proposed in the preview, then accept or reject the handle-end change.');
    });
  };

  const decidePatch = async (accept: boolean) => {
    if (!request || !result || !pendingPatch || !acceptedDirectionId) return;
    await runReviewAction(async (isCurrent) => {
      if (request.workspaceSessionId !== workspaceSessionId) throw new Error('Workspace changed. Restart from your description.');
      if (accept) {
        const applied = await acceptRefinementChange({ request, result, currentSpec: draft, patch: pendingPatch, workspaceSessionId, directionId: acceptedDirectionId });
        if (!isCurrent()) return;
        setDecisions((current) => [...current, applied.decision]); setDraft(applied.spec); setJsonValue(JSON.stringify(applied.spec, null, 2));
        setMessage(`${refinementLabel(pendingPatch.operations)}. The accepted change is now current and can be reverted individually.`);
      } else {
        const decision = await recordAssistanceDecision({ request, result, outcome: 'rejected', directionId: acceptedDirectionId });
        if (!isCurrent()) return;
        setDecisions((current) => [...current, decision]); setMessage('Refinement rejected. The current direction is unchanged.');
      }
      setPendingReview(undefined); setPreviewMode('current');
    });
  };

  const revertAcceptedChange = async (change: AssistanceDecision) => {
    if (!request || !result || pendingReview || reviewSaveOpen) return;
    await runReviewAction(async (isCurrent) => {
      if (request.workspaceSessionId !== workspaceSessionId) throw new Error('Workspace changed. Restart from your description.');
      const next = await revertAssistedChange(draft, change);
      if (!isCurrent()) return;
      const decision = await recordAssistanceDecision({ request, result, outcome: 'reverted', directionId: change.directionId, revertsDecisionId: change.decisionId });
      if (!isCurrent()) return;
      const nextDecisions = [...decisions, decision];
      setDecisions(nextDecisions); setDraft(next); setJsonValue(JSON.stringify(next, null, 2)); setAcceptedDirectionId(latestAcceptedDirectionId(nextDecisions)); setPreviewMode('current');
      setMessage('The selected refinement was reverted. Its decision remains in the family history.');
    });
  };

  const openReviewSave = () => {
    if (!reviewSummary || actionInFlight.current || pendingReview) return;
    if (request && request.workspaceSessionId !== workspaceSessionId) { setMessage('Workspace changed. Restart from your description.'); return; }
    setReviewSaveOpen(true);
    setMessage('Review the chosen family, rating, refinements, and destination before saving.');
  };

  const createFamily = () => {
    if (actionInFlight.current || pendingReview) { setMessage('Accept or reject the proposed refinement before saving.'); return; }
    if (request && request.workspaceSessionId !== workspaceSessionId) { setMessage('Workspace changed. Restart from your description.'); return; }
    try {
      const acceptedRating = acceptedDirectionId ? directionRatings[acceptedDirectionId] : undefined;
      const candidates = acceptedDirectionId ? candidatesForAssistedDirection(draft, acceptedDirectionId, acceptedRating) : generateCandidates(draft);
      const selectedCandidateId = candidates.find((generatedCandidate) => generatedCandidate.selected)?.id;
      actions.addFamily(draft, candidates, decisions.length ? 'assistance-decision-recorded' : 'family-created', decisions.length ? { schemaVersion: '1.0', decisions } : undefined, selectedCandidateId);
      onNavigate('studio');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Candidate generation failed.'); }
  };

  return (
    <section>
      <PageHeader title="Create an asset family" description="Choose an asset type, describe what you want, then follow the guided or local workflow." />
      <div className={`create-layout ${result ? 'has-comparison' : ''}`}>
        <div className="create-primary panel">
          {guidedTemplate && (guidedSetupOpen || result || acceptedDirectionId || reviewSaveOpen) ? <div className="workflow-steps" aria-label="Creation workflow">
            {['Describe', 'Review assumptions', 'Compare', 'Refine', 'Review & Save'].map((step, index) => <div key={step} className={index === workflowStep ? 'is-active' : ''}><span>{index + 1}</span>{step}</div>)}
          </div> : null}
          {!reviewSaveOpen ? <>
            <TemplatePicker selectedId={templateId} disabled={sourceLocked} onSelect={selectTemplate} />
            <label className="field-label" htmlFor="asset-description">Describe what you want</label>
            <textarea
              id="asset-description"
              name="asset-description"
              className="description-input"
              disabled={sourceLocked}
              value={description}
              maxLength={2000}
              onChange={(event) => {
                if (sourceLocked) return;
                setDescription(event.target.value);
                setDescriptionCustomized(true);
                setDescriptionDirty(true);
                setGuidedSetupOpen(false);
                clearAssistance();
                setMessage('Description changed. Continue when you are ready.');
              }}
              rows={5}
            />
          </> : null}
          <div className="button-row">
            {acceptedDirectionId ? <button type="button" className="ghost-button" disabled={isWorking} onClick={() => regenerateDraft(true)}><RefreshCw size={16} /> Restart from description</button>
              : guidedTemplate ? (!guidedSetupOpen ? <button type="button" className="primary-button" disabled={isWorking} onClick={() => regenerateDraft(true)}><WandSparkles size={16} /> Continue</button> : null)
                : <button type="button" className="primary-button" disabled={isWorking} onClick={descriptionDirty ? () => regenerateDraft(false) : createLocalFamily}>
                  <Sparkles size={16} /> {descriptionDirty ? 'Update preview' : 'Create family & open Studio'}
                </button>}
          </div>
          <div className="message-line" role="status"><Check size={15} /> {message}</div>
        </div>

        {!result ? <aside className="create-preview panel">
          <div className="panel-heading"><div><span>Current draft</span><strong>{draft.family.displayName}</strong></div><span className="schema-version">schema {draft.schemaVersion}</span></div>
          {candidate ? <ThreePreview spec={draft} candidate={candidate} autoRotate interactive /> : null}
          <div className="assumption-list">
            <div><span>Guided compare</span><strong>{templateId === 'single-bit-utility-axe' ? '6 registered axe directions' : 'Not available for this template'}</strong></div><div><span>Generation mode</span><strong>{lifecycle === 'ready' ? 'Local' : lifecycle}</strong></div>
            <div><span>Family DNA</span><strong><LockKeyhole size={13} /> locked by default</strong></div><div><span>Decision records</span><strong>{decisions.length}</strong></div>
          </div>
        </aside> : null}

        {guidedTemplate && guidedSetupOpen && !reviewSaveOpen ? <div className="schema-editor panel assistance-panel">
          <div className="panel-heading"><div><span>Review assumptions</span><strong>Only the choices that materially affect generation</strong></div><button type="button" className="ghost-button" disabled={sourceLocked} onClick={reviewAssumptions}><Check size={15} /> Validate assumptions</button></div>
          <div className="assumption-grid">
            <label className="form-field assumption-wide" htmlFor="create-family-summary"><span>Family summary</span><input id="create-family-summary" name="family-summary" disabled={sourceLocked} value={assumptions.summary} onChange={(event) => updateAssumptions({ ...assumptions, summary: event.target.value })} /></label>
            <label className="form-field" htmlFor="create-target-profile"><span>Target</span><select id="create-target-profile" name="target-profile" disabled={sourceLocked} value={assumptions.targetProfile} onChange={(event) => updateAssumptions({ ...assumptions, targetProfile: event.target.value })}><option value="unity-hdrp-realtime">Unity HDRP realtime</option><option value="unreal-realtime">Unreal realtime</option></select></label>
            <label className="form-field" htmlFor="create-target-quality"><span>Quality</span><select id="create-target-quality" name="target-quality" disabled={sourceLocked} value={assumptions.targetQuality} onChange={(event) => updateAssumptions({ ...assumptions, targetQuality: event.target.value as AuthoringAssumptions['targetQuality'] })}><option value="prototype-ready">Prototype-ready</option><option value="game-ready">Game-ready</option></select></label>
            <label className="form-field" htmlFor="create-direction-count"><span>Directions</span><input id="create-direction-count" name="direction-count" type="number" min={2} max={6} disabled={sourceLocked} value={assumptions.directionCount} onChange={(event) => updateAssumptions({ ...assumptions, directionCount: Number(event.target.value) })} /></label>
            <div className="locked-dna-card"><LockKeyhole size={16} /><span><strong>Locked DNA</strong><small>{draft.family.familyDna.lockedProperties.join(', ')}</small></span></div>
          </div>
          <div className="button-row">
            <button type="button" className="primary-button" disabled={sourceLocked} onClick={() => void requestDirections()}><Sparkles size={16} /> Generate directions</button>
            {lifecycle === 'requesting' ? <button type="button" className="secondary-button" onClick={cancelRequest}><Square size={14} /> Cancel</button> : null}
            {!acceptedDirectionId && (lifecycle === 'error' || lifecycle === 'cancelled') ? <button type="button" className="secondary-button" disabled={isWorking} onClick={() => void requestDirections()}><RefreshCw size={14} /> Retry</button> : null}
          </div>
          <p className="safety-note">Guided comparison uses the deterministic registered axe grammar. Live provider transport remains a separate future capability.</p>
        </div> : null}

        {reviewSaveOpen && reviewSummary ? <CreateReviewPanel
          summary={reviewSummary}
          busy={isWorking}
          onBack={() => setReviewSaveOpen(false)}
          onSave={createFamily}
        /> : result ? <div className="schema-editor panel assistance-panel assistance-panel--wide comparison-panel">
          <div className="panel-heading"><div><span>Compare directions</span><strong>{result.directions.length} valid choices — preview, rate, then choose one</strong></div><span className="schema-version">Local</span></div>
          <div className="message-line message-line--comparison" role="status"><Check size={15} /> {message}</div>
          <div className="comparison-workspace">
            <div className="direction-grid">{result.directions.map((direction) => (
              <AssistedDirectionCard
                key={direction.directionId}
                direction={direction}
                selected={displayedDirectionId === direction.directionId}
                accepted={acceptedDirectionId === direction.directionId}
                locked={Boolean(acceptedDirectionId) && acceptedDirectionId !== direction.directionId}
                busy={isWorking}
                rejected={rejectedDirectionIds.includes(direction.directionId)}
                rating={directionRatings[direction.directionId] ?? 0}
                thumbnail={directionThumbnails[direction.directionId]}
                thumbnailState={thumbnailState}
                onPreview={() => selectDirection(direction.directionId, direction.label)}
                onRate={(rating) => rateDirection(direction.directionId, direction.label, rating)}
                onDecide={(outcome) => void decideDirection(outcome, direction.directionId)}
              />
            ))}</div>

            <aside className="comparison-preview" aria-label="Selected direction preview">
              <div className="panel-heading"><div><span>{acceptedDirection ? 'Chosen direction' : 'Selected for preview'}</span><strong>{acceptedDirection?.label ?? selectedDirection?.label ?? draft.family.displayName}</strong></div><span className="schema-version">{acceptedDirectionId ? 'chosen' : 'preview'}</span></div>
              {pendingReview ? <div className="refinement-preview" aria-label="Refinement preview">
                <strong>{pendingReview.label}</strong>
                <p>Look at the bottom of the handle. Switch views to compare the same chosen direction.</p>
                <div className="refinement-switch" role="group" aria-label="Preview version">
                  <button type="button" aria-pressed={previewMode === 'current'} onClick={() => setPreviewMode('current')}>Current</button>
                  <button type="button" aria-pressed={previewMode === 'proposed'} onClick={() => setPreviewMode('proposed')}>Proposed</button>
                </div>
                <p className="refinement-preview__description" role="status"><strong>{previewMode === 'proposed' ? 'Proposed: ' : 'Current: '}</strong>{previewMode === 'proposed' ? pendingReview.proposed : pendingReview.current}</p>
              </div> : null}
              {candidate ? <ThreePreview spec={previewSpec} candidate={candidate} autoRotate={!acceptedDirectionId} interactive /> : null}
              <div className="comparison-preview__body">
                <div className={`comparison-choice ${acceptedDirection ? 'is-accepted' : ''}`}>
                  <Check size={16} />
                  <div>
                    <span>{acceptedDirection ? 'Family direction chosen' : 'What you are looking at'}</span>
                    <strong>{acceptedDirection?.label ?? selectedDirection?.label ?? 'Select a direction'}</strong>
                    <small>{acceptedDirection ? `${directionRatings[acceptedDirection.directionId] ?? 0} stars. Other directions are locked. Resolve any refinement proposal, then continue to Review & Save.` : 'Click a direction card or its stars to update this preview. Rating is separate from choosing.'}</small>
                  </div>
                </div>
                {pendingReview ? <div className="refinement-decision">
                  <p>The proposal changes the handle end. Your current family changes only when you accept it.</p>
                  <div className="button-row">
                    <button type="button" className="primary-button" disabled={isWorking} onClick={() => void decidePatch(true)}>Accept refinement</button>
                    <button type="button" className="secondary-button" disabled={isWorking} onClick={() => void decidePatch(false)}>Reject refinement</button>
                  </div>
                  <details className="refinement-details">
                    <summary>Technical patch details</summary>
                    {pendingReview.patch.operations.map((operation) => <p key={operation.path}><code>{operation.path}</code><br />{String(operation.before)} → {String(operation.value)}</p>)}
                  </details>
                </div> : null}
                <div className="comparison-preview__actions">
                  {!pendingReview ? <button type="button" className="secondary-button" disabled={!acceptedDirectionId || isWorking || !refinement} onClick={() => void proposeRefinement()}><WandSparkles size={15} /> {refinement ? `Preview: ${refinement.label}` : 'No visible refinement at this quality'}</button> : null}
                  <button type="button" className="primary-button" disabled={!reviewSummary || isWorking || Boolean(pendingReview)} onClick={openReviewSave}><Check size={16} /> Review & Save</button>
                </div>
                {acceptedDirectionId ? <div className="comparison-restart">
                  <p>To choose another direction, restart from your description. This clears this draft’s unsaved choices, ratings, and refinements.</p>
                  <button type="button" className="ghost-button" disabled={isWorking} onClick={() => regenerateDraft(true)}><RefreshCw size={14} /> Restart from description</button>
                </div> : null}
              </div>
            </aside>
          </div>

          {activeChanges.length ? <div className="assisted-change-list"><strong>Accepted refinements</strong>{[...activeChanges].reverse().map((change) => <div key={change.decisionId}>
            <div><span>{refinementLabel(change.acceptedPatch!)}</span><details className="refinement-details"><summary>Technical patch details</summary>{change.acceptedPatch!.map((operation) => <p key={operation.path}><code>{operation.path}</code><br />{String(operation.before)} → {String(operation.value)}</p>)}</details></div>
            <button type="button" className="ghost-button" disabled={isWorking || Boolean(pendingReview)} onClick={() => void revertAcceptedChange(change)}><RotateCcw size={14} /> Revert {change.decisionId.slice(-8)}</button>
          </div>)}</div> : null}
        </div> : null}

        {!reviewSaveOpen ? <details className="schema-editor panel advanced-tools">
          <summary>Advanced / Offline tools <span>Raw family data, manual AI prompt, and schema validation</span></summary>
          <div className="advanced-tools__toolbar">
            <button type="button" className="secondary-button" onClick={copyPrompt}><Clipboard size={16} /> Copy AI prompt</button>
            <button type="button" className="ghost-button" disabled={sourceLocked} onClick={importJson}><FileJson size={15} /> Validate advanced data</button>
          </div>
          <textarea id="create-advanced-family-data" name="advanced-family-data" disabled={sourceLocked} value={jsonValue} onChange={(event) => setJsonValue(event.target.value)} spellCheck={false} aria-label="Advanced family data" />
          <div className="schema-editor__footer"><p>This is the declarative family contract. Normal creation does not require editing it; local validation remains authoritative.</p>{!acceptedDirectionId ? <button type="button" className="primary-button" disabled={isWorking} onClick={createFamily}><Sparkles size={16} /> Save current family & open Studio</button> : null}</div>
        </details> : null}
      </div>
    </section>
  );
}
