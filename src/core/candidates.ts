import type { AssetCandidate, AssetFamilySpec, CandidateParameters } from '../types';
import { createId } from './ids';
import { createRandom, mixSeed } from './random';
import { assertHandheldCandidate, assertUniqueHandheldInitialRoots, getHandheldDirection, getHandheldGrammar, getHandheldParameterBounds, handheldSemanticFingerprint, handheldSourceSpecFingerprint, HANDHELD_CANDIDATE_CONTRACT_VERSION, HANDHELD_GRAMMAR_ID, HANDHELD_GRAMMAR_VERSION, identifyHandheldCandidate, refinementForParameters, type HandheldDirection } from './handheldGrammar';

const directions = [
  ['Lean Functional', 'Light proportions, restrained detail, strong utility read.'],
  ['Balanced Production', 'Neutral proportions optimized for broad family expansion.'],
  ['Rugged Mass', 'Heavier silhouette, visible construction, and higher wear tolerance.'],
  ['Refined Craft', 'Tighter proportions, cleaner surfaces, and measured ornamentation.'],
  ['Broad Silhouette', 'Wider readable profile for third-person and inventory presentation.'],
  ['Weathered Utility', 'Practical construction with stronger use and repair evidence.']
] as const;

function baseParameters(archetype: string): CandidateParameters {
  switch (archetype) {
    case 'wall': return { length: 2.4, width: 2.6, thickness: 0.28, headScale: 1, handleRadius: 0.08, curvature: 0, bevel: 0.06, ornamentation: 0.15, wear: 0.35, roughness: 0.7, silhouetteWeight: 0.7, symmetry: 0.95, colorBias: 0.5 };
    case 'foundation': return { length: 2.5, width: 2.5, thickness: 0.24, headScale: 1, handleRadius: 0.08, curvature: 0, bevel: 0.04, ornamentation: 0.1, wear: 0.35, roughness: 0.72, silhouetteWeight: 0.72, symmetry: 0.98, colorBias: 0.46 };
    case 'beacon': return { length: 2.2, width: 0.75, thickness: 0.25, headScale: 1.1, handleRadius: 0.08, curvature: 0.12, bevel: 0.08, ornamentation: 0.34, wear: 0.25, roughness: 0.5, silhouetteWeight: 0.82, symmetry: 0.9, colorBias: 0.68 };
    case 'sloop': return { length: 5.5, width: 2.1, thickness: 0.4, headScale: 1, handleRadius: 0.06, curvature: 0.55, bevel: 0.08, ornamentation: 0.25, wear: 0.42, roughness: 0.62, silhouetteWeight: 0.78, symmetry: 0.92, colorBias: 0.43 };
    case 'humanoid': return { length: 1.78, width: 0.55, thickness: 0.32, headScale: 1, handleRadius: 0.04, curvature: 0.28, bevel: 0.04, ornamentation: 0.12, wear: 0.1, roughness: 0.55, silhouetteWeight: 0.62, symmetry: 0.96, colorBias: 0.5 };
    case 'canid': return { length: 1.3, width: 0.5, thickness: 0.42, headScale: 1, handleRadius: 0.04, curvature: 0.35, bevel: 0.04, ornamentation: 0.08, wear: 0.22, roughness: 0.78, silhouetteWeight: 0.75, symmetry: 0.94, colorBias: 0.4 };
    default: return { length: 1.15, width: 0.4, thickness: 0.12, headScale: 1, handleRadius: 0.045, curvature: 0.18, bevel: 0.05, ornamentation: 0.24, wear: 0.3, roughness: 0.58, silhouetteWeight: 0.72, symmetry: 0.92, colorBias: 0.5 };
  }
}

function mutate(base: CandidateParameters, seed: number, style: AssetFamilySpec['styleProfile']): CandidateParameters {
  const random = createRandom(seed);
  const scale = (value: number, spread: number) => value * random.range(1 - spread, 1 + spread);
  return {
    length: scale(base.length, 0.12), width: scale(base.width, 0.18), thickness: scale(base.thickness, 0.22), headScale: scale(base.headScale, 0.18), handleRadius: scale(base.handleRadius, 0.16),
    curvature: Math.min(1, Math.max(0, base.curvature + random.range(-0.15, 0.18))), bevel: Math.min(0.25, Math.max(0.01, scale(base.bevel, 0.32))),
    ornamentation: Math.min(1, Math.max(0, style.ornamentation * random.range(0.65, 1.35))), wear: Math.min(1, Math.max(0, style.wear * random.range(0.6, 1.4))),
    roughness: Math.min(1, Math.max(0.08, base.roughness + random.range(-0.16, 0.18))), silhouetteWeight: Math.min(1, Math.max(0.2, base.silhouetteWeight + random.range(-0.14, 0.18))),
    symmetry: Math.min(1, Math.max(0.55, base.symmetry - style.asymmetry * random.range(0.1, 0.4))), colorBias: Math.min(1, Math.max(0, base.colorBias + random.range(-0.22, 0.22)))
  };
}

export function generateLegacyCandidates(spec: AssetFamilySpec, round = 1, count = spec.generation.directionCandidateCount): AssetCandidate[] {
  const base = baseParameters(spec.family.classification.archetype);
  return Array.from({ length: count }, (_, index) => {
    const seed = mixSeed(spec.generation.baseSeed, `${round}:${index}`);
    const direction = directions[(index + round - 1) % directions.length];
    return { id: createId('cand'), familyId: spec.family.familyId, name: direction[0], direction: direction[1], seed, parameters: mutate(base, seed, spec.styleProfile), rating: 0, reasonTags: [], selected: false, generationRound: round, createdAt: new Date().toISOString() };
  });
}

/** New directions bind all structural inputs. Historical generation remains separately available for replay. */
export function generateCandidates(spec: AssetFamilySpec, round = 1, count = spec.generation.directionCandidateCount): AssetCandidate[] {
  const grammar = getHandheldGrammar(spec.family.classification.archetype);
  if (!grammar || spec.family.classification.form !== 'handheld') return generateLegacyCandidates(spec, round, count);
  if (!Number.isInteger(round) || round < 1 || !Number.isInteger(count) || count < 0 || count > 10000) throw new Error('Candidate round and count must be bounded nonnegative integers, with round at least one.');
  if (count > grammar.directions.length) throw new Error(`${grammar.grammarId}@${grammar.grammarVersion} supports at most ${grammar.directions.length} unique initial structural directions; requested ${count}.`);
  return Array.from({ length: count }, (_, index) => createGrammarCandidate(spec, grammar.directions[index], round, index));
}
function createGrammarCandidate(spec: AssetFamilySpec, thesis: HandheldDirection, round: number, index: number, options: { parent?: AssetCandidate; seedBase?: number; style?: AssetFamilySpec['styleProfile'] } = {}): AssetCandidate {
  // Source identity always comes from spec; derived seeds and feedback only refine this candidate.
  const { parent, seedBase = spec.generation.baseSeed, style = spec.styleProfile } = options;
  const parentSemanticFingerprint = parent ? handheldSemanticFingerprint({ grammar: parent.grammar, parameters: parent.parameters, seed: parent.seed }) : undefined;
  const seed = mixSeed(seedBase, `${HANDHELD_GRAMMAR_VERSION}:${thesis.id}:${round}:${index}:${parentSemanticFingerprint ?? 'initial'}`);
  const random = createRandom(seed);
  const base = parent?.parameters ?? thesis.baseParameters;
  const scale = (value: number) => value * random.range(0.975, 1.025);
  const parameters: CandidateParameters = {
    ...base,
    length: scale(base.length), width: scale(base.width), thickness: scale(base.thickness), headScale: scale(base.headScale), handleRadius: scale(base.handleRadius),
    ornamentation: Math.min(1, Math.max(0, style.ornamentation)), wear: Math.min(1, Math.max(0, style.wear)),
    symmetry: 1
  };
  const candidate: AssetCandidate = {
    candidateContractVersion: HANDHELD_CANDIDATE_CONTRACT_VERSION,
    grammar: { grammarId: HANDHELD_GRAMMAR_ID, grammarVersion: HANDHELD_GRAMMAR_VERSION, archetype: thesis.modules.archetype, directionId: thesis.id, modules: structuredClone(thesis.modules), refinement: refinementForParameters(thesis.modules.archetype, thesis.id, parameters), sourceSpecFingerprint: handheldSourceSpecFingerprint(spec), seed, round: { number: round, index, ...(parentSemanticFingerprint ? { parentSemanticFingerprint } : {}) } },
    id: '', familyId: spec.family.familyId, name: parent ? `${thesis.name} · Refinement ${index + 1}` : thesis.name,
    direction: parent ? `${thesis.description} Local proportion refinement; structural modules stay fixed.` : thesis.description,
    seed, parameters, rating: 0, reasonTags: [], selected: false, generationRound: round, createdAt: new Date().toISOString()
  };
  for (const key of Object.keys(parameters) as Array<keyof CandidateParameters>) {
    const bounds = getHandheldParameterBounds(candidate, key);
    parameters[key] = Math.max(bounds.min, Math.min(bounds.max, parameters[key]));
  }
  candidate.grammar!.refinement = refinementForParameters(thesis.modules.archetype, thesis.id, parameters);
  candidate.id = identifyHandheldCandidate(candidate);
  assertHandheldCandidate(spec, candidate);
  return candidate;
}
function adjustedRefinementStyle(style: AssetFamilySpec['styleProfile'], reasonTags: string[]): AssetFamilySpec['styleProfile'] {
  const adjusted = structuredClone(style);
  if (reasonTags.includes('Too ornate')) adjusted.ornamentation *= 0.65;
  if (reasonTags.includes('Too generic')) adjusted.ornamentation = Math.min(1, adjusted.ornamentation + 0.18);
  if (reasonTags.includes('Too stylized')) adjusted.realism = Math.min(1, adjusted.realism + 0.15);
  if (reasonTags.includes('Too realistic')) adjusted.realism = Math.max(0, adjusted.realism - 0.15);
  return adjusted;
}
export function createRefinedRound(spec: AssetFamilySpec, selected: AssetCandidate, reasonTags: string[], round: number): AssetCandidate[] {
  const adjusted = adjustedRefinementStyle(spec.styleProfile, reasonTags);
  if (selected.grammar || selected.candidateContractVersion) {
    assertHandheldCandidate(spec, selected);
    if (!Number.isInteger(round) || round <= selected.generationRound) throw new Error('Refinement round must follow the selected round.');
    const thesis = getHandheldDirection(selected.grammar!.archetype, selected.grammar!.directionId);
    return Array.from({ length: 4 }, (_, index) => createGrammarCandidate(spec, thesis, round, index, { parent: selected, seedBase: mixSeed(selected.seed, 'refine'), style: adjusted }));
  }
  // Legacy refinement keeps its historical unversioned generator semantics and selected proportions.
  return Array.from({ length: 4 }, (_, index) => {
    const seed = mixSeed(selected.seed, `legacy-local-refine:${round}:${index}`);
    const random = createRandom(seed);
    const parameters = { ...selected.parameters };
    for (const key of ['length', 'width', 'thickness', 'headScale', 'handleRadius'] as const) parameters[key] *= random.range(0.98, 1.02);
    parameters.ornamentation = adjusted.ornamentation;
    parameters.wear = Math.min(1, selected.parameters.wear * 0.95);
    return { ...selected, id: createId('cand'), name: `${selected.name} · Local ${index + 1}`, direction: `${selected.direction} Local refinement of the historical geometry.`, seed, parameters, rating: 0, reasonTags: [], selected: false, generationRound: round, createdAt: new Date().toISOString() };
  });
}
/** Explicit thesis selection, including opt-in migration of a legacy candidate. Never rewrites source bytes. */
export function changeHandheldThesis(spec: AssetFamilySpec, selected: AssetCandidate, directionId: string, round = selected.generationRound + 1): AssetCandidate {
  if (selected.grammar || selected.candidateContractVersion) assertHandheldCandidate(spec, selected);
  const thesis = getHandheldDirection(spec.family.classification.archetype, directionId);
  const candidate = createGrammarCandidate(spec, thesis, round, 0, { seedBase: selected.seed });
  candidate.grammar!.round.parentSemanticFingerprint = handheldSemanticFingerprint({ grammar: selected.grammar, parameters: selected.parameters, seed: selected.seed });
  if (!selected.grammar) candidate.grammarMigration = { fromGrammarVersion: 'legacy-unversioned', sourceCandidateId: selected.id, policy: 'explicit-thesis-adoption-v1' };
  candidate.id = identifyHandheldCandidate(candidate);
  assertHandheldCandidate(spec, candidate);
  return candidate;
}
export const migrateHandheldCandidate = changeHandheldThesis;
/** Bounds UI edits and renews semantic identity while leaving feedback/presentation edits nonauthoritative. */
export function patchHandheldCandidate(spec: AssetFamilySpec, candidate: AssetCandidate, patch: Partial<AssetCandidate>): AssetCandidate {
  if (!candidate.grammar && !candidate.candidateContractVersion) return { ...candidate, ...patch };
  assertHandheldCandidate(spec, candidate);
  if (patch.grammar || patch.candidateContractVersion || patch.seed !== undefined || patch.generationRound !== undefined || patch.id !== undefined) throw new Error('Use explicit thesis generation to change grammar, seed, round, or candidate identity.');
  const next = { ...candidate, ...patch, grammar: structuredClone(candidate.grammar!), parameters: { ...candidate.parameters, ...patch.parameters } };
  for (const key of Object.keys(next.parameters) as Array<keyof CandidateParameters>) {
    const bounds = getHandheldParameterBounds(next, key);
    if (!Number.isFinite(next.parameters[key])) throw new Error(`Parameter ${key} must be finite.`);
    next.parameters[key] = Math.max(bounds.min, Math.min(bounds.max, next.parameters[key]));
  }
  next.grammar.refinement = refinementForParameters(next.grammar.archetype, next.grammar.directionId, next.parameters);
  if (identifyHandheldCandidate(next) !== candidate.id) {
    next.grammar.round = { ...candidate.grammar!.round, parentSemanticFingerprint: handheldSemanticFingerprint({ grammar: candidate.grammar, parameters: candidate.parameters, seed: candidate.seed }), operation: 'local-edit' };
    next.createdAt = new Date().toISOString();
  }
  next.id = identifyHandheldCandidate(next);
  assertHandheldCandidate(spec, next);
  return next;
}
/** Latest local edit of each initial thesis. Historical snapshots and later refinement rounds are not independent directions. */
export function getHandheldInitialRepresentatives(candidates: AssetCandidate[]): AssetCandidate[] {
  assertUniqueHandheldInitialRoots(candidates);
  const roots = candidates.filter((candidate) => candidate.grammar && !candidate.grammar.round.parentSemanticFingerprint);
  if (roots.length === 0) return [];
  const firstRound = Math.min(...roots.map((candidate) => candidate.generationRound));
  const fingerprint = (candidate: AssetCandidate) => handheldSemanticFingerprint({ grammar: candidate.grammar, parameters: candidate.parameters, seed: candidate.seed });
  const eligible = candidates.filter((candidate) => candidate.grammar && candidate.generationRound === firstRound);
  const byFingerprint = new Map(eligible.map((candidate) => [fingerprint(candidate), candidate]));
  const ancestry = new Map<string, boolean>();
  const hasInitialRoot = (candidate: AssetCandidate, seen = new Set<string>()): boolean => {
    const known = ancestry.get(candidate.id);
    if (known !== undefined) return known;
    const grammar = candidate.grammar!;
    if (!grammar.round.parentSemanticFingerprint) return true;
    if (grammar.round.operation !== 'local-edit' || seen.has(grammar.round.parentSemanticFingerprint)) return false;
    seen.add(grammar.round.parentSemanticFingerprint);
    const parent = byFingerprint.get(grammar.round.parentSemanticFingerprint);
    const valid = !!parent && parent.grammar!.directionId === grammar.directionId && hasInitialRoot(parent, seen);
    ancestry.set(candidate.id, valid);
    return valid;
  };
  const representatives = new Map<string, AssetCandidate>();
  for (const candidate of eligible) if (hasInitialRoot(candidate)) representatives.set(candidate.grammar!.directionId, candidate);
  return [...representatives.values()];
}
