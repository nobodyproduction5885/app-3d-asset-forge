import type { AssetCandidate, FamilyRecord, PairwiseEvent, RatingEvent } from '../types';

export interface PreferenceSignal {
  key: keyof AssetCandidate['parameters'];
  label: string;
  direction: 'higher' | 'lower';
  strength: number;
  baseline: number;
  preferred: number;
}

export interface PreferenceSummary {
  evidenceCount: number;
  confidence: 'none' | 'low' | 'moderate' | 'high';
  signals: PreferenceSignal[];
  note: string;
}

const parameterLabels: Array<[keyof AssetCandidate['parameters'], string]> = [
  ['ornamentation', 'ornamentation'],
  ['wear', 'surface wear'],
  ['roughness', 'surface roughness'],
  ['silhouetteWeight', 'silhouette weight'],
  ['curvature', 'curvature'],
  ['symmetry', 'symmetry'],
  ['headScale', 'primary mass'],
  ['thickness', 'thickness']
];

function confidenceFor(count: number): PreferenceSummary['confidence'] {
  if (count === 0) return 'none';
  if (count < 5) return 'low';
  if (count < 15) return 'moderate';
  return 'high';
}

export function derivePreferenceSummary(
  family: FamilyRecord,
  ratings: RatingEvent[],
  pairwiseEvents: PairwiseEvent[]
): PreferenceSummary {
  const candidates = family.candidates;
  if (candidates.length === 0) return { evidenceCount: 0, confidence: 'none', signals: [], note: 'Generate directions before collecting preference evidence.' };

  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const scores = new Map<string, number>();
  const add = (candidateId: string, value: number) => scores.set(candidateId, (scores.get(candidateId) ?? 0) + value);
  const familyRatings = ratings.filter((event) => event.familyId === family.id);
  const familyPairwise = pairwiseEvents.filter((event) => event.familyId === family.id);

  for (const event of familyRatings) {
    add(event.candidateId, event.stars - 3);
    if (event.outcome === 'selected' || event.outcome === 'promoted' || event.outcome === 'published') add(event.candidateId, 2);
    if (event.outcome === 'abandoned' || event.outcome === 'replaced' || event.outcome === 'rolled-back') add(event.candidateId, -2);
  }
  for (const event of familyPairwise) {
    if (event.choice === 'left') { add(event.leftCandidateId, 1.5); add(event.rightCandidateId, -1.5); }
    if (event.choice === 'right') { add(event.rightCandidateId, 1.5); add(event.leftCandidateId, -1.5); }
  }

  const evidenceCount = familyRatings.length + familyPairwise.filter((event) => event.choice !== 'skip').length;
  const signals: PreferenceSignal[] = [];
  for (const [key, label] of parameterLabels) {
    const baseline = candidates.reduce((total, candidate) => total + candidate.parameters[key], 0) / candidates.length;
    let weightedDelta = 0;
    let totalWeight = 0;
    for (const [candidateId, score] of scores) {
      const candidate = byId.get(candidateId);
      if (!candidate || score === 0) continue;
      weightedDelta += (candidate.parameters[key] - baseline) * score;
      totalWeight += Math.abs(score);
    }
    if (totalWeight === 0) continue;
    const normalizedDelta = weightedDelta / totalWeight;
    const scale = Math.max(0.05, Math.abs(baseline));
    const strength = Math.min(1, Math.abs(normalizedDelta) / scale);
    if (strength < 0.08) continue;
    signals.push({
      key,
      label,
      direction: normalizedDelta >= 0 ? 'higher' : 'lower',
      strength: Number(strength.toFixed(3)),
      baseline: Number(baseline.toFixed(3)),
      preferred: Number((baseline + normalizedDelta).toFixed(3))
    });
  }
  signals.sort((left, right) => right.strength - left.strength);

  const confidence = confidenceFor(evidenceCount);
  const note = evidenceCount === 0
    ? 'Ratings and pairwise comparisons have not established a preference profile yet.'
    : `Derived from ${familyRatings.length} rating/selection event${familyRatings.length === 1 ? '' : 's'} and ${familyPairwise.length} pairwise comparison${familyPairwise.length === 1 ? '' : 's'}. This profile ranks future proposals; it does not mutate compiler rules.`;
  return { evidenceCount, confidence, signals: signals.slice(0, 6), note };
}
