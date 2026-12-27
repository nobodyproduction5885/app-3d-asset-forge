import { Boxes, Check, CircleDot, Grid3X3, Layers3, ScanLine, ShieldCheck } from 'lucide-react';
import { startTransition, useEffect, useMemo, useState } from 'react';
import type { AssetCandidate, AssetFamilySpec, LodLevel, ProductionAssetState, TextureChannel } from '../types';
import { ThreePreview } from './LazyThreePreview';
import { StatusPill } from './StatusPill';
import { productionSelectionForRepresentative } from '../core/productionSelection';

type Overlay = 'none' | 'uv-checker' | 'normals-tangents' | 'pivot' | 'sockets' | 'colliders';
type InspectorMode = 'asset' | 'family-board' | 'channels';

const overlays: Array<{ id: Overlay; label: string }> = [
  { id: 'none', label: 'Material' },
  { id: 'uv-checker', label: 'UV / checker' },
  { id: 'normals-tangents', label: 'Normals / tangents' },
  { id: 'pivot', label: 'Pivot' },
  { id: 'sockets', label: 'Sockets' },
  { id: 'colliders', label: 'Colliders' }
];

const reviewDimensions = ['Family coherence', 'Construction readability', 'Silhouette quality', 'Functional plausibility', 'Material quality', 'Detail density', 'Thumbnail readability', 'Condition plausibility'];

interface ChannelPreview {
  materialId: string;
  channel: TextureChannel;
  colorSpace: string;
  checksum: string;
  url: string;
}

function statesFor(spec: AssetFamilySpec): ProductionAssetState[] {
  return ['foundation', 'wall'].includes(spec.family.classification.archetype)
    ? ['complete', 'construction-frame', 'damaged']
    : ['complete'];
}

export default function ProductionInspector({ spec, candidate }: { spec: AssetFamilySpec; candidate: AssetCandidate }) {
  const [mode, setMode] = useState<InspectorMode>('asset');
  const [variantKey, setVariantKey] = useState(spec.generation.representativeVariants[0] ?? 'base');
  const [assetState, setAssetState] = useState<ProductionAssetState>('complete');
  const [lod, setLod] = useState<LodLevel>(0);
  const [overlay, setOverlay] = useState<Overlay>('none');
  const [channelPreviews, setChannelPreviews] = useState<ChannelPreview[]>([]);
  const [channelStatus, setChannelStatus] = useState('Open channel inspection to generate bounded deterministic previews.');
  const [reviewed, setReviewed] = useState<string[]>([]);
  const states = statesFor(spec);
  const effectiveVariant = spec.generation.representativeVariants.includes(variantKey) ? variantKey : (spec.generation.representativeVariants[0] ?? 'base');
  const effectiveState = states.includes(assetState) ? assetState : 'complete';
  const construction = spec.family.variantAxes.find((axis) => axis.key === 'construction');
  const conditions = spec.family.variantAxes.find((axis) => axis.key === 'condition');

  useEffect(() => {
    if (mode !== 'channels') return;
    let active = true;
    const urls: string[] = [];
    void import('../core/materialPipeline').then(async ({ buildProductionMaterials, materialInputsForAsset }) => {
      const selection = productionSelectionForRepresentative(spec.family.classification.archetype, effectiveVariant, effectiveState);
      const assets = await buildProductionMaterials(materialInputsForAsset(spec.family.classification.archetype, selection), candidate.seed);
      if (!active) return;
      const previews = assets.flatMap((material) => material.textures.map((texture) => {
        const url = URL.createObjectURL(new Blob([texture.bytes.buffer as ArrayBuffer], { type: 'image/png' }));
        urls.push(url);
        return { materialId: material.record.id, channel: texture.record.channel, colorSpace: texture.record.colorSpace, checksum: texture.record.checksum, url };
      }));
      setChannelPreviews(previews);
      setChannelStatus(`${previews.length} maps decoded from final PNG bytes; object URLs are released when this view closes.`);
    }).catch((error: unknown) => setChannelStatus(error instanceof Error ? `Channel generation blocked: ${error.message}` : 'Channel generation blocked.'));
    return () => {
      active = false;
      urls.forEach(URL.revokeObjectURL);
    };
  }, [candidate.seed, effectiveState, effectiveVariant, mode, spec.family.classification.archetype]);

  const matrixRows = useMemo(() => construction?.values.map((constructionValue) => ({
    construction: constructionValue,
    conditions: conditions?.values.map((condition) => ({ condition, selected: spec.generation.representativeVariants.includes(`${constructionValue}-${condition}`) })) ?? []
  })) ?? [], [conditions?.values, construction?.values, spec.generation.representativeVariants]);

  return (
    <section className="production-inspector panel" aria-label="Realtime production inspector">
      <div className="panel-heading production-inspector__heading">
        <div><span>Realtime production</span><strong>Game-ready family inspection</strong></div>
        <div className="production-stage"><StatusPill tone="success">realtime-production</StatusPill><span>ceiling: game-ready</span></div>
      </div>

      <div className="production-flow" aria-label="Production inspection sequence">
        {['variant', 'state', 'LOD', 'geometry', 'UV/tangent', 'materials', 'textures', 'pivot/sockets/colliders', 'family review', 'provenance'].map((step) => <span key={step}>{step}</span>)}
      </div>

      <div className="production-inspector__toolbar">
        <div className="segmented-control" aria-label="Production inspector mode">
          <button type="button" className={mode === 'asset' ? 'is-active' : ''} onClick={() => setMode('asset')}><CircleDot size={14} /> Asset</button>
          <button type="button" className={mode === 'family-board' ? 'is-active' : ''} onClick={() => setMode('family-board')}><Grid3X3 size={14} /> Preview matrix</button>
          <button type="button" className={mode === 'channels' ? 'is-active' : ''} onClick={() => { setChannelStatus('Generating deterministic 64px inspection maps…'); setMode('channels'); }}><Layers3 size={14} /> Channels</button>
        </div>
        <label><span>Variant</span><select value={effectiveVariant} onChange={(event) => { setChannelStatus('Generating deterministic 64px inspection maps…'); setVariantKey(event.target.value); }}>{spec.generation.representativeVariants.map((variant) => <option key={variant}>{variant}</option>)}</select></label>
        <label><span>State</span><select value={effectiveState} onChange={(event) => setAssetState(event.target.value as ProductionAssetState)}>{states.map((state) => <option key={state}>{state}</option>)}</select></label>
        <label><span>LOD</span><select value={lod} onChange={(event) => setLod(Number(event.target.value) as LodLevel)}>{([0, 1, 2] as LodLevel[]).map((level) => <option key={level} value={level}>LOD{level}</option>)}</select></label>
      </div>

      {mode === 'asset' ? (
        <div className="production-asset-view">
          <ThreePreview spec={spec} candidate={candidate} variantKey={effectiveVariant} assetState={effectiveState} lodLevel={lod} quality="game-ready" overlay={overlay} interactive autoRotate={false} />
          <div className="overlay-toolbar" aria-label="Production overlays">{overlays.map((item) => <button type="button" key={item.id} className={overlay === item.id ? 'is-active' : ''} onClick={() => setOverlay(item.id)}>{item.label}</button>)}</div>
        </div>
      ) : null}

      {mode === 'family-board' ? (
        <div><p className="review-boundary"><Grid3X3 size={14} /> This matrix is an exploratory live preview, not synchronized review evidence. Build a v3 forgepack in Validate &amp; export to render the genuine shared-camera family board from final LOD0 GLB bytes and embedded PBR textures.</p><div className="family-board-grid">
          {spec.generation.representativeVariants.map((variant) => <figure key={variant}><ThreePreview spec={spec} candidate={candidate} variantKey={variant} assetState="complete" lodLevel={lod} quality="game-ready" compact interactive={false} showGrid={false} /><figcaption><strong>{variant}</strong><span>exploratory preview only · LOD{lod}</span></figcaption></figure>)}
        </div></div>
      ) : null}

      {mode === 'channels' ? (
        <div className="channel-inspector"><p><ScanLine size={15} /> {channelStatus}</p><div className="channel-grid">{channelPreviews.map((preview) => <figure key={`${preview.materialId}:${preview.channel}`}><img src={preview.url} alt={`${preview.materialId} ${preview.channel}`} /><figcaption><strong>{preview.materialId}</strong><span>{preview.channel} · {preview.colorSpace}</span><code>{preview.checksum.slice(0, 12)}</code></figcaption></figure>)}</div></div>
      ) : null}

      <div className="production-contract-grid">
        <div>
          <span className="field-label">Construction × condition matrix</span>
          <div className="condition-matrix">{matrixRows.map((row) => <div key={row.construction}><strong>{row.construction}</strong>{row.conditions.map((item) => <span key={item.condition} className={item.selected ? 'is-selected' : ''}>{item.selected ? <Check size={12} /> : null}{item.condition}</span>)}</div>)}</div>
        </div>
        <div>
          <span className="field-label">Independent family review</span>
          <div className="review-dimensions">{reviewDimensions.map((dimension) => <button type="button" key={dimension} className={reviewed.includes(dimension) ? 'is-reviewed' : ''} onClick={() => startTransition(() => setReviewed((current) => current.includes(dimension) ? current.filter((entry) => entry !== dimension) : [...current, dimension]))}>{reviewed.includes(dimension) ? <Check size={12} /> : null}{dimension}</button>)}</div>
          <p className="review-boundary"><ShieldCheck size={14} /> Review controls record human attention only. Automated technical eligibility, human art approval, native-engine acceptance, and project acceptance remain separate.</p>
        </div>
      </div>
      <div className="gate-boundaries production-gates"><span><strong>Technical</strong>evaluated during v3 rebuild</span><span><strong>Human art</strong>pending</span><span><strong>Unity / Unreal</strong>pending #2 / #3</span><span><strong>Project</strong>pending consumer review</span></div>
      <div className="production-resource-note"><Boxes size={14} /> Inspection canvases, textures, and object URLs are mounted only for the selected view and disposed on view change.</div>
    </section>
  );
}
