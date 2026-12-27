import { Ban, Check } from 'lucide-react';
import type { ModelAssistanceResult } from '../core/modelAssistance';
import { StarRating } from './StarRating';

interface AssistedDirectionCardProps {
  direction: ModelAssistanceResult['directions'][number];
  selected: boolean;
  accepted: boolean;
  locked: boolean;
  busy: boolean;
  rejected: boolean;
  rating: number;
  thumbnail?: string;
  thumbnailState?: 'idle' | 'rendering' | 'ready' | 'error';
  onPreview: () => void;
  onRate: (rating: number) => void;
  onDecide: (outcome: 'accepted' | 'rejected') => void;
}

export function AssistedDirectionCard({ direction, selected, accepted, locked, busy, rejected, rating, thumbnail, thumbnailState = 'idle', onPreview, onRate, onDecide }: AssistedDirectionCardProps) {
  const disabled = locked || accepted || busy;
  const canDecide = !disabled && rating > 0;
  const thumbnailMessage = thumbnailState === 'error' ? 'Static preview unavailable' : thumbnailState === 'rendering' ? 'Rendering static preview…' : 'Static preview pending';
  return (
    <article className={`direction-card ${selected ? 'is-selected' : ''} ${accepted ? 'is-accepted' : ''} ${locked ? 'is-locked' : ''} ${rejected ? 'is-rejected' : ''}`} aria-label={direction.label}>
      <button type="button" className="direction-card__summary" disabled={disabled} aria-pressed={selected} onClick={() => { if (!disabled) onPreview(); }}>
        <span className="direction-card__thumbnail" aria-hidden="true">
          {thumbnail ? <img src={thumbnail} alt="" /> : <span>{thumbnailMessage}</span>}
        </span>
        <span className="direction-card__status">{accepted ? 'Chosen direction' : locked ? 'Locked' : selected ? 'Previewing' : 'Preview'}</span>
        <strong>{direction.label}</strong><span>{direction.rationale}</span><small>{direction.directionId}</small>
      </button>
      <StarRating value={rating} onChange={disabled ? undefined : (nextRating) => { if (!disabled) onRate(nextRating); }} size={15} label={`Rate ${direction.label}`} />
      <p className="direction-card__hint">{accepted ? `${rating} stars · this direction will be saved.` : locked ? 'Restart from your description to choose another direction.' : rating ? `${rating} stars · rating alone does not choose it.` : 'Rate this direction to enable a decision.'}</p>
      <div className="button-row">
        <button type="button" className="primary-button" disabled={!canDecide} onClick={() => { if (canDecide) onDecide('accepted'); }}><Check size={14} /> {accepted ? 'Chosen' : 'Use this direction'}</button>
        <button type="button" className="ghost-button" disabled={!canDecide} onClick={() => { if (canDecide) onDecide('rejected'); }}><Ban size={14} /> Reject</button>
      </div>
    </article>
  );
}
