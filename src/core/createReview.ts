import type { AssetFamilySpec } from '../types';
import { activeAssistedChanges, type AssistanceDecision } from './modelAssistance';
import { refinementLabel } from './createComparison';

export interface CreateReviewSummary {
  familyName: string;
  familySummary: string;
  directionLabel: string;
  rating: number;
  refinements: string[];
  targetProfile: string;
  quality: string;
  destination: string;
}

export function buildCreateReviewSummary(input: {
  spec: AssetFamilySpec;
  directionLabel: string;
  rating: number;
  decisions: AssistanceDecision[];
  destination: string;
}): CreateReviewSummary {
  const target = input.spec.targets.find((entry) => entry.enabled);
  return {
    familyName: input.spec.family.displayName,
    familySummary: input.spec.family.summary,
    directionLabel: input.directionLabel,
    rating: input.rating,
    refinements: activeAssistedChanges(input.decisions).map((decision) => refinementLabel(decision.acceptedPatch!)),
    targetProfile: target?.profile ?? 'No enabled target',
    quality: target?.quality ?? 'Unspecified',
    destination: input.destination
  };
}
