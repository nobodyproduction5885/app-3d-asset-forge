import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createAssetObject, collectGeometryMetrics, disposeAssetObject } from '../src/core/geometry';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { validateFamily } from '../src/core/validation';

describe('validation', () => {
  it('produces separate taxonomy, geometry, performance, and provenance findings', () => {
    const spec = createFamilySpecFromDescription('A grounded iron hammer for Unity HDRP', 'hafted-hammer');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const object = createAssetObject(spec, candidate);
    const report = validateFamily(spec, candidate, collectGeometryMetrics(object));
    disposeAssetObject(object);
    const categories = new Set(report.findings.map((finding) => finding.category));
    expect(categories.has('taxonomy')).toBe(true);
    expect(categories.has('geometry')).toBe(true);
    expect(categories.has('performance')).toBe(true);
    expect(categories.has('provenance')).toBe(true);
  });
});
