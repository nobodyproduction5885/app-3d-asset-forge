import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createAssetObject } from '../src/core/geometry';
import {
  generatorCapabilityManifest,
  UnsupportedGeneratorError
} from '../src/core/generators';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { findTemplateById, inferTemplate, resolveGeneratorTemplate } from '../src/core/taxonomy';
import { archetypeTemplates } from '../src/data/templates';

describe('generator resolution', () => {
  it('separates exact lookup from fuzzy inference and leaves unmatched requests unresolved', () => {
    expect(findTemplateById('single-bit-utility-axe')?.classification.archetype).toBe('axe');
    expect(findTemplateById('single-bit-utility')).toBeUndefined();
    expect(inferTemplate('an unrecognized orbital observatory mechanism')).toBeUndefined();
    expect(resolveGeneratorTemplate('an unrecognized orbital observatory mechanism')).toEqual({
      status: 'planning-only',
      reason: 'no-supported-generator'
    });
    expect(() => createFamilySpecFromDescription('an unrecognized orbital observatory mechanism')).toThrow(UnsupportedGeneratorError);
  });

  it('throws a typed error instead of substituting crate geometry for an unsupported archetype', () => {
    const spec = createFamilySpecFromDescription('A storage crate', 'storage-crate');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    spec.family.classification.archetype = 'orbital-observatory';
    expect(() => createAssetObject(spec, candidate)).toThrow(UnsupportedGeneratorError);
  });

  it('publishes a versioned capability entry for every implemented template and labels production and blockout stages honestly', () => {
    expect(generatorCapabilityManifest.schemaVersion).toBe('3.0');
    expect(generatorCapabilityManifest.capabilities.map((entry) => entry.templateId).sort())
      .toEqual(archetypeTemplates.map((template) => template.id).sort());
    const stages = Object.fromEntries(generatorCapabilityManifest.capabilities.map((entry) => [entry.archetype, entry.stage]));
    expect(stages).toMatchObject({ axe: 'realtime-production', foundation: 'realtime-production', wall: 'realtime-production', beacon: 'realtime-production', humanoid: 'blockout', canid: 'blockout', sloop: 'blockout' });
    expect(new Set(generatorCapabilityManifest.capabilities.map((entry) => entry.physicalClass))).toEqual(new Set([
      'handheld', 'modular-structure', 'inventory-placeable', 'mounted', 'humanoid', 'creature', 'ship'
    ]));
    expect(generatorCapabilityManifest.capabilities.every((entry) => entry.lodPolicyId.length > 0)).toBe(true);
  });
});
