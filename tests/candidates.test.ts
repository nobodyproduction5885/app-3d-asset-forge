import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createFamilySpecFromDescription } from '../src/core/spec';

describe('candidate generation', () => {
  it('reuses fixed numeric parameters for the same spec and round', () => {
    const spec = createFamilySpecFromDescription('A grounded steel sword family', 'straight-blade-sword');
    const first = generateCandidates(spec, 1).map((candidate) => ({ seed: candidate.seed, parameters: candidate.parameters }));
    const second = generateCandidates(spec, 1).map((candidate) => ({ seed: candidate.seed, parameters: candidate.parameters }));
    expect(first).toEqual(second);
  });
});
