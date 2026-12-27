import { generateLegacyCandidates } from '../../src/core/candidates';
import { createFamilySpecFromDescription } from '../../src/core/spec';
import { normalizeWorkspace } from '../../src/core/workspace';
import { createOutpostStarter } from '../../src/core/collections';
export function collectionFixture() {
  const families = (['single-bit-utility-axe', 'modular-foundation', 'modular-wall', 'signal-beacon'] as const).map((template, index) => {
    const spec = createFamilySpecFromDescription('Grounded timber and forged iron production fixture for Unity HDRP and Unreal.', template);
    spec.family.familyId = `fam_collection_${index}`;
    spec.createdAt = spec.updatedAt = '2026-09-07T00:00:00.000Z';
    const candidate = generateLegacyCandidates(spec, 1, 42)[0]!;
    candidate.id = `cand_collection_${index}`;
    return { id: spec.family.familyId, spec, candidates: [candidate], selectedCandidateId: candidate.id, status: 'family-selected' as const, buildIds: [], createdAt: spec.createdAt, updatedAt: spec.updatedAt };
  });
  const state = normalizeWorkspace({ schemaVersion: 1, families });
  state.schemaVersion = 2; state.collections = [createOutpostStarter(state)]; return state;
}
