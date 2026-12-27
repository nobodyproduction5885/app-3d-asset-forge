import { describe, expect, it } from 'vitest';
import { candidateForDirectionThumbnail, DIRECTION_THUMBNAIL_SIZE } from '../src/core/createDirectionThumbnails';
import { buildCreateReviewSummary } from '../src/core/createReview';
import { getHandheldGrammar } from '../src/core/handheldGrammar';
import { acceptRefinementChange, assumptionsFromDraft, buildModelAssistanceRequest, createLocalGrammarResult, createRefinementPatch, recordAssistanceDecision, revertAssistedChange } from '../src/core/modelAssistance';
import { createFamilySpecFromDescription } from '../src/core/spec';

function axeSpec() {
  return createFamilySpecFromDescription('A grounded single-bit utility axe family.', 'single-bit-utility-axe');
}

describe('guided Create static comparison thumbnails', () => {
  it('binds all six registered direction IDs to six distinct actual candidates', () => {
    const spec = axeSpec();
    const directionIds = getHandheldGrammar('axe')!.directions.map((direction) => direction.id);
    const candidates = directionIds.map((directionId) => candidateForDirectionThumbnail(spec, directionId));
    expect(directionIds).toHaveLength(6);
    expect(new Set(candidates.map((candidate) => candidate.id)).size).toBe(6);
    expect(candidates.map((candidate) => candidate.grammar?.directionId)).toEqual(directionIds);
    expect(DIRECTION_THUMBNAIL_SIZE).toEqual({ width: 280, height: 190 });
  });

  it('rejects an unregistered direction instead of substituting artwork', () => {
    expect(() => candidateForDirectionThumbnail(axeSpec(), 'not-a-real-direction')).toThrow(/not available for thumbnail rendering/i);
  });
});

describe('guided Create Review & Save summary', () => {
  it('reports the exact chosen direction, rating, refinement, target and destination', async () => {
    const source = axeSpec();
    const assumptions = assumptionsFromDraft(source);
    const request = await buildModelAssistanceRequest({
      description: source.family.summary,
      draft: source,
      assumptions,
      workspaceSessionId: 'guided-review-fixture'
    });
    const result = createLocalGrammarResult(request);
    const direction = result.directions[1]!;
    const patch = await createRefinementPatch(request, request.draft, [{ path: '/styleProfile/ornamentation', value: 0.6 }]);
    const refinement = await recordAssistanceDecision({
      request,
      result,
      outcome: 'accepted',
      directionId: direction.directionId,
      patch
    });

    const summary = buildCreateReviewSummary({
      spec: request.draft,
      directionLabel: direction.label,
      rating: 4,
      decisions: [refinement],
      destination: 'C:\\tmp\\review.forgeworkspace'
    });

    expect(summary.familyName).toBe(request.draft.family.displayName);
    expect(summary.directionLabel).toBe(direction.label);
    expect(summary.rating).toBe(4);
    expect(summary.refinements).toEqual(['Added a handle-end pommel']);
    expect(summary.targetProfile).toBe(request.draft.targets.find((target) => target.enabled)?.profile);
    expect(summary.quality).toBe(request.draft.targets.find((target) => target.enabled)?.quality);
    expect(summary.destination).toBe('C:\\tmp\\review.forgeworkspace');
  });

  it('keeps the chosen rating and excludes rejected or reverted refinements from the final review', async () => {
    const source = axeSpec();
    source.styleProfile.ornamentation = 0.2;
    const request = await buildModelAssistanceRequest({
      description: source.family.summary,
      draft: source,
      assumptions: assumptionsFromDraft(source),
      workspaceSessionId: 'guided-review-history-fixture'
    });
    const result = createLocalGrammarResult(request);
    const direction = result.directions[4]!;
    const otherDirection = await recordAssistanceDecision({ request, result, outcome: 'rejected', directionId: result.directions[0]!.directionId, rating: 1 });
    const chosen = await recordAssistanceDecision({ request, result, outcome: 'accepted', directionId: direction.directionId, rating: 4 });
    const patch = await createRefinementPatch(request, direction.spec, [{ path: '/styleProfile/ornamentation', value: 0.6 }]);
    const rejected = await recordAssistanceDecision({ request, result, outcome: 'rejected', directionId: direction.directionId, patch });
    const accepted = await acceptRefinementChange({ request, result, currentSpec: direction.spec, patch, workspaceSessionId: request.workspaceSessionId, directionId: direction.directionId });
    const decisions = [otherDirection, chosen, rejected, accepted.decision];
    const input = {
      spec: accepted.spec,
      directionLabel: direction.label,
      rating: chosen.rating!,
      decisions,
      destination: 'Browser Recovery / Sandbox'
    };
    const beforeReview = JSON.stringify(input);
    const summary = buildCreateReviewSummary(input);
    expect(summary.refinements).toEqual(['Added a handle-end pommel']);
    expect(summary.familySummary).toBe(accepted.spec.family.summary);
    expect(summary.directionLabel).toBe(direction.label);
    expect(summary.rating).toBe(4);
    expect(summary.destination).toBe('Browser Recovery / Sandbox');
    expect(JSON.stringify(input)).toBe(beforeReview);

    const revertedSpec = await revertAssistedChange(accepted.spec, accepted.decision);
    const reverted = await recordAssistanceDecision({ request, result, outcome: 'reverted', directionId: direction.directionId, revertsDecisionId: accepted.decision.decisionId });
    const afterRevert = buildCreateReviewSummary({ ...input, spec: revertedSpec, decisions: [...decisions, reverted] });
    expect(afterRevert).toEqual({ ...summary, refinements: [] });
    expect(decisions).toHaveLength(4);
  });
});
