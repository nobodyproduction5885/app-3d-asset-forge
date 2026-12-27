import { describe, expect, it } from 'vitest';
import { createFamilySpecFromDescription, normalizeImportedSpec } from '../src/core/spec';

describe('family specifications', () => {
  it('keeps gameplay semantics out of canonical family identity', () => {
    const spec = createFamilySpecFromDescription('A legendary T5 Ember faction steel axe for game-sample-catalog', 'single-bit-utility-axe');
    expect(spec.family.familySlug).toBe('hafted-axe-single-bit-utility');
    expect(spec.family.familySlug).not.toMatch(/t5|legendary|ember|game-sample-catalog/);
  });

  it('normalizes imported family slugs', () => {
    const spec = createFamilySpecFromDescription('A storage crate', 'storage-crate');
    const imported = normalizeImportedSpec({ ...spec, family: { ...spec.family, familySlug: 'Container Crate' } });
    expect(imported.family.familySlug).toBe('container-crate');
  });

  it('enables both declared realtime engine targets without changing the default declaration order', () => {
    const spec = createFamilySpecFromDescription('A grounded modular asset for Unity HDRP and Unreal.', 'modular-foundation');
    expect(spec.targets).toEqual([
      { profile: 'unity-hdrp-realtime', quality: 'game-ready', enabled: true },
      { profile: 'unreal-realtime', quality: 'game-ready', enabled: true }
    ]);
  });

  it('reports a missing canonical family slug instead of inventing one', () => {
    const spec = createFamilySpecFromDescription('A storage crate', 'storage-crate');
    const family = { ...spec.family } as Partial<typeof spec.family>;
    delete family.familySlug;
    expect(() => normalizeImportedSpec({ ...spec, family })).toThrow(/family\.familySlug: Must be a string with at least 1 non-whitespace character/);
  });
});

it('rejects structurally invalid imported schemas with actionable paths', () => {
  const spec = createFamilySpecFromDescription('A storage crate', 'storage-crate');
  expect(() => normalizeImportedSpec({
    ...spec,
    family: {
      ...spec.family,
      familyDna: { ...spec.family.familyDna, mutationBudget: 3 },
      variantAxes: [{ key: 'condition', label: 'Condition', values: ['new'], selectedValues: ['missing'], required: true }]
    }
  })).toThrow(/family\.familyDna\.mutationBudget|selectedValues/);
});
