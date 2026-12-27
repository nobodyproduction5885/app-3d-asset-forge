import { ArrowLeft, CheckCircle2, Sparkles } from 'lucide-react';
import type { CreateReviewSummary } from '../core/createReview';

export function CreateReviewPanel({ summary, busy, onBack, onSave }: {
  summary: CreateReviewSummary;
  busy: boolean;
  onBack: () => void;
  onSave: () => void;
}) {
  return <section className="panel create-review-panel" aria-label="Review and save family">
    <div className="panel-heading"><div><span>Review & Save</span><strong>Confirm the family that will be added to this workspace</strong></div><CheckCircle2 size={18} /></div>
    <div className="create-review-grid">
      <div className="create-review-identity">
        <span>Family</span><strong>{summary.familyName}</strong><p>{summary.familySummary}</p>
      </div>
      <div><span>Chosen direction</span><strong>{summary.directionLabel}</strong><small>{summary.rating} / 5 stars</small></div>
      <div><span>Target</span><strong>{summary.targetProfile}</strong><small>{summary.quality}</small></div>
      <div><span>Workspace destination</span><strong>{summary.destination}</strong></div>
      <div className="create-review-refinements"><span>Accepted refinements</span>{summary.refinements.length ? <ul>{summary.refinements.map((item) => <li key={item}>{item}</li>)}</ul> : <strong>None</strong>}</div>
    </div>
    <div className="create-review-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={onBack}><ArrowLeft size={15} /> Back to refine</button>
      <button type="button" className="primary-button" disabled={busy} onClick={onSave}><Sparkles size={16} /> Save family & open Studio</button>
    </div>
  </section>;
}
