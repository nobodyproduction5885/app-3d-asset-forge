import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { AssistedDirectionCard } from '../src/components/AssistedDirectionCard';
import { createPreviewCandidate, pommelRefinement, preparePommelRefinement, refinementLabel } from '../src/core/createComparison';
import { createAssetObject, disposeAssetObject } from '../src/core/geometry';
import { resolveDetailProfile } from '../src/core/lodPolicy';
import { acceptRefinementChange, activeAssistedChanges, assumptionsFromDraft, buildModelAssistanceRequest, candidatesForAssistedDirection, createLocalGrammarResult, latestAcceptedDirectionId, recordAssistanceDecision, revertAssistedChange } from '../src/core/modelAssistance';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { createFamilyRecord, createInitialState } from '../src/state/initialState';
import { createNativeSourceSnapshot, restoreAppStateFromDocuments } from '../src/workspace/sourceSnapshot';

async function fixture(ornamentation = 0.2, quality: 'prototype-ready' | 'game-ready' = 'prototype-ready') {
  const description = 'A grounded single-bit utility axe family.';
  const source = createFamilySpecFromDescription(description, 'single-bit-utility-axe');
  source.projectBindings = [];
  source.styleProfile.ornamentation = ornamentation;
  const assumptions = { ...assumptionsFromDraft(source), targetQuality: quality };
  const request = await buildModelAssistanceRequest({ description, draft: source, assumptions, workspaceSessionId: 'create-comparison-fixture' });
  return { draft: request.draft, request, result: createLocalGrammarResult(request) };
}

// Inspect the actual HTML emitted by the card (including StarRating's five
// buttons), so a CSS-only lock or aria-disabled without native disabled fails.
describe('Create direction controls', () => {
  async function card(overrides: Partial<ComponentProps<typeof AssistedDirectionCard>> = {}) {
    const { result } = await fixture();
    return renderToStaticMarkup(createElement(AssistedDirectionCard, {
      direction: result.directions[0]!, selected: false, accepted: false, locked: false,
      busy: false, rejected: false, rating: 4, onPreview: vi.fn(), onRate: vi.fn(), onDecide: vi.fn(), ...overrides
    }));
  }

  it.each([
    { locked: true },
    { accepted: true, selected: true },
    { busy: true }
  ])('disables summary, every star and both decisions: %j', async (state) => {
    const html = await card(state);
    const buttons = html.match(/<button\b[^>]*>/g)!;
    expect(buttons).toHaveLength(8);
    for (const button of buttons) expect(button).toMatch(/\bdisabled=""/);
    expect(html).not.toContain('tabindex="0"');
  });

  it('keeps preview and rating available until choice, with decisions gated by rating', async () => {
    const unrated = (await card({ rating: 0 })).match(/<button\b[^>]*>/g)!;
    expect(unrated.filter((button) => /\bdisabled=""/.test(button))).toHaveLength(2);
    const rated = await card();
    expect(rated).not.toContain('disabled=""');
    expect(rated).toContain('rating alone does not choose it');
  });

  it.each(['rendering', 'error'] as const)('keeps rated direction controls available while thumbnails are %s', async (thumbnailState) => {
    const html = await card({ thumbnailState });
    expect(html).not.toContain('disabled=""');
    expect(html).toContain(thumbnailState === 'error' ? 'Static preview unavailable' : 'Rendering static preview');
    expect(html).not.toContain('<canvas');
  });

  it('binds preview and saved selection to the accepted direction even if inspection selection drifts', async () => {
    const { draft, result } = await fixture();
    const accepted = result.directions[5]!.directionId;
    // A reduced comparison count must not silently replace the sixth direction.
    draft.generation.directionCandidateCount = 2;
    const preview = createPreviewCandidate(draft, result.directions[0]!.directionId, accepted)!;
    const saved = candidatesForAssistedDirection(draft, accepted, 4).find((candidate) => candidate.selected)!;
    expect(preview.grammar?.directionId).toBe(accepted);
    expect(preview.id).toBe(saved.id);
    expect(createPreviewCandidate(draft, result.directions[1]!.directionId)?.grammar?.directionId).toBe(result.directions[1]!.directionId);
  });
});

function meshShapesExceptPommel(object: THREE.Object3D) {
  object.updateMatrixWorld(true);
  const shapes: unknown[] = [];
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || child.name === 'pommel') return;
    shapes.push({ name: child.name, positions: Array.from(child.geometry.getAttribute('position').array), indices: child.geometry.index ? Array.from(child.geometry.index.array) : null, matrix: [...child.matrixWorld.elements] });
  });
  return shapes;
}

describe('visible Create refinement under existing generator semantics', () => {
  it.each(['prototype-ready', 'game-ready'] as const)('adds and removes an actual pommel for all six directions at %s', async (quality) => {
    const { draft, request, result } = await fixture(0.2, quality);
    const beforeBytes = JSON.stringify(draft);
    const review = await preparePommelRefinement({ request, currentSpec: draft, workspaceSessionId: request.workspaceSessionId });
    const repeated = await preparePommelRefinement({ request, currentSpec: draft, workspaceSessionId: request.workspaceSessionId });
    expect(JSON.stringify(draft)).toBe(beforeBytes);
    expect(review.patch.operations).toEqual([{ op: 'replace', path: '/styleProfile/ornamentation', before: 0.2, value: 0.6 }]);
    expect(repeated.patch).toEqual(review.patch);
    const removal = await preparePommelRefinement({ request, currentSpec: review.spec, workspaceSessionId: request.workspaceSessionId });
    const target = draft.targets.find((entry) => entry.enabled)!;
    const profile = resolveDetailProfile('axe', target.profile, target.quality, 0);
    for (const direction of result.directions) {
      const current = createPreviewCandidate(draft, undefined, direction.directionId)!;
      const proposed = createPreviewCandidate(review.spec, undefined, direction.directionId)!;
      const again = createPreviewCandidate(repeated.spec, undefined, direction.directionId)!;
      const removed = createPreviewCandidate(removal.spec, undefined, direction.directionId)!;
      expect(proposed.id).toBe(again.id);
      expect(proposed.grammar?.directionId).toBe(current.grammar?.directionId);
      expect(proposed.parameters).toEqual({ ...current.parameters, ornamentation: 0.6 });
      const objects = [
        createAssetObject(draft, current, undefined, 0, profile),
        createAssetObject(review.spec, proposed, undefined, 0, profile),
        createAssetObject(removal.spec, removed, undefined, 0, profile)
      ];
      try {
        expect(objects[0]!.getObjectByName('pommel')).toBeUndefined();
        expect(objects[1]!.getObjectByName('pommel')).toBeInstanceOf(THREE.Mesh);
        expect(objects[2]!.getObjectByName('pommel')).toBeUndefined();
        expect(meshShapesExceptPommel(objects[1]!)).toEqual(meshShapesExceptPommel(objects[0]!));
        expect(meshShapesExceptPommel(objects[2]!)).toEqual(meshShapesExceptPommel(objects[0]!));
      } finally { objects.forEach(disposeAssetObject); }
    }
  });

  it('crosses the real visibility threshold and declines qualities that hide ornament', async () => {
    const { draft } = await fixture(0.35);
    expect(pommelRefinement(draft)?.value).toBeGreaterThan(0.35);
    draft.styleProfile.ornamentation = 0.36;
    expect(pommelRefinement(draft)?.value).toBeLessThanOrEqual(0.35);
    draft.targets = draft.targets.map((target) => ({ ...target, quality: 'draft' }));
    expect(pommelRefinement(draft)).toBeUndefined();
    const sword = createFamilySpecFromDescription('Work sword', 'straight-blade-sword');
    expect(pommelRefinement(sword)).toBeUndefined();
  });

  it('keeps preview separate, rejects stale acceptance, and preserves selected identity through save/reopen', async () => {
    const { draft, request, result } = await fixture();
    const directionId = result.directions[2]!.directionId;
    const chosen = await recordAssistanceDecision({ request, result, outcome: 'accepted', directionId, rating: 4 });
    const review = await preparePommelRefinement({ request, currentSpec: draft, workspaceSessionId: request.workspaceSessionId });
    const rejection = await recordAssistanceDecision({ request, result, outcome: 'rejected', directionId });
    expect(draft.styleProfile.ornamentation).toBe(0.2);
    expect(activeAssistedChanges([chosen, rejection])).toEqual([]);
    const stale = { ...draft, styleProfile: { ...draft.styleProfile, wear: 0.99 } };
    await expect(acceptRefinementChange({ request, result, currentSpec: stale, patch: review.patch, workspaceSessionId: request.workspaceSessionId, directionId })).rejects.toMatchObject({ code: 'stale' });
    await expect(preparePommelRefinement({ request, currentSpec: draft, workspaceSessionId: 'another-workspace' })).rejects.toMatchObject({ code: 'stale' });
    const unlocked = structuredClone(draft);
    unlocked.family.familyDna.lockedProperties = unlocked.family.familyDna.lockedProperties.slice(1);
    await expect(preparePommelRefinement({ request, currentSpec: unlocked, workspaceSessionId: request.workspaceSessionId })).rejects.toMatchObject({ code: 'stale' });
    const applied = await acceptRefinementChange({ request, result, currentSpec: draft, patch: review.patch, workspaceSessionId: request.workspaceSessionId, directionId });
    expect(applied.decision.acceptedPatch).toEqual(review.patch.operations);
    expect(refinementLabel(applied.decision.acceptedPatch!)).toBe('Added a handle-end pommel');
    const expected = createPreviewCandidate(review.spec, undefined, directionId)!;
    const candidates = candidatesForAssistedDirection(applied.spec, directionId, 4);
    const selected = candidates.find((candidate) => candidate.selected)!;
    expect(selected.id).toBe(expected.id);
    const state = createInitialState();
    state.families = [createFamilyRecord(applied.spec, candidates, { schemaVersion: '1.0', decisions: [chosen, rejection, applied.decision] }, selected.id)];
    state.activeFamilyId = state.families[0]!.id;
    const snapshot = await createNativeSourceSnapshot(state);
    const reopened = restoreAppStateFromDocuments(snapshot.documents, []);
    expect(reopened.families[0]!.selectedCandidateId).toBe(selected.id);
    expect(reopened.families[0]!.spec.styleProfile.ornamentation).toBe(0.6);
    expect(reopened.families[0]!.candidates.find((candidate) => candidate.selected)?.rating).toBe(4);
    expect(reopened.families[0]!.assistance?.decisions.map((decision) => decision.outcome)).toEqual(['accepted', 'rejected', 'accepted']);
  });

  it('retains individual revert history and refuses reverting through a newer conflicting refinement', async () => {
    const { draft, request, result } = await fixture();
    const directionId = result.directions[0]!.directionId;
    const chosen = await recordAssistanceDecision({ request, result, outcome: 'accepted', directionId, rating: 5 });
    const first = await preparePommelRefinement({ request, currentSpec: draft, workspaceSessionId: request.workspaceSessionId });
    const added = await acceptRefinementChange({ request, result, currentSpec: draft, patch: first.patch, workspaceSessionId: request.workspaceSessionId, directionId });
    const second = await preparePommelRefinement({ request, currentSpec: added.spec, workspaceSessionId: request.workspaceSessionId });
    const removed = await acceptRefinementChange({ request, result, currentSpec: added.spec, patch: second.patch, workspaceSessionId: request.workspaceSessionId, directionId });
    await expect(revertAssistedChange(removed.spec, added.decision)).rejects.toMatchObject({ code: 'stale' });
    const revertedRemoval = await revertAssistedChange(removed.spec, removed.decision);
    const revert = await recordAssistanceDecision({ request, result, outcome: 'reverted', directionId, revertsDecisionId: removed.decision.decisionId });
    const history = [chosen, added.decision, removed.decision, revert];
    expect(activeAssistedChanges(history)).toEqual([added.decision]);
    expect(latestAcceptedDirectionId(history)).toBe(directionId);
    expect((await revertAssistedChange(revertedRemoval, added.decision)).styleProfile.ornamentation).toBe(draft.styleProfile.ornamentation);
  });
});
