import {
  ArrowRight,
  Braces,
  Check,
  Copy,
  GitBranch,
  LockKeyhole,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Split,
  Target,
  UnlockKeyhole
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AppPage, AssetCandidate, LodLevel, VariantAxis } from '../types';
import { LazyContent } from '../components/LazyContent';
import { PageHeader } from '../components/PageHeader';
import { StarRating } from '../components/StarRating';
import { StatusPill } from '../components/StatusPill';
import { ThreePreview } from '../components/LazyThreePreview';
import { createRefinedRound, changeHandheldThesis, patchHandheldCandidate } from '../core/candidates';
import { getHandheldGrammar, getHandheldParameterBounds } from '../core/handheldGrammar';
import { buildChatGptSchemaPrompt } from '../core/prompt';
import { derivePreferenceSummary } from '../core/feedback';
import { useAppState } from '../state/AppState';
import { collectGeometryMetrics, createAssetObject, disposeAssetObject } from '../core/geometry';
import { getGeneratorCapability } from '../core/generators';

const loadProductionInspector = () => import('../components/ProductionInspector');
const loadHandheldDiversityReview = () => import('../components/HandheldDiversityReview');

const reasonOptions = [
  'Silhouette',
  'Proportions',
  'Construction',
  'Material treatment',
  'Detail density',
  'Functional plausibility',
  'Family coherence',
  'Too generic',
  'Too ornate',
  'Too stylized',
  'Too realistic'
];

const parameterLabels: Array<[keyof AssetCandidate['parameters'], string, number, number, number]> = [
  ['length', 'Length', 0.25, 8, 0.01],
  ['width', 'Width', 0.1, 4, 0.01],
  ['thickness', 'Thickness', 0.03, 1.2, 0.01],
  ['headScale', 'Primary mass', 0.5, 1.8, 0.01],
  ['curvature', 'Curvature', 0, 1, 0.01],
  ['bevel', 'Bevel', 0.01, 0.25, 0.005],
  ['ornamentation', 'Ornamentation', 0, 1, 0.01],
  ['wear', 'Surface wear', 0, 1, 0.01],
  ['roughness', 'Roughness', 0.08, 1, 0.01],
  ['silhouetteWeight', 'Silhouette weight', 0.2, 1, 0.01]
];

function axisCombinationCount(axes: VariantAxis[]): number {
  return axes.reduce((total, axis) => total * Math.max(1, axis.selectedValues.length), 1);
}

export function StudioPage({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const { state, activeFamily, actions } = useAppState();
  const [inspectedCandidateId, setInspectedCandidateId] = useState<string>();
  const [compareMode, setCompareMode] = useState(false);
  const [compareLeftId, setCompareLeftId] = useState('');
  const [compareRightId, setCompareRightId] = useState('');
  const [message, setMessage] = useState('Select one direction as the family base, then refine or build it.');
  const [lodLevel, setLodLevel] = useState<LodLevel>(0);
  const [showProductionInspector, setShowProductionInspector] = useState(false);

  const inspectedCandidate = useMemo(() => {
    if (!activeFamily) return undefined;
    return activeFamily.candidates.find((candidate) => candidate.id === inspectedCandidateId)
      ?? activeFamily.candidates.find((candidate) => candidate.id === activeFamily.selectedCandidateId)
      ?? activeFamily.candidates[0];
  }, [activeFamily, inspectedCandidateId]);

  const lodMetrics = useMemo(() => {
    if (!activeFamily || !inspectedCandidate) return [];
    return ([0, 1, 2] as LodLevel[]).map((level) => {
      const object = createAssetObject(activeFamily.spec, inspectedCandidate, activeFamily.spec.generation.representativeVariants[0], level);
      const metrics = collectGeometryMetrics(object);
      disposeAssetObject(object);
      return metrics;
    });
  }, [activeFamily, inspectedCandidate]);

  if (!activeFamily || !inspectedCandidate) {
    return (
      <section>
        <PageHeader title="Family Studio" description="Create or select a family to begin." />
        <div className="empty-state panel">
          <Sparkles size={34} />
          <h2>No active family</h2>
          <p>The studio needs a family specification and at least one generated direction.</p>
          <button type="button" className="primary-button" onClick={() => onNavigate('create')}>Create family</button>
        </div>
      </section>
    );
  }

  const spec = activeFamily.spec;
  const selectedCandidate = activeFamily.candidates.find((candidate) => candidate.id === activeFamily.selectedCandidateId);
  const variantKey = spec.generation.representativeVariants[0];
  const maxRound = Math.max(...activeFamily.candidates.map((candidate) => candidate.generationRound), 1);
  const latestCandidates = activeFamily.candidates.slice(-8);
  const displayCandidates = selectedCandidate && !latestCandidates.some((candidate) => candidate.id === selectedCandidate.id)
    ? [selectedCandidate, ...latestCandidates.slice(-7)]
    : latestCandidates;
  const compareLeft = displayCandidates.find((candidate) => candidate.id === compareLeftId) ?? displayCandidates[0];
  const requestedRight = displayCandidates.find((candidate) => candidate.id === compareRightId);
  const compareRight = requestedRight && requestedRight.id !== compareLeft?.id
    ? requestedRight
    : displayCandidates.find((candidate) => candidate.id !== compareLeft?.id);
  const familyPairwiseCount = state.pairwiseEvents.filter((event) => event.familyId === activeFamily.id).length;
  const preferenceSummary = derivePreferenceSummary(activeFamily, state.ratings, state.pairwiseEvents);
  const productionCapability = getGeneratorCapability(spec.family.classification.archetype);

  const rateCandidate = (candidate: AssetCandidate, stars: number) => {
    actions.rateCandidate(activeFamily.id, candidate.id, stars, candidate.reasonTags);
  };

  const toggleReason = (candidate: AssetCandidate, reason: string) => {
    const next = candidate.reasonTags.includes(reason)
      ? candidate.reasonTags.filter((item) => item !== reason)
      : [...candidate.reasonTags, reason];
    actions.rateCandidate(activeFamily.id, candidate.id, candidate.rating || 3, next);
  };

  const selectCandidate = (candidate: AssetCandidate) => {
    actions.selectCandidate(activeFamily.id, candidate.id);
    setInspectedCandidateId(candidate.id);
    setMessage(`${candidate.name} is now the family base. This records selection evidence without changing canonical family identity.`);
  };

  const refine = () => {
    const base = selectedCandidate ?? inspectedCandidate;
    const nextRound = createRefinedRound(spec, base, base.reasonTags, maxRound + 1);
    actions.appendCandidates(activeFamily.id, nextRound);
    setInspectedCandidateId(nextRound[0]?.id);
    setMessage(`Generated refinement round ${maxRound + 1} from ${base.name}. Earlier directions remain available as immutable branches.`);
  };

  const patchParameter = (key: keyof AssetCandidate['parameters'], value: number) => {
    const patch = { parameters: { ...inspectedCandidate.parameters, [key]: value } };
    const next = inspectedCandidate.grammar ? patchHandheldCandidate(spec, inspectedCandidate, patch) : inspectedCandidate;
    actions.patchCandidate(activeFamily.id, inspectedCandidate.id, patch);
    setInspectedCandidateId(next.id);
  };

  const toggleAxisValue = (axisKey: string, value: string) => {
    const nextSpec = structuredClone(spec);
    nextSpec.family.variantAxes = nextSpec.family.variantAxes.map((axis) => {
      if (axis.key !== axisKey) return axis;
      const selectedValues = axis.selectedValues.includes(value)
        ? axis.selectedValues.filter((item) => item !== value)
        : [...axis.selectedValues, value];
      return { ...axis, selectedValues: selectedValues.length > 0 || !axis.required ? selectedValues : axis.selectedValues };
    });
    const construction = nextSpec.family.variantAxes.find((axis) => axis.key === 'construction');
    const condition = nextSpec.family.variantAxes.find((axis) => axis.key === 'condition');
    nextSpec.generation.representativeVariants = nextSpec.family.classification.archetype === 'axe'
      ? [
          ['bound-stone', 'used'],
          ['forged-iron', 'used'],
          ['forged-steel', 'new']
        ].filter(([material, state]) => construction?.selectedValues.includes(material) && (condition?.selectedValues.includes(state) ?? true)).map(([material, state]) => `${material}-${state}`)
      : (construction?.selectedValues ?? ['base']).slice(0, 3).map((material, index) => {
          const state = condition?.selectedValues[index] ?? condition?.selectedValues[0] ?? 'new';
          return `${material}-${state}`;
        });
    if (nextSpec.generation.representativeVariants.length === 0) nextSpec.generation.representativeVariants = [...spec.generation.representativeVariants];
    nextSpec.updatedAt = new Date().toISOString();
    actions.updateSpec(activeFamily.id, nextSpec);
  };

  const recordPairwise = (choice: 'left' | 'right' | 'same' | 'skip') => {
    if (!compareLeft || !compareRight) return;
    actions.recordPairwise({
      familyId: activeFamily.id,
      leftCandidateId: compareLeft.id,
      rightCandidateId: compareRight.id,
      choice
    });
    const label = choice === 'left' ? compareLeft.name : choice === 'right' ? compareRight.name : choice === 'same' ? 'an equal preference' : 'a skipped comparison';
    setMessage(`Recorded ${label}. Pairwise evidence ranks proposals without silently changing compiler behavior.`);
  };

  const copyRefinementPrompt = async () => {
    const prompt = buildChatGptSchemaPrompt(
      `Refine this family while preserving its locked DNA. Preferred candidate: ${inspectedCandidate.name}. Rating: ${inspectedCandidate.rating || 'unrated'}. Feedback tags: ${inspectedCandidate.reasonTags.join(', ') || 'none'}.`,
      spec
    );
    await navigator.clipboard.writeText(prompt);
    setMessage('A schema-constrained ChatGPT refinement prompt was copied. Import the returned JSON from Create.');
  };

  return (
    <section>
      <PageHeader
        title="Family Studio"
        description="Compare controlled directions, record preference evidence, preserve family DNA, and promote one direction into production."
        actions={(
          <>
            <button type="button" className={`secondary-button ${compareMode ? 'is-active' : ''}`} onClick={() => setCompareMode((value) => !value)}><Split size={16} /> Compare</button>
            <button type="button" className="secondary-button" onClick={copyRefinementPrompt}><Copy size={16} /> ChatGPT refinement</button>
            <button type="button" className="secondary-button" onClick={() => { actions.createChildFamily(activeFamily.id, inspectedCandidate.id); setMessage(`Created an independent child family from ${inspectedCandidate.name}.`); }}><GitBranch size={16} /> Create child family</button>
            {productionCapability?.stage === 'realtime-production' && !inspectedCandidate.grammar ? <button type="button" className={`secondary-button ${showProductionInspector ? 'is-active' : ''}`} onClick={() => setShowProductionInspector((value) => !value)}><SlidersHorizontal size={16} /> Production inspection</button> : null}
            <button type="button" className="primary-button" onClick={() => onNavigate('validate')}><ArrowRight size={16} /> Validate & export</button>
          </>
        )}
      />

      <div className="studio-heading panel">
        <div>
          <div className="studio-heading__identity">
            <StatusPill tone={activeFamily.selectedCandidateId ? 'success' : 'accent'}>{activeFamily.status.replaceAll('-', ' ')}</StatusPill>
            <code>{spec.family.familySlug}</code>
          </div>
          <h2>{spec.family.displayName}</h2>
          <p>{spec.family.summary}</p>
        </div>
        <div className="studio-heading__stats">
          <div><strong>{activeFamily.candidates.length}</strong><span>candidates</span></div>
          <div><strong>{maxRound}</strong><span>rounds</span></div>
          <div><strong>{axisCombinationCount(spec.family.variantAxes)}</strong><span>selected combinations</span></div>
          <div><strong>{spec.family.familyDna.mutationBudget.toFixed(2)}</strong><span>mutation budget</span></div>
        </div>
      </div>

      {activeFamily.candidates.some((candidate) => candidate.grammar) ? <LazyContent key={activeFamily.id} load={loadHandheldDiversityReview} label="structural diversity review" componentProps={{ spec, candidates: activeFamily.candidates }} /> : null}

      <div className={`candidate-gallery ${compareMode ? 'is-compare' : ''}`}>
        {displayCandidates.map((candidate) => (
          <article
            key={candidate.id}
            className={`candidate-card panel ${candidate.id === inspectedCandidate.id ? 'is-inspected' : ''} ${candidate.selected ? 'is-selected' : ''}`}
            onMouseEnter={() => setInspectedCandidateId(candidate.id)}
          >
            <button type="button" className="candidate-card__preview" onClick={() => setInspectedCandidateId(candidate.id)} aria-label={`Inspect ${candidate.name}`}>
              <ThreePreview spec={spec} candidate={candidate} variantKey={variantKey} compact interactive={false} showGrid={false} />
              <span className="candidate-card__round">R{candidate.generationRound}</span>
              {candidate.selected ? <span className="candidate-card__selected"><Check size={13} /> Family base</span> : null}
            </button>
            <div className="candidate-card__body">
              <div className="candidate-card__title"><div><h3>{candidate.name}</h3><p>{candidate.direction}</p></div><StarRating value={candidate.rating} onChange={(stars) => rateCandidate(candidate, stars)} /></div>
              <div className="reason-tags reason-tags--compact">
                {reasonOptions.slice(0, 7).map((reason) => (
                  <button key={reason} type="button" className={candidate.reasonTags.includes(reason) ? 'is-active' : ''} onClick={() => toggleReason(candidate, reason)}>{reason}</button>
                ))}
              </div>
              <button type="button" className={candidate.selected ? 'secondary-button candidate-card__action' : 'primary-button candidate-card__action'} onClick={() => selectCandidate(candidate)}>
                {candidate.selected ? <><Check size={15} /> Selected base</> : <><Target size={15} /> Use this direction</>}
              </button>
            </div>
          </article>
        ))}
      </div>

      {compareMode && compareLeft && compareRight ? (
        <div className="pairwise-panel panel">
          <div className="panel-heading">
            <div><span>Pairwise comparison</span><strong>Which direction is closer?</strong></div>
            <StatusPill tone="accent">{familyPairwiseCount} recorded</StatusPill>
          </div>
          <div className="pairwise-body">
            <div className="pairwise-choice">
              <select value={compareLeft.id} onChange={(event) => setCompareLeftId(event.target.value)}>
                {displayCandidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name} · R{candidate.generationRound}</option>)}
              </select>
              <div className="pairwise-preview"><ThreePreview spec={spec} candidate={compareLeft} variantKey={variantKey} compact interactive={false} showGrid={false} /></div>
              <strong>{compareLeft.name}</strong>
            </div>
            <div className="pairwise-vs">VS</div>
            <div className="pairwise-choice">
              <select value={compareRight.id} onChange={(event) => setCompareRightId(event.target.value)}>
                {displayCandidates.filter((candidate) => candidate.id !== compareLeft.id).map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name} · R{candidate.generationRound}</option>)}
              </select>
              <div className="pairwise-preview"><ThreePreview spec={spec} candidate={compareRight} variantKey={variantKey} compact interactive={false} showGrid={false} /></div>
              <strong>{compareRight.name}</strong>
            </div>
          </div>
          <div className="pairwise-actions">
            <button type="button" className="primary-button" onClick={() => recordPairwise('left')}>Left is closer</button>
            <button type="button" className="secondary-button" onClick={() => recordPairwise('same')}>Same</button>
            <button type="button" className="secondary-button" onClick={() => recordPairwise('skip')}>Skip</button>
            <button type="button" className="primary-button" onClick={() => recordPairwise('right')}>Right is closer</button>
          </div>
        </div>
      ) : null}

      <div className="preference-panel panel">
        <div className="panel-heading">
          <div><span>Inspectable preference profile</span><strong>Proposal-ranking evidence</strong></div>
          <div className="preference-panel__actions"><StatusPill tone={preferenceSummary.confidence === 'high' ? 'success' : preferenceSummary.confidence === 'none' ? 'neutral' : 'accent'}>{preferenceSummary.confidence} confidence · {preferenceSummary.evidenceCount} evidence</StatusPill><button type="button" className="ghost-button" onClick={() => actions.clearFamilyFeedback(activeFamily.id)}>Reset learning</button></div>
        </div>
        <p>{preferenceSummary.note}</p>
        <div className="preference-signals">
          {preferenceSummary.signals.length > 0 ? preferenceSummary.signals.map((signal) => (
            <div key={signal.key}><strong>Prefer {signal.direction} {signal.label}</strong><span>{Math.round(signal.strength * 100)}% signal · {signal.baseline.toFixed(2)} → {signal.preferred.toFixed(2)}</span></div>
          )) : <div className="preference-signals__empty">Rate directions or record pairwise choices to derive inspectable ranking signals.</div>}
        </div>
      </div>

      <div className="studio-workspace">
        <div className="studio-preview panel">
          <div className="panel-heading">
            <div><span>Interactive production preview</span><strong>{inspectedCandidate.name}</strong></div>
            <div className="preview-toolbar"><StatusPill tone="neutral">seed {inspectedCandidate.seed}</StatusPill><StatusPill tone="accent">{variantKey}</StatusPill></div>
          </div>
          <div className="lod-toolbar" aria-label="Preview level of detail">
            {([0, 1, 2] as LodLevel[]).map((level) => <button key={level} type="button" aria-pressed={lodLevel === level} className={lodLevel === level ? 'is-active' : ''} onClick={() => setLodLevel(level)}>LOD{level}<span>{lodMetrics[level]?.triangleCount.toLocaleString() ?? '—'} tris</span></button>)}
          </div>
          <ThreePreview spec={spec} candidate={inspectedCandidate} variantKey={variantKey} lodLevel={lodLevel} autoRotate={false} interactive />
          <div className="lod-comparison-strip" aria-label="LOD comparison">
            {([0, 1, 2] as LodLevel[]).map((level) => <div key={level}><ThreePreview spec={spec} candidate={inspectedCandidate} variantKey={variantKey} lodLevel={level} compact interactive={false} showGrid={false} /><span>LOD{level} · {lodMetrics[level]?.vertexCount.toLocaleString()} vertices</span></div>)}
          </div>
          <div className="preview-evidence">
            <span><LockKeyhole size={14} /> Fixed seed</span>
            <span><GitBranch size={14} /> Candidate-local parameters</span>
            <span><Braces size={14} /> Schema-backed</span>
          </div>
        </div>

        <aside className="inspector panel">
          <div className="panel-heading"><div><span>Direction inspector</span><strong>Controlled parameters</strong></div><SlidersHorizontal size={17} /></div>
          {inspectedCandidate.grammar ? <label className="field-label">Structural thesis<select aria-label="Structural thesis" value={inspectedCandidate.grammar.directionId} onChange={(event) => {
            const next = changeHandheldThesis(spec, inspectedCandidate, event.target.value, maxRound + 1);
            actions.appendCandidates(activeFamily.id, [next]); setInspectedCandidateId(next.id);
            setMessage(`Explicitly changed thesis to ${next.name}. Earlier candidates remain available.`);
          }}>{getHandheldGrammar(spec.family.classification.archetype)?.directions.map((direction) => <option key={direction.id} value={direction.id}>{direction.name}</option>)}</select></label> : null}
          <div className="parameter-list">
            {parameterLabels.map(([key, label, min, max, step]) => {
              const value = inspectedCandidate.parameters[key];
              const bounds = inspectedCandidate.grammar ? getHandheldParameterBounds(inspectedCandidate, key) : { min, max };
              return (
                <label key={key}>
                  <span><strong>{label}</strong><output>{value.toFixed(2)}</output></span>
                  <input type="range" aria-label={label} min={bounds.min} max={bounds.max} step={Math.min(step, (bounds.max - bounds.min) / 100)} value={value} onChange={(event) => patchParameter(key, Number(event.target.value))} />
                </label>
              );
            })}
          </div>
          <div className="reason-tags">
            <span className="field-label">Review signals</span>
            {reasonOptions.map((reason) => (
              <button key={reason} type="button" className={inspectedCandidate.reasonTags.includes(reason) ? 'is-active' : ''} onClick={() => toggleReason(inspectedCandidate, reason)}>{reason}</button>
            ))}
          </div>
          <button type="button" className="primary-button inspector__refine" onClick={refine}><RefreshCw size={15} /> Generate refinement round</button>
        </aside>

        <aside className="family-dna panel">
          <div className="panel-heading"><div><span>Family DNA</span><strong>Locked lineage contract</strong></div><LockKeyhole size={17} /></div>
          <div className="dna-section"><span className="field-label">Shared parts</span><div className="token-list">{spec.family.familyDna.parts.map((part) => <span key={part}>{part}</span>)}</div></div>
          <div className="dna-section"><span className="field-label">Required sockets</span><div className="token-list token-list--green">{spec.family.familyDna.requiredSockets.map((socket) => <span key={socket}>{socket}</span>)}</div></div>
          <div className="dna-section"><span className="field-label">Locked properties</span><div className="dna-lock-list">{spec.family.familyDna.lockedProperties.map((property) => <div key={property}><LockKeyhole size={13} /><span>{property}</span></div>)}</div></div>
          <div className="dna-section"><span className="field-label">Silhouette rules</span><ul>{spec.family.familyDna.silhouetteRules.map((rule) => <li key={rule}>{rule}</li>)}</ul></div>
          <div className="mutation-meter"><span><UnlockKeyhole size={14} /> Variant freedom</span><div><i style={{ width: `${spec.family.familyDna.mutationBudget * 100}%` }} /></div><strong>{Math.round(spec.family.familyDna.mutationBudget * 100)}%</strong></div>
        </aside>

        <div className="variant-matrix panel">
          <div className="panel-heading"><div><span>Variant matrix</span><strong>Build only useful combinations</strong></div><StatusPill tone={axisCombinationCount(spec.family.variantAxes) > 12 ? 'warning' : 'success'}>{axisCombinationCount(spec.family.variantAxes)} combinations</StatusPill></div>
          <div className="axis-grid">
            {spec.family.variantAxes.map((axis) => (
              <div key={axis.key} className="axis-card">
                <div><strong>{axis.label}</strong><span>{axis.required ? 'Required' : 'Optional'} · {axis.selectedValues.length}/{axis.values.length} selected</span></div>
                <div className="axis-values">
                  {axis.values.map((value) => (
                    <button key={value} type="button" className={axis.selectedValues.includes(value) ? 'is-selected' : ''} onClick={() => toggleAxisValue(axis.key, value)}>
                      {axis.selectedValues.includes(value) ? <Check size={13} /> : null}{value}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className="representative-builds">
            <span className="field-label">Representative builds</span>
            <div>{spec.generation.representativeVariants.map((variant) => <code key={variant}>{variant}</code>)}</div>
          </div>
        </div>
        {showProductionInspector ? <LazyContent load={loadProductionInspector} label="production inspection" componentProps={{ spec, candidate: inspectedCandidate }} /> : null}
      </div>

      <div className="message-line message-line--floating"><Check size={15} /> {message}</div>
    </section>
  );
}
