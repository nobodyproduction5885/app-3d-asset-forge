import type { AssetCandidate, AssetFamilySpec, CandidateDirectionBoardSelection, FamilyBoardRenderRequest } from '../types';
import { exportGlb } from './exporter';
import { resolveLodPolicy } from './lodPolicy';
import { resolveFamilyBoardProfile } from './familyBoard';
import { resolveRenderProfile } from './presentation';
import { assertHandheldCandidate, assertUniqueHandheldInitialRoots } from './handheldGrammar';

/** Export final LOD0 sources; presentation is delegated to BrowserFamilyBoardRenderer. */
export async function createHandheldBoardRequest(spec: AssetFamilySpec, candidates: AssetCandidate[], view: 'perspective' | 'front' | 'side' = 'perspective'): Promise<FamilyBoardRenderRequest<CandidateDirectionBoardSelection>> {
  assertUniqueHandheldInitialRoots(candidates);
  if (candidates.length < 4 || candidates.length > 12) throw new Error('Candidate review requires 4–12 initial directions.');
  const variantKey = spec.generation.representativeVariants[0];
  const target = spec.targets.find((item) => item.enabled)?.profile ?? 'engine-neutral-glb';
  const policy = resolveLodPolicy(spec.family.classification.archetype, target, 'prototype-ready');
  const renderProfile = resolveFamilyBoardProfile(resolveRenderProfile(spec.family.classification.archetype));
  if (view !== 'perspective') renderProfile.cameraDirection = view === 'front' ? [0, 0, 1] : [1, 0, 0];
  const variants = [];
  for (const candidate of candidates) {
    assertHandheldCandidate(spec, candidate);
    if (!candidate.grammar) throw new Error('Candidate direction board requires an explicit grammar binding.');
    const lod = await exportGlb(spec, candidate, variantKey, 0, candidate.id, target, 'prototype-ready', policy);
    variants.push({
      variantKey: candidate.grammar.directionId,
      selection: { candidateId: candidate.id, directionId: candidate.grammar.directionId, grammarId: candidate.grammar.grammarId, grammarVersion: candidate.grammar.grammarVersion, assetState: 'complete' as const },
      lod0: lod.buffer,
      lod0Path: `candidates/${candidate.id}/lod0.glb`,
      lod0Checksum: lod.manifest.checksum,
      materialIds: lod.manifest.metrics.materialNames,
      materialRecords: []
    });
  }
  return { familyId: spec.family.familyId, candidateId: candidates.map((item) => item.id).join(':'), variants, renderProfile };
}
