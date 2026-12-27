import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import {
  assertCandidateBelongsToFamily,
  assertEnabledTarget,
  assertSafeDeclaredVariantKeys,
  BuildContractError
} from '../src/core/buildContract';
import { aggregateVariantValidations } from '../src/core/exporter';
import { createFamilySpecFromDescription } from '../src/core/spec';
import type { ValidationFinding, ValidationReport } from '../src/types';

function report(specFamilyId: string, buildId: string, finding: ValidationFinding): ValidationReport {
  return {
    id: `report-${finding.id}`,
    familyId: specFamilyId,
    buildId,
    profile: 'handheld-prop-v1',
    findings: [finding],
    passed: finding.severity === 'pass' ? 1 : 0,
    warnings: finding.severity === 'warning' ? 1 : 0,
    errors: finding.severity === 'error' ? 1 : 0,
    createdAt: '2026-08-30T00:00:00.000Z'
  };
}

describe('variant and build identity', () => {
  it('rejects empty, traversal, absolute, reserved, duplicate, and undeclared variant keys', () => {
    const spec = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
    const declared = spec.generation.representativeVariants[0]!;
    const invalidLists = [
      [],
      ['../escape'],
      ['folder/escape'],
      ['folder\\escape'],
      ['C:\\escape'],
      ['con'],
      [declared, declared],
      ['not-declared']
    ];
    invalidLists.forEach((keys) => expect(() => assertSafeDeclaredVariantKeys(spec, keys)).toThrow(BuildContractError));
  });

  it('rejects foreign candidates and targets that are not enabled by the family', () => {
    const spec = createFamilySpecFromDescription('A grounded iron utility axe', 'single-bit-utility-axe');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    expect(() => assertCandidateBelongsToFamily(spec, { ...candidate, familyId: 'fam_foreign' })).toThrow(/belongs to/);
    expect(() => assertEnabledTarget(spec, 'unreal-realtime')).toThrow(/not enabled/);
  });

  it('aggregates every variant deterministically and lets any variant error block the build decision', () => {
    const spec = createFamilySpecFromDescription('A grounded utility axe family', 'single-bit-utility-axe');
    const buildId = 'build_contract_test';
    const variants = spec.generation.representativeVariants.slice(0, 2);
    const passFinding: ValidationFinding = { id: 'pass', category: 'geometry', severity: 'pass', title: 'valid', detail: 'valid geometry', repairable: false };
    const errorFinding: ValidationFinding = { id: 'error', category: 'geometry', severity: 'error', title: 'invalid', detail: 'malformed geometry', repairable: true };
    const aggregate = aggregateVariantValidations(
      spec,
      buildId,
      variants,
      [report(spec.family.familyId, buildId, passFinding), report(spec.family.familyId, buildId, errorFinding)],
      '2026-08-30T00:00:00.000Z'
    );
    expect(aggregate.findings.map((finding) => finding.detail)).toEqual([
      `[${variants[0]}] valid geometry`,
      `[${variants[1]}] malformed geometry`
    ]);
    expect(aggregate.errors).toBe(1);
  });
});
