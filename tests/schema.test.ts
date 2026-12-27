import { describe, expect, it } from 'vitest';
import { validateAssetFamilySpec } from '../src/core/schema';
import { createFamilySpecFromDescription } from '../src/core/spec';
import {
  validateFamilySpecJsonSchema,
  validateProjectBindingsJsonSchema
} from '../src/core/jsonSchemaContracts';
import axeExample from '../examples/single-bit-utility-axe.forgeasset.json';
import wallExample from '../examples/modular-wall.forgeasset.json';

describe('runtime family schema', () => {
  it('accepts a locally drafted supported family', () => {
    const spec = createFamilySpecFromDescription('A grounded modular defensive wall family for Unity HDRP', 'modular-wall');
    expect(validateAssetFamilySpec(spec)).toEqual({ valid: true, issues: [] });
  });

  it('returns actionable paths for unsupported imported values', () => {
    const spec = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
    const result = validateAssetFamilySpec({
      ...spec,
      family: {
        ...spec.family,
        classification: { ...spec.family.classification, kind: 'gameplay-tier' },
        familyDna: { ...spec.family.familyDna, mutationBudget: 2 }
      }
    });
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.path)).toContain('family.classification.kind');
    expect(result.issues.map((issue) => issue.path)).toContain('family.familyDna.mutationBudget');
  });

  it('rejects unknown fields instead of silently retaining them', () => {
    const spec = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
    const value = { ...spec, machineOnlyPath: 'C:\\Samples\\Demo\\secret' };
    const runtime = validateAssetFamilySpec(value);
    const jsonSchema = validateFamilySpecJsonSchema(value);
    expect(runtime.valid).toBe(false);
    expect(runtime.issues).toContainEqual({ path: 'machineOnlyPath', message: 'Unknown property is not allowed.' });
    expect(jsonSchema.valid).toBe(false);
  });
});

describe('executable Draft 2020-12 contracts', () => {
  it('accepts both bundled forgeasset examples and their project bindings', () => {
    for (const example of [axeExample, wallExample]) {
      expect(validateFamilySpecJsonSchema(example)).toEqual({ valid: true, issues: [] });
      expect(validateProjectBindingsJsonSchema(example.projectBindings)).toEqual({ valid: true, issues: [] });
    }
  });

  it('rejects unknown fields, invalid enums, malformed dates, missing fields, and schema drift', () => {
    const source = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
    const invalidDocuments: unknown[] = [
      { ...source, unexpected: true },
      { ...source, targets: [{ ...source.targets[0], quality: 'prototype' }] },
      { ...source, createdAt: 'not-a-date' },
      { ...source, family: { ...source.family, displayName: undefined } },
      { ...source, schemaVersion: '2.0' }
    ];
    invalidDocuments.forEach((value) => expect(validateFamilySpecJsonSchema(value).valid).toBe(false));
  });

  it('keeps runtime and JSON-Schema acceptance decisions aligned for representative inputs', () => {
    const source = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
    const cases: unknown[] = [
      source,
      { ...source, extra: 'not allowed' },
      { ...source, generation: { ...source.generation, representativeVariants: [] } },
      { ...source, generation: { ...source.generation, representativeVariants: ['safe', 'safe'] } },
      { ...source, generation: { ...source.generation, representativeVariants: ['../escape'] } },
      { ...source, generation: { ...source.generation, baseSeed: -1 } },
      { ...source, targets: source.targets.map((target) => ({ ...target, enabled: false })) },
      { ...source, updatedAt: '2026-99-99T00:00:00Z' }
    ];
    for (const value of cases) {
      expect(validateAssetFamilySpec(value).valid).toBe(validateFamilySpecJsonSchema(value).valid);
    }
  });
});
