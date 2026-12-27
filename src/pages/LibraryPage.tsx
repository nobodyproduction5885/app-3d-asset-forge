import { ArrowRight, Boxes, CheckCircle2, Clock3, Plus, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { AppPage } from '../types';
import { PageHeader } from '../components/PageHeader';
import { StatusPill } from '../components/StatusPill';
import { ThreePreview } from '../components/LazyThreePreview';
import { useAppState } from '../state/AppState';
import { getGeneratorCapability } from '../core/generators';

export function LibraryPage({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  const { state, actions } = useAppState();
  const [pendingDeleteFamilyId, setPendingDeleteFamilyId] = useState<string>();
  const selectedCount = state.families.filter((family) => family.selectedCandidateId).length;
  const validatedCount = state.families.filter((family) => family.status === 'validated' || family.status === 'published').length;
  return (
    <section>
      <PageHeader
        title="Asset family library"
        description="Canonical families, controlled variants, validation status, and project mappings in one local workspace."
        actions={<button type="button" className="primary-button" onClick={() => onNavigate('create')}><Plus size={16} /> Create family</button>}
      />
      <div className="summary-strip">
        <div><Boxes size={18} /><strong>{state.families.length}</strong><span>Families</span></div>
        <div><Sparkles size={18} /><strong>{selectedCount}</strong><span>Directions selected</span></div>
        <div><ShieldCheck size={18} /><strong>{validatedCount}</strong><span>Validated</span></div>
        <div><Clock3 size={18} /><strong>{state.builds.length}</strong><span>Build records</span></div>
      </div>
      <div className="family-library">
        {state.families.map((family) => {
          const candidate = family.candidates.find((item) => item.id === family.selectedCandidateId) ?? family.candidates[0];
          const buildCount = family.buildIds.length;
          const latestBuild = state.builds.find((build) => build.familyId === family.id && build.manifest.schemaVersion !== '1.0');
          const thumbnailVariant = latestBuild?.manifest.schemaVersion === '2.0' || latestBuild?.manifest.schemaVersion === '3.0' ? latestBuild.manifest.variants[0] : undefined;
          const thumbnail = thumbnailVariant?.evidence.find((item) => item.kind === 'thumbnail');
          const capability = getGeneratorCapability(family.spec.family.classification.archetype);
          return (
            <article key={family.id} className={`family-row ${state.activeFamilyId === family.id ? 'is-active' : ''}`}>
              <button type="button" className="family-row__preview" onClick={() => { actions.setActiveFamily(family.id); onNavigate('studio'); }} aria-label={`Open ${family.spec.family.displayName}`}>
                {candidate ? <ThreePreview spec={family.spec} candidate={candidate} variantKey={thumbnailVariant?.variantKey} compact interactive={false} showGrid={false} /> : <div className="preview-placeholder" />}
                <span className={`canonical-thumbnail-state ${thumbnail ? 'is-complete' : ''}`}>{thumbnail ? `Canonical thumbnail rerender · ${thumbnail.checksum.slice(0, 10)}` : 'Canonical thumbnail pending'}</span>
              </button>
              <div className="family-row__body">
                <div className="family-row__title">
                  <div>
                    <h2>{family.spec.family.displayName}</h2>
                    <code>{family.spec.family.familySlug}</code>
                  </div>
                  <StatusPill tone={family.status === 'validated' ? 'success' : family.selectedCandidateId ? 'accent' : 'neutral'}>{family.status.replaceAll('-', ' ')}</StatusPill>
                </div>
                <p>{family.spec.family.summary}</p>
                <div className="family-row__metadata">
                  <span>{family.spec.family.classification.kind}</span>
                  <span>{family.spec.family.classification.archetype}</span>
                  {family.parentFamilyId ? <span>child lineage</span> : <span>root lineage</span>}
                  <span>{family.spec.family.variantAxes.length} variant axes</span>
                  <span>{family.candidates.length} directions</span>
                  <span>{buildCount} builds</span>
                  <span>{capability?.stage ?? 'planning-only'} → {capability?.supportedQualityCeiling ?? 'none'}</span>
                  <span>{family.spec.generation.representativeVariants.length} representative variants</span>
                </div>
                <div className="library-gates">
                  <span><strong>Technical</strong>{latestBuild?.manifest.approvalStatus ?? 'not run'}</span>
                  <span><strong>Human</strong>{latestBuild?.manifest.schemaVersion === '3.0' ? latestBuild.manifest.humanArtApproval : 'pending'}</span>
                  <span><strong>Engine</strong>{latestBuild?.manifest.schemaVersion === '3.0' ? latestBuild.manifest.nativeEngineAcceptance : 'pending'}</span>
                  <span><strong>Project</strong>{latestBuild?.manifest.schemaVersion === '3.0' ? latestBuild.manifest.projectAcceptance : 'pending'}</span>
                </div>
                <div className="family-row__footer">
                  <div className="capability-list">
                    {family.spec.family.classification.capabilities.slice(0, 4).map((capability) => <span key={capability}>{capability}</span>)}
                  </div>
                  <div className="family-row__actions">
                    <button type="button" className="text-button" onClick={() => { actions.setActiveFamily(family.id); onNavigate('studio'); }}>
                      Open studio <ArrowRight size={15} />
                    </button>
                    {pendingDeleteFamilyId === family.id ? (
                      <>
                        <button type="button" className="ghost-button" onClick={() => setPendingDeleteFamilyId(undefined)} aria-label={`Cancel deleting ${family.spec.family.displayName}`}><X size={15} /> Cancel</button>
                        <button type="button" className="danger-button" onClick={() => { actions.deleteFamily(family.id); setPendingDeleteFamilyId(undefined); }} aria-label={`Confirm delete ${family.spec.family.displayName}`}><Trash2 size={15} /> Confirm delete</button>
                      </>
                    ) : (
                      <button type="button" className="ghost-button" onClick={() => setPendingDeleteFamilyId(family.id)} aria-label={`Delete ${family.spec.family.displayName}`}><Trash2 size={15} /> Delete</button>
                    )}
                  </div>
                </div>
              </div>
              <div className="family-row__status">
                <span className={family.selectedCandidateId ? 'is-complete' : ''}><CheckCircle2 size={15} /> Direction</span>
                <span className={buildCount > 0 ? 'is-complete' : ''}><CheckCircle2 size={15} /> Build</span>
                <span className={family.status === 'validated' ? 'is-complete' : ''}><CheckCircle2 size={15} /> Validation</span>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
