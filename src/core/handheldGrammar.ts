import type { AssetCandidate, AssetFamilySpec, CandidateParameters } from '../types';
import { fnv1aHash, stableStringify } from './hash';

export const HANDHELD_GRAMMAR_ID = 'bounded-handheld' as const;
export const HANDHELD_GRAMMAR_VERSION = '1.0.0' as const;
export const HANDHELD_CANDIDATE_CONTRACT_VERSION = '2.0' as const;
export const HANDHELD_ARCHETYPES = ['axe', 'sword', 'pickaxe', 'hammer', 'spear', 'shield'] as const;
export type HandheldArchetype = typeof HANDHELD_ARCHETYPES[number];
export type HandheldModules =
  | { archetype: 'axe'; head: 'compact-wedge' | 'deep-beard' | 'broad-felling' | 'narrow-splitter' | 'swept-bit' | 'socket-bit'; haft: 'straight' | 'swept' | 'extended'; attachment: 'eye' | 'long-socket' }
  | { archetype: 'sword'; blade: 'broad-taper' | 'parallel-fuller' | 'diamond-thrust' | 'clipped-shoulder' | 'raised-ricasso'; guard: 'cross' | 'short-cross' | 'disc' | 'upturned'; pommel: 'wheel' | 'faceted' | 'bar' }
  | { archetype: 'pickaxe'; head: 'twin-point' | 'arched-pick' | 'chisel-poll' | 'adze-poll' | 'single-pick' | 'reinforced-pick'; haft: 'straight' | 'extended'; attachment: 'eye' | 'long-socket' | 'cheek-straps' }
  | { archetype: 'hammer'; head: 'cube' | 'barrel' | 'cross-peen' | 'ball-peen' | 'long-driver' | 'mallet'; haft: 'straight' | 'short' | 'extended'; attachment: 'eye' | 'collar' }
  | { archetype: 'spear'; blade: 'leaf' | 'diamond' | 'broad' | 'long-narrow' | 'triangular' | 'ribbed'; haft: 'long-shaft'; attachment: 'socket' | 'broad-socket' | 'long-socket' }
  | { archetype: 'shield'; shell: 'flat-planked' | 'dished' | 'deep-rim' | 'radial-ribbed' | 'laminated' | 'convex'; back: 'cross-grip' | 'radial-braces' | 'bands'; rim: 'narrow' | 'deep' | 'rolled' };
export interface HandheldRefinement { lengthScale: number; widthScale: number; thicknessScale: number; headScale: number; gripScale: number }
export interface HandheldGrammarBinding {
  grammarId: typeof HANDHELD_GRAMMAR_ID;
  grammarVersion: typeof HANDHELD_GRAMMAR_VERSION;
  archetype: HandheldArchetype;
  directionId: string;
  modules: HandheldModules;
  refinement: HandheldRefinement;
  sourceSpecFingerprint: string;
  seed: number;
  round: { number: number; index: number; parentSemanticFingerprint?: string; operation?: 'local-edit' };
}
export interface HandheldDirection {
  id: string;
  name: string;
  description: string;
  modules: HandheldModules;
  baseParameters: CandidateParameters;
}
export interface HandheldGrammar {
  grammarId: typeof HANDHELD_GRAMMAR_ID;
  grammarVersion: typeof HANDHELD_GRAMMAR_VERSION;
  archetype: HandheldArchetype;
  familyBoundary: string;
  directions: readonly HandheldDirection[];
}
const parameterBase: CandidateParameters = { length: 1, width: 0.3, thickness: 0.1, headScale: 1, handleRadius: 0.035, curvature: 0, bevel: 0.05, ornamentation: 0.24, wear: 0.3, roughness: 0.58, silhouetteWeight: 0.72, symmetry: 1, colorBias: 0.5 };
function direction(id: string, name: string, description: string, modules: HandheldModules, dimensions: [number, number, number], parameters: Partial<CandidateParameters> = {}): HandheldDirection {
  return { id, name, description, modules, baseParameters: { ...parameterBase, length: dimensions[0], width: dimensions[1], thickness: dimensions[2], ...parameters } };
}
const axe = (head: Extract<HandheldModules, { archetype: 'axe' }>['head'], haft: 'straight' | 'swept' | 'extended' = 'straight', attachment: 'eye' | 'long-socket' = 'eye'): HandheldModules => ({ archetype: 'axe', head, haft, attachment });
const sword = (blade: Extract<HandheldModules, { archetype: 'sword' }>['blade'], guard: 'cross' | 'short-cross' | 'disc' | 'upturned' = 'cross', pommel: 'wheel' | 'faceted' | 'bar' = 'wheel'): HandheldModules => ({ archetype: 'sword', blade, guard, pommel });
const pickaxe = (head: Extract<HandheldModules, { archetype: 'pickaxe' }>['head'], attachment: 'eye' | 'long-socket' | 'cheek-straps' = 'eye', haft: 'straight' | 'extended' = 'straight'): HandheldModules => ({ archetype: 'pickaxe', head, haft, attachment });
const hammer = (head: Extract<HandheldModules, { archetype: 'hammer' }>['head'], haft: 'straight' | 'short' | 'extended' = 'straight', attachment: 'eye' | 'collar' = 'eye'): HandheldModules => ({ archetype: 'hammer', head, haft, attachment });
const spear = (blade: Extract<HandheldModules, { archetype: 'spear' }>['blade'], attachment: 'socket' | 'broad-socket' | 'long-socket' = 'socket'): HandheldModules => ({ archetype: 'spear', blade, haft: 'long-shaft', attachment });
const shield = (shell: Extract<HandheldModules, { archetype: 'shield' }>['shell'], back: 'cross-grip' | 'radial-braces' | 'bands' = 'cross-grip', rim: 'narrow' | 'deep' | 'rolled' = 'narrow'): HandheldModules => ({ archetype: 'shield', shell, back, rim });
const registry: Record<HandheldArchetype, Omit<HandheldGrammar, 'grammarId' | 'grammarVersion' | 'archetype'>> = {
  axe: { familyBoundary: 'Single cutting bit, practical utility haft, no opposing cutting blade.', directions: [
    direction('compact-wedge', 'Compact Wedge Axe', 'Short straight haft and compact wedge head with a single cutting edge.', axe('compact-wedge'), [0.82, 0.31, 0.12]),
    direction('deep-beard', 'Deep Beard Axe', 'Deep dropped cutting beard leaves an open heel beneath the eye.', axe('deep-beard'), [1.02, 0.38, 0.1]),
    direction('broad-felling', 'Broad Felling Axe', 'Broad fan-shaped cutting bit on an extended working haft.', axe('broad-felling', 'extended'), [1.18, 0.49, 0.1]),
    direction('narrow-splitter', 'Narrow Splitting Axe', 'Narrow edge and thick splitting wedge concentrate mass behind one bit.', axe('narrow-splitter'), [1.08, 0.26, 0.21]),
    direction('swept-haft', 'Swept Haft Axe', 'Offset swept haft carries a single hooked utility bit and flared grip.', axe('swept-bit', 'swept'), [0.99, 0.36, 0.11], { curvature: 0.24 }),
    direction('long-socket', 'Long Socket Axe', 'Compact single bit seats in a visibly extended socket around a straight haft.', axe('socket-bit', 'straight', 'long-socket'), [0.94, 0.29, 0.14])
  ] },
  sword: { familyBoundary: 'Straight continuous blade axis and one-handed grip; no curved or two-handed blade.', directions: [
    direction('broad-taper', 'Broad Taper Sword', 'Wide straight blade tapers continuously from crossguard to point, with a wheel pommel.', sword('broad-taper'), [1.04, 0.23, 0.055]),
    direction('parallel-fuller', 'Parallel Fuller Sword', 'Parallel blade edges frame a recessed longitudinal fuller and short crossguard.', sword('parallel-fuller', 'short-cross', 'bar'), [1.03, 0.17, 0.046]),
    direction('diamond-thrust', 'Diamond Thrust Sword', 'Slender pointed blade has a raised diamond section, narrow shoulders, and faceted pommel.', sword('diamond-thrust', 'short-cross', 'faceted'), [1.12, 0.12, 0.065]),
    direction('clipped-shoulder', 'Clipped Shoulder Sword', 'Clipped blade shoulders step into a broad parallel working blade above upturned guard quillons.', sword('clipped-shoulder', 'upturned', 'bar'), [0.96, 0.25, 0.053]),
    direction('raised-ricasso', 'Raised Ricasso Sword', 'Raised unsharpened ricasso meets a narrower straight blade and long crossguard.', sword('raised-ricasso', 'cross', 'faceted'), [1.09, 0.19, 0.067]),
    direction('disc-guard', 'Disc Guard Sword', 'Circular hand guard and wheel pommel frame a compact straight tapering blade.', sword('broad-taper', 'disc'), [0.89, 0.2, 0.055])
  ] },
  pickaxe: { familyBoundary: 'Hafted mining pick with an opposed point or work poll; no polearm or fantasy multi-head.', directions: [
    direction('twin-point', 'Twin Point Mining Pick', 'Straight opposed tapering mining points flank a centered haft eye.', pickaxe('twin-point'), [1.06, 0.65, 0.09]),
    direction('arched-pick', 'Arched Mining Pick', 'Long arched opposing points drop below a raised central eye.', pickaxe('arched-pick'), [1.04, 0.75, 0.085], { curvature: 0.28 }),
    direction('chisel-poll', 'Chisel Poll Mining Pick', 'One long mining point opposes a short flat chisel work end.', pickaxe('chisel-poll'), [0.99, 0.61, 0.11]),
    direction('adze-poll', 'Adze Poll Mining Pick', 'One digging point balances a broad transverse adze-shaped work poll.', pickaxe('adze-poll'), [1.1, 0.61, 0.17]),
    direction('long-socket', 'Long Socket Mining Pick', 'Slim point and short work poll mount above a long sleeve on an extended haft.', pickaxe('single-pick', 'long-socket', 'extended'), [1.2, 0.51, 0.09]),
    direction('reinforced-pick', 'Reinforced Mining Pick', 'Heavy pointed head is braced by visible paired cheek straps down the haft.', pickaxe('reinforced-pick', 'cheek-straps'), [1.05, 0.59, 0.14])
  ] },
  hammer: { familyBoundary: 'Hafted work hammer with usable impact face and work poll; no warhammer spikes.', directions: [
    direction('cube-face', 'Square Face Work Hammer', 'Compact rectangular head has two square working faces on a straight haft.', hammer('cube'), [0.82, 0.29, 0.17]),
    direction('barrel-face', 'Barrel Face Work Hammer', 'Cylindrical barrel head carries circular striking faces and a neck collar.', hammer('barrel', 'straight', 'collar'), [0.83, 0.35, 0.18]),
    direction('cross-peen', 'Cross Peen Work Hammer', 'Square striking face opposes a narrow transverse wedge peen.', hammer('cross-peen'), [0.87, 0.37, 0.14]),
    direction('ball-peen', 'Ball Peen Work Hammer', 'Round working face opposes a spherical peen on a compact centered head.', hammer('ball-peen', 'short'), [0.74, 0.32, 0.14]),
    direction('long-driver', 'Long Driving Hammer', 'Elongated rectangular driving head has small impact faces and an extended haft.', hammer('long-driver', 'extended'), [1.02, 0.44, 0.12]),
    direction('broad-mallet', 'Broad Work Mallet', 'Large broad mallet body with enlarged faces sits on a short collared haft.', hammer('mallet', 'short', 'collar'), [0.76, 0.42, 0.28])
  ] },
  spear: { familyBoundary: 'Full-length uninterrupted shaft with one axial spear point, two grips, and counterweight; no javelin or compound polearm.', directions: [
    direction('leaf-blade', 'Leaf Blade Spear', 'Broad leaf-shaped point rises from a short socket on a full-length shaft.', spear('leaf'), [2.35, 0.29, 0.065], { handleRadius: 0.026 }),
    direction('diamond-lance', 'Diamond Point Spear', 'Narrow diamond-section thrusting point sits above a straight shaft and short socket.', spear('diamond'), [2.48, 0.15, 0.075], { handleRadius: 0.026 }),
    direction('broad-socket', 'Broad Socket Spear', 'Wide triangular blade flows into a flared reinforced socket above the shaft.', spear('broad', 'broad-socket'), [2.32, 0.33, 0.08], { handleRadius: 0.028 }),
    direction('long-blade', 'Long Blade Spear', 'Long narrow axial spear blade and extended socket preserve a full working shaft.', spear('long-narrow', 'long-socket'), [2.65, 0.18, 0.058], { handleRadius: 0.027 }),
    direction('triangular-point', 'Triangular Point Spear', 'Short broad triangular point mounts on a clearly defined socket and long shaft.', spear('triangular'), [2.28, 0.26, 0.07], { handleRadius: 0.027 }),
    direction('reinforced-rib', 'Ribbed Blade Spear', 'Raised longitudinal strengthening rib projects from a pointed axial blade and long socket.', spear('ribbed', 'long-socket'), [2.43, 0.23, 0.1], { handleRadius: 0.028 })
  ] },
  shield: { familyBoundary: 'Round shield with circular primary silhouette, centered boss, rim and rear grip.', directions: [
    direction('flat-planked', 'Flat Planked Round Shield', 'Flat circular plank body has visible board joints, a narrow rim, and a centered boss.', shield('flat-planked'), [0.94, 0.94, 0.08]),
    direction('dished-boss', 'Dished Boss Round Shield', 'Shallow dished circular body surrounds a large projecting central boss.', shield('dished'), [0.89, 0.89, 0.14]),
    direction('deep-rim', 'Deep Rim Round Shield', 'Recessed circular body sits inside a thick projecting perimeter rim.', shield('deep-rim', 'cross-grip', 'deep'), [0.98, 0.98, 0.19]),
    direction('radial-ribs', 'Radial Rib Round Shield', 'Radial structural braces reinforce the circular body behind the central boss.', shield('radial-ribbed', 'radial-braces'), [1.03, 1.03, 0.11]),
    direction('laminated-bands', 'Banded Round Shield', 'Broad crossing reinforcement bands sit proud of a laminated circular body.', shield('laminated', 'bands'), [0.93, 0.93, 0.13]),
    direction('convex-shell', 'Convex Shell Round Shield', 'Continuously convex circular shell meets a rolled rim around a centered boss.', shield('convex', 'cross-grip', 'rolled'), [0.91, 0.91, 0.23])
  ] }
};
export function getHandheldGrammar(archetype: string): HandheldGrammar | undefined {
  if (!(HANDHELD_ARCHETYPES as readonly string[]).includes(archetype)) return undefined;
  const key = archetype as HandheldArchetype;
  return { grammarId: HANDHELD_GRAMMAR_ID, grammarVersion: HANDHELD_GRAMMAR_VERSION, archetype: key, ...structuredClone(registry[key]) };
}
export function getHandheldDirection(archetype: string, directionId: string): HandheldDirection {
  const value = getHandheldGrammar(archetype)?.directions.find((item) => item.id === directionId);
  if (!value) throw new Error(`Unknown handheld structural direction ${archetype}/${directionId}.`);
  return value;
}
/** Exact sorted-key JSON for the new contract; historical rounded hash helpers stay unchanged. */
export function handheldCanonicalStringify(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === 'object') return Object.fromEntries(Object.entries(input).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
    return input;
  };
  return JSON.stringify(canonical(value));
}
/** Versioned deterministic identifier containing four domain-separated FNV-1a words. Not a security digest. */
export function handheldSemanticFingerprint(value: unknown): string {
  const text = handheldCanonicalStringify(value);
  return [0, 1, 2, 3].map((word) => fnv1aHash(`handheld-semantic-v1:${word}:${text}`)).join('');
}
export function handheldSourceSpecFingerprint(spec: AssetFamilySpec): string {
  return handheldSemanticFingerprint({ classification: spec.family.classification, familyDna: spec.family.familyDna, variantAxes: spec.family.variantAxes.map(({ key, values, selectedValues, required }) => ({ key, values, selectedValues, required })), styleProfile: { realism: spec.styleProfile.realism, ornamentation: spec.styleProfile.ornamentation, wear: spec.styleProfile.wear, asymmetry: spec.styleProfile.asymmetry, groundedConstruction: spec.styleProfile.groundedConstruction }, generation: { baseSeed: spec.generation.baseSeed, seedPolicy: spec.generation.seedPolicy } });
}
export const HANDHELD_REFINEMENT_BOUNDS = { min: 0.92, max: 1.08 } as const;
const parameterScaleKeys = { length: 'lengthScale', width: 'widthScale', thickness: 'thicknessScale', headScale: 'headScale', handleRadius: 'gripScale' } as const;
export function getHandheldParameterBounds(candidate: AssetCandidate, key: keyof CandidateParameters): { min: number; max: number } {
  if (!candidate.grammar) throw new Error('Handheld bounds require a grammar candidate.');
  const base = getHandheldDirection(candidate.grammar.archetype, candidate.grammar.directionId).baseParameters;
  if (key in parameterScaleKeys) return { min: base[key] * HANDHELD_REFINEMENT_BOUNDS.min, max: base[key] * HANDHELD_REFINEMENT_BOUNDS.max };
  if (key === 'curvature') return { min: Math.max(0, base.curvature - 0.03), max: base.curvature + 0.03 };
  if (key === 'bevel') return { min: 0.01, max: 0.12 };
  if (key === 'symmetry') return { min: 0.9, max: 1 };
  return { min: 0, max: 1 };
}
export function refinementForParameters(archetype: string, directionId: string, parameters: CandidateParameters): HandheldRefinement {
  const base = getHandheldDirection(archetype, directionId).baseParameters;
  return { lengthScale: parameters.length / base.length, widthScale: parameters.width / base.width, thicknessScale: parameters.thickness / base.thickness, headScale: parameters.headScale / base.headScale, gripScale: parameters.handleRadius / base.handleRadius };
}
export function identifyHandheldCandidate(candidate: AssetCandidate): string {
  if (!candidate.grammar) throw new Error('Semantic candidate identity requires an explicit grammar binding.');
  return `cand_h2_${handheldSemanticFingerprint({ candidateContractVersion: candidate.candidateContractVersion, grammar: candidate.grammar, seed: candidate.seed, generationRound: candidate.generationRound, parameters: candidate.parameters })}`;
}
function assertRecordKeys(value: unknown, keys: string[], name: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object.`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${name}.${key} is not supported.`);
}
export function assertHandheldCandidate(spec: AssetFamilySpec, candidate: AssetCandidate): void {
  if (candidate.grammar === undefined && candidate.candidateContractVersion === undefined) return;
  if (candidate.candidateContractVersion !== HANDHELD_CANDIDATE_CONTRACT_VERSION || !candidate.grammar) throw new Error('Unsupported or incomplete handheld candidate contract.');
  const grammar = candidate.grammar;
  assertRecordKeys(grammar, ['grammarId', 'grammarVersion', 'archetype', 'directionId', 'modules', 'refinement', 'sourceSpecFingerprint', 'seed', 'round'], 'grammar');
  if (grammar.grammarId !== HANDHELD_GRAMMAR_ID || grammar.grammarVersion !== HANDHELD_GRAMMAR_VERSION) throw new Error('Unsupported handheld grammar version; explicit migration is required.');
  if (grammar.archetype !== spec.family.classification.archetype || spec.family.classification.form !== 'handheld') throw new Error('Grammar archetype does not match the handheld family.');
  if (candidate.familyId !== spec.family.familyId) throw new Error('Grammar candidate does not belong to this family.');
  const thesis = getHandheldDirection(grammar.archetype, grammar.directionId);
  if (stableStringify(grammar.modules) !== stableStringify(thesis.modules)) throw new Error('Structural modules do not match the registered direction.');
  if (!/^[a-f0-9]{32}$/.test(grammar.sourceSpecFingerprint)) throw new Error('Invalid source specification fingerprint.');
  if (grammar.sourceSpecFingerprint !== handheldSourceSpecFingerprint(spec)) throw new Error('Handheld candidate source specification fingerprint does not match the authoritative source spec.');
  if (!Number.isInteger(grammar.seed) || grammar.seed < 0 || grammar.seed > 0xffffffff || grammar.seed !== candidate.seed) throw new Error('Grammar seed is invalid or mismatched.');
  assertRecordKeys(grammar.round, ['number', 'index', 'parentSemanticFingerprint', 'operation'], 'grammar.round');
  if (!Number.isInteger(grammar.round.number) || grammar.round.number < 1 || grammar.round.number !== candidate.generationRound || !Number.isInteger(grammar.round.index) || grammar.round.index < 0) throw new Error('Invalid grammar round identity.');
  if (grammar.round.parentSemanticFingerprint !== undefined && !/^[a-f0-9]{32}$/.test(grammar.round.parentSemanticFingerprint)) throw new Error('Invalid parent semantic fingerprint.');
  if (grammar.round.operation !== undefined && (grammar.round.operation !== 'local-edit' || !grammar.round.parentSemanticFingerprint)) throw new Error('A local edit requires a parent semantic fingerprint.');
  assertRecordKeys(grammar.refinement, Object.values(parameterScaleKeys), 'grammar.refinement');
  const resolved = refinementForParameters(grammar.archetype, grammar.directionId, candidate.parameters);
  for (const key of Object.values(parameterScaleKeys)) {
    const value = grammar.refinement[key];
    if (!Number.isFinite(value) || value < HANDHELD_REFINEMENT_BOUNDS.min - 1e-8 || value > HANDHELD_REFINEMENT_BOUNDS.max + 1e-8 || Math.abs(value - resolved[key]) > 1e-8) throw new Error(`Invalid or mismatched bounded refinement ${key}.`);
  }
  if (candidate.id !== identifyHandheldCandidate(candidate)) throw new Error('Handheld candidate ID does not match its semantic inputs.');
  assertRecordKeys(candidate.parameters, Object.keys(parameterBase), 'parameters');
  for (const key of Object.keys(parameterBase) as Array<keyof CandidateParameters>) {
    const value = candidate.parameters[key];
    const bounds = getHandheldParameterBounds(candidate, key);
    if (!Number.isFinite(value) || value < bounds.min - 1e-8 || value > bounds.max + 1e-8) throw new Error(`Parameter ${key} is outside its grammar bounds.`);
  }
}

/** Independent roots cannot be silently collapsed into one accepted structural direction. */
export function assertUniqueHandheldInitialRoots(candidates: readonly AssetCandidate[]): void {
  const directions = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate.grammar || candidate.grammar.round.parentSemanticFingerprint) continue;
    const direction = candidate.grammar.directionId;
    if (directions.has(direction)) throw new Error(`Duplicate independent initial root for structural direction ${direction}. Keep one initial root and its local-edit lineage.`);
    directions.add(direction);
  }
}
