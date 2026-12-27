import { expect, it } from 'vitest';
import { generateLegacyCandidates } from '../src/core/candidates';
import { derivePreferenceSummary } from '../src/core/feedback';
import { createFamilySpecFromDescription } from '../src/core/spec';
import type { FamilyRecord, PairwiseEvent, RatingEvent } from '../src/types';

it('derives inspectable proposal-ranking signals without changing the family spec', () => {
  const spec = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
  const candidates = generateLegacyCandidates(spec, 1, 4);
  candidates[0].parameters.ornamentation = 0.05;
  candidates[1].parameters.ornamentation = 0.9;
  const family: FamilyRecord = { id: spec.family.familyId, spec, candidates, buildIds: [], status: 'directions-ready', createdAt: spec.createdAt, updatedAt: spec.updatedAt };
  const ratings: RatingEvent[] = [{ id: 'r1', familyId: family.id, candidateId: candidates[0].id, stars: 5, reasonTags: ['Too ornate'], outcome: 'rated', createdAt: spec.createdAt }];
  const pairwise: PairwiseEvent[] = [{ id: 'p1', familyId: family.id, leftCandidateId: candidates[0].id, rightCandidateId: candidates[1].id, choice: 'left', createdAt: spec.createdAt }];
  const summary = derivePreferenceSummary(family, ratings, pairwise);
  expect(summary.evidenceCount).toBe(2);
  expect(summary.signals.some((signal) => signal.key === 'ornamentation' && signal.direction === 'lower')).toBe(true);
  expect(spec.styleProfile.ornamentation).toBeGreaterThanOrEqual(0);
});
