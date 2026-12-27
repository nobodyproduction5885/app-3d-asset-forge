import type { AssetCandidate, AssetFamilySpec } from '../types';
import { assertHandheldCandidate } from './handheldGrammar';

/** The numeric-only legacy recipe input is immutable. Grammar candidates use a new domain. */
export const LEGACY_RECIPE_IDENTITY_VERSION = '2.0.0' as const;
export const HANDHELD_RECIPE_IDENTITY_VERSION = '3.0.0' as const;

export function candidateRecipeIdentity(spec: AssetFamilySpec, candidate: AssetCandidate) {
  assertHandheldCandidate(spec, candidate);
  const legacy = { id: candidate.id, familyId: candidate.familyId, seed: candidate.seed, parameters: candidate.parameters };
  return candidate.grammar
    ? { ...legacy, candidateContractVersion: candidate.candidateContractVersion, grammar: structuredClone(candidate.grammar) }
    : legacy;
}

export function recipeIdentityVersion(candidate: AssetCandidate): typeof LEGACY_RECIPE_IDENTITY_VERSION | typeof HANDHELD_RECIPE_IDENTITY_VERSION {
  return candidate.grammar ? HANDHELD_RECIPE_IDENTITY_VERSION : LEGACY_RECIPE_IDENTITY_VERSION;
}

/** New structural theses require separate production acceptance; historical packages keep their contract. */
export function assertAcceptedProductionCandidate(spec: AssetFamilySpec, candidate: AssetCandidate): void {
  assertHandheldCandidate(spec, candidate);
  if (candidate.grammar) {
    throw new Error('Bounded handheld grammar candidates have a prototype-ready quality ceiling. Production packaging and reusable production cache require separately accepted production geometry.');
  }
}
