import { describe, expect, it } from 'vitest';
import { changeHandheldThesis, createRefinedRound, generateCandidates, generateLegacyCandidates, getHandheldInitialRepresentatives, migrateHandheldCandidate, patchHandheldCandidate } from '../src/core/candidates';
import { assertHandheldCandidate, getHandheldDirection, getHandheldGrammar, getHandheldParameterBounds, HANDHELD_ARCHETYPES, HANDHELD_CANDIDATE_CONTRACT_VERSION, HANDHELD_GRAMMAR_VERSION, handheldCanonicalStringify, handheldSemanticFingerprint, identifyHandheldCandidate } from '../src/core/handheldGrammar';
import { createFamilySpecFromDescription } from '../src/core/spec';
import type { AssetCandidate } from '../src/types';

const templates = { axe: 'single-bit-utility-axe', sword: 'straight-blade-sword', pickaxe: 'hafted-pickaxe', hammer: 'hafted-hammer', spear: 'shafted-spear', shield: 'round-shield' } as const;
const specFor = (archetype: typeof HANDHELD_ARCHETYPES[number]) => createFamilySpecFromDescription(`A grounded ${archetype} family`, templates[archetype]);

describe('bounded handheld grammar v1', () => {
  it.each(HANDHELD_ARCHETYPES)('%s registers six typed structural directions within one family boundary', (archetype) => {
    const grammar = getHandheldGrammar(archetype)!;
    expect(grammar.grammarVersion).toBe('1.0.0');
    expect(grammar.familyBoundary.length).toBeGreaterThan(25);
    expect(grammar.directions).toHaveLength(6);
    expect(new Set(grammar.directions.map((item) => item.id)).size).toBe(6);
    expect(new Set(grammar.directions.map((item) => handheldCanonicalStringify(item.modules))).size).toBe(6);
    for (const item of grammar.directions) {
      expect(item.modules.archetype).toBe(archetype);
      expect(item.name.length).toBeGreaterThan(8);
      expect(item.description.length).toBeGreaterThan(40);
    }
    const spec = specFor(archetype);
    const before = JSON.stringify(spec.family.familyDna);
    const candidates = generateCandidates(spec, 1, 6);
    expect(new Set(candidates.map((candidate) => candidate.grammar!.directionId)).size).toBe(6);
    expect(new Set(candidates.map((candidate) => candidate.id)).size).toBe(6);
    expect(JSON.stringify(spec.family.familyDna)).toBe(before);
    candidates.forEach((candidate) => {
      expect(candidate.name).toBe(getHandheldDirection(archetype, candidate.grammar!.directionId).name);
      expect(candidate.direction).toBe(getHandheldDirection(archetype, candidate.grammar!.directionId).description);
      expect(() => assertHandheldCandidate(spec, candidate)).not.toThrow();
    });
  });

  it('binds semantic inputs but excludes wall clock, random family IDs, labels, projects, and feedback', () => {
    const spec = specFor('sword');
    const first = generateCandidates(spec, 3, 6);
    const copied = structuredClone(spec);
    copied.family.familyId = 'fam_a_different_random_id';
    copied.family.displayName = 'Renamed display';
    copied.family.familySlug = 'renamed-project-neutral-alias';
    copied.family.summary = 'A different display note';
    copied.styleProfile.name = 'different display name';
    copied.styleProfile.notes.push('presentation only');
    copied.createdAt = '2000-01-01T00:00:00.000Z';
    copied.updatedAt = '2099-01-01T00:00:00.000Z';
    copied.projectBindings = [{ projectId: 'unrelated-project', externalAssetIds: ['new-alias'] }];
    expect(generateCandidates(copied, 3, 6).map((item) => item.id)).toEqual(first.map((item) => item.id));
    first.forEach((candidate) => {
      const decorated = { ...candidate, createdAt: '2030-01-01T00:00:00.000Z', rating: 5, reasonTags: ['Strong silhouette'], selected: true, name: 'Renamed card' };
      expect(identifyHandheldCandidate(decorated)).toBe(candidate.id);
    });
    copied.generation.baseSeed += 1;
    expect(generateCandidates(copied, 3, 6).map((item) => item.id)).not.toEqual(first.map((item) => item.id));
    expect(generateCandidates(spec, 4, 6).map((item) => item.id)).not.toEqual(first.map((item) => item.id));
    copied.generation.baseSeed = spec.generation.baseSeed;
    copied.family.familyDna.requiredSockets.push('custom-mount');
    expect(generateCandidates(copied, 3, 6)[0].id).not.toBe(first[0].id);
  });

  it('uses exact semantic numbers and canonical key order rather than rounded legacy hash semantics', () => {
    const candidate = generateCandidates(specFor('sword'))[0];
    const changed = structuredClone(candidate);
    changed.parameters.length += 1e-9;
    expect(identifyHandheldCandidate(changed)).not.toBe(candidate.id);
    expect(handheldSemanticFingerprint({ a: 1, b: 2 })).toBe(handheldSemanticFingerprint({ b: 2, a: 1 }));
    expect(handheldSemanticFingerprint({ a: 1 })).not.toBe(handheldSemanticFingerprint({ a: 1.000000001 }));
    changed.grammar!.grammarVersion = '2.0.0' as typeof HANDHELD_GRAMMAR_VERSION;
    expect(identifyHandheldCandidate(changed)).not.toBe(candidate.id);
  });

  it('validates family ownership independently from semantic identity and permits explicit child-family adoption', () => {
    const spec = specFor('sword');
    const candidate = generateCandidates(spec)[2];
    const childSpec = structuredClone(spec);
    childSpec.family.familyId = 'fam_child_explicit';
    childSpec.family.familySlug = 'sword-child';
    expect(() => assertHandheldCandidate(childSpec, candidate)).toThrow(/belong to this family/);
    const childSource = { ...candidate, familyId: childSpec.family.familyId };
    expect(identifyHandheldCandidate(childSource)).toBe(candidate.id);
    expect(() => assertHandheldCandidate(childSpec, childSource)).not.toThrow();
    const childCandidates = createRefinedRound(childSpec, childSource, [], 2);
    expect(childCandidates.every((item) => item.familyId === childSpec.family.familyId)).toBe(true);
    expect(childCandidates.every((item) => item.grammar!.directionId === candidate.grammar!.directionId)).toBe(true);
    expect(candidate.familyId).toBe(spec.family.familyId);
  });
  it('validates complete contracts, versions, directions, typed modules, bounds, seeds, and rounds', () => {
    const spec = specFor('axe');
    const candidate = generateCandidates(spec)[0];
    const mutations: Array<(value: AssetCandidate) => void> = [
      (value) => { delete value.grammar; },
      (value) => { delete value.candidateContractVersion; },
      (value) => { value.candidateContractVersion = '3.0' as typeof HANDHELD_CANDIDATE_CONTRACT_VERSION; },
      (value) => { value.grammar!.grammarVersion = '0.9.0' as typeof HANDHELD_GRAMMAR_VERSION; },
      (value) => { value.grammar!.directionId = 'double-bit-war-axe'; },
      (value) => { value.grammar!.modules = getHandheldDirection('sword', 'broad-taper').modules; },
      (value) => { value.grammar!.refinement.lengthScale = 2; },
      (value) => { value.parameters.length = Infinity; },
      (value) => { value.parameters.width = -1; },
      (value) => { value.parameters.curvature = 0.9; },
      (value) => { value.grammar!.seed += 1; },
      (value) => { value.grammar!.round.number += 1; },
      (value) => { value.grammar!.round.index = -1; },
      (value) => { value.grammar!.sourceSpecFingerprint = 'unbound'; },
      (value) => { value.id = 'random_authoritative_id'; }
    ];
    mutations.forEach((mutate) => {
      const invalid = structuredClone(candidate);
      mutate(invalid);
      expect(() => assertHandheldCandidate(spec, invalid)).toThrow();
    });
    expect(() => assertHandheldCandidate(specFor('hammer'), candidate)).toThrow(/archetype/);
    expect(() => generateCandidates(spec, 0)).toThrow();
    expect(() => generateCandidates(spec, 1, -1)).toThrow();
    expect(getHandheldGrammar('halberd')).toBeUndefined();
  });

  it.each(HANDHELD_ARCHETYPES)('%s refinement remains on every selected thesis over repeated rounds', (archetype) => {
    const spec = specFor(archetype);
    for (let selected of generateCandidates(spec, 1, 6)) {
      const originalModules = structuredClone(selected.grammar!.modules);
      const directionId = selected.grammar!.directionId;
      for (const round of [2, 3, 4, 5]) {
        const refined = createRefinedRound(spec, selected, ['Too ornate'], round);
        expect(refined).toHaveLength(4);
        expect(new Set(refined.map((candidate) => candidate.id)).size).toBe(4);
        for (const candidate of refined) {
          expect(candidate.grammar!.directionId).toBe(directionId);
          expect(candidate.grammar!.modules).toEqual(originalModules);
          expect(candidate.grammar!.round.parentSemanticFingerprint).toMatch(/^[a-f0-9]{32}$/);
          expect(candidate.name).toContain(getHandheldDirection(archetype, directionId).name);
          expect(() => assertHandheldCandidate(spec, candidate)).not.toThrow();
        }
        expect(createRefinedRound(spec, selected, ['Too ornate'], round).map((candidate) => candidate.id)).toEqual(refined.map((candidate) => candidate.id));
        selected = refined[0];
      }
    }
  });

  it('bounds direct edits, renews semantic identity, and keeps feedback nonauthoritative', () => {
    const spec = specFor('hammer');
    const candidate = generateCandidates(spec)[2];
    const before = JSON.stringify(candidate);
    const bounds = getHandheldParameterBounds(candidate, 'length');
    const edited = patchHandheldCandidate(spec, candidate, { parameters: { ...candidate.parameters, length: 400 } });
    expect(edited.parameters.length).toBe(bounds.max);
    expect(edited.grammar!.directionId).toBe(candidate.grammar!.directionId);
    expect(edited.grammar!.round.operation).toBe('local-edit');
    expect(edited.grammar!.round.parentSemanticFingerprint).toMatch(/^[a-f0-9]{32}$/);
    expect(patchHandheldCandidate(spec, candidate, { parameters: structuredClone(candidate.parameters) }).id).toBe(candidate.id);
    expect(patchHandheldCandidate(spec, candidate, { rating: 5 }).grammar!.round.parentSemanticFingerprint).toBeUndefined();
    expect(edited.grammar!.refinement.lengthScale).toBeCloseTo(1.08);
    expect(edited.id).not.toBe(candidate.id);
    expect(JSON.stringify(candidate)).toBe(before);
    expect(patchHandheldCandidate(spec, candidate, { rating: 5 }).id).toBe(candidate.id);
    expect(() => patchHandheldCandidate(spec, candidate, { id: 'override' })).toThrow();
    expect(() => patchHandheldCandidate(spec, candidate, { parameters: { ...candidate.parameters, length: NaN } })).toThrow();
  });

  it('reviews the latest edit of each initial thesis while preserving later refinement and distinct directions', () => {
    const spec = specFor('sword');
    const initial = generateCandidates(spec, 1, 6);
    const firstEdit = patchHandheldCandidate(spec, initial[0], { parameters: { ...initial[0].parameters, length: initial[0].parameters.length * 1.01 } });
    const finalEdit = patchHandheldCandidate(spec, firstEdit, { parameters: { ...firstEdit.parameters, width: firstEdit.parameters.width * 1.01 } });
    const refined = createRefinedRound(spec, finalEdit, [], 2);
    const refinedEdit = patchHandheldCandidate(spec, refined[0], { parameters: { ...refined[0].parameters, length: refined[0].parameters.length * 1.01 } });
    const history = [...initial, firstEdit, finalEdit, ...refined, refinedEdit];
    const representatives = getHandheldInitialRepresentatives(history);
    expect(representatives).toHaveLength(6);
    expect(representatives[0].id).toBe(finalEdit.id);
    expect(representatives.map((candidate) => candidate.grammar!.directionId)).toEqual(initial.map((candidate) => candidate.grammar!.directionId));
    expect(representatives.slice(1).map((candidate) => candidate.id)).toEqual(initial.slice(1).map((candidate) => candidate.id));
    expect(() => generateCandidates(spec, 1, 42)).toThrow(/6.*unique.*directions/);
    expect(getHandheldInitialRepresentatives(refined)).toHaveLength(0);
    // A removed/unrelated ancestor cannot turn a local edit into an independent initial direction.
    expect(getHandheldInitialRepresentatives([...initial.slice(1), finalEdit])).toHaveLength(5);
    expect(initial[0].grammar!.round.parentSemanticFingerprint).toBeUndefined();
  });
  it('explicit thesis change adopts the requested registered modules with a fresh semantic identity', () => {
    const spec = specFor('axe');
    const original = generateCandidates(spec)[0];
    const changed = changeHandheldThesis(spec, original, 'deep-beard', 2);
    expect(changed.grammar!.directionId).toBe('deep-beard');
    expect(changed.grammar!.modules).toEqual(getHandheldDirection('axe', 'deep-beard').modules);
    expect(changed.id).not.toBe(original.id);
    expect(original.grammar!.directionId).toBe('compact-wedge');
    expect(changeHandheldThesis(spec, original, 'deep-beard', 2).id).toBe(changed.id);
  });

  it('preserves legacy bytes and explicitly creates a migrated candidate without guessing a historical thesis', () => {
    const spec = specFor('axe');
    const legacy = generateLegacyCandidates(spec)[0];
    const bytes = JSON.stringify(legacy);
    expect(legacy.grammar).toBeUndefined();
    expect(() => assertHandheldCandidate(spec, legacy)).not.toThrow();
    const refined = createRefinedRound(spec, legacy, [], 2);
    expect(refined.every((candidate) => candidate.grammar === undefined)).toBe(true);
    expect(refined.every((candidate) => Math.abs(candidate.parameters.length / legacy.parameters.length - 1) <= 0.02)).toBe(true);
    const migrated = migrateHandheldCandidate(spec, legacy, 'deep-beard', 2);
    expect(migrated.grammarMigration).toEqual({ fromGrammarVersion: 'legacy-unversioned', sourceCandidateId: legacy.id, policy: 'explicit-thesis-adoption-v1' });
    expect(migrated.grammar!.directionId).toBe('deep-beard');
    expect(migrated.candidateContractVersion).toBe('2.0');
    expect(JSON.stringify(legacy)).toBe(bytes);
    expect(migrateHandheldCandidate(spec, { ...legacy, id: 'different-historical-random-id' }, 'deep-beard', 2).id).toBe(migrated.id);
    const future = { ...migrated, grammar: { ...migrated.grammar!, grammarVersion: '9.0.0' as typeof HANDHELD_GRAMMAR_VERSION } };
    const futureBytes = JSON.stringify(future);
    expect(() => migrateHandheldCandidate(spec, future, 'compact-wedge', 3)).toThrow(/version/);
    expect(JSON.stringify(future)).toBe(futureBytes);
  });
});
