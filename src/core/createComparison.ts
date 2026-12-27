import type { AssetFamilySpec } from '../types';
import { generateCandidates } from './candidates';
import { resolveDetailProfile } from './lodPolicy';
import { applyRefinementPatch, candidatesForAssistedDirection, createRefinementPatch, type AssistanceDecision, type AssistedRefinementPatch, type ModelAssistanceRequest } from './modelAssistance';

export function createPreviewCandidate(spec: AssetFamilySpec, selectedDirectionId?: string, acceptedDirectionId?: string) {
  const directionId = acceptedDirectionId ?? selectedDirectionId;
  if (directionId) return candidatesForAssistedDirection(spec, directionId).find((candidate) => candidate.selected);
  return generateCandidates(spec, 1, Math.min(6, spec.generation.directionCandidateCount))[0];
}

// This describes the existing axe generator's pommel threshold; it does not
// change candidate, geometry, package, or detail-profile semantics.
export function pommelRefinement(spec: AssetFamilySpec) {
  if (spec.family.classification.archetype !== 'axe' || spec.family.classification.form !== 'handheld') return undefined;
  const target = spec.targets.find((entry) => entry.enabled);
  const profile = resolveDetailProfile('axe', target?.profile ?? 'engine-neutral-glb', target?.quality ?? 'draft', 0);
  if (!profile.settings.includeOrnament) return undefined;
  const hasPommel = spec.styleProfile.ornamentation > 0.35;
  return {
    label: hasPommel ? 'Remove the handle-end pommel' : 'Add a handle-end pommel',
    current: hasPommel ? 'A rounded cap finishes the bottom of the handle.' : 'The handle has a plain end, with no rounded cap.',
    proposed: hasPommel ? 'The rounded cap is removed, leaving a plain handle end.' : 'A rounded cap is added at the bottom of the handle.',
    value: hasPommel ? 0.2 : 0.6
  };
}

export interface VisualRefinementReview {
  patch: AssistedRefinementPatch;
  spec: AssetFamilySpec;
  label: string;
  current: string;
  proposed: string;
}

export async function preparePommelRefinement(input: { request: ModelAssistanceRequest; currentSpec: AssetFamilySpec; workspaceSessionId: string }): Promise<VisualRefinementReview> {
  const refinement = pommelRefinement(input.currentSpec);
  if (!refinement) throw new Error('This preview quality does not show a pommel refinement. Use prototype-ready or game-ready axe generation.');
  const patch = await createRefinementPatch(input.request, input.currentSpec, [{ path: '/styleProfile/ornamentation', value: refinement.value }]);
  // Validate a separate preview copy through the same authority used by Accept.
  // Previewing never mutates the draft or records accepted provenance.
  const spec = await applyRefinementPatch({ ...input, patch });
  return { patch, spec, label: refinement.label, current: refinement.current, proposed: refinement.proposed };
}

export function refinementLabel(operations: Readonly<NonNullable<AssistanceDecision['acceptedPatch']>>) {
  const ornament = operations.length === 1 && operations[0]?.path === '/styleProfile/ornamentation' ? operations[0] : undefined;
  if (ornament && typeof ornament.before === 'number' && typeof ornament.value === 'number' && (ornament.before > 0.35) !== (ornament.value > 0.35)) {
    return ornament.value > 0.35 ? 'Added a handle-end pommel' : 'Removed the handle-end pommel';
  }
  return 'Parameter refinement';
}
