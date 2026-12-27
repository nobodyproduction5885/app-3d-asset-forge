import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createAssetObject, collectGeometryMetrics, disposeAssetObject } from '../src/core/geometry';
import { createFamilySpecFromDescription } from '../src/core/spec';

const cases = [
  ['single-bit-utility-axe', 'axe'],
  ['straight-blade-sword', 'sword'],
  ['hafted-pickaxe', 'pickaxe'],
  ['hafted-hammer', 'hammer'],
  ['shafted-spear', 'spear'],
  ['round-shield', 'shield'],
  ['modular-foundation', 'foundation'],
  ['modular-wall', 'wall'],
  ['signal-beacon', 'beacon'],
  ['storage-crate', 'crate'],
  ['humanoid-base', 'humanoid'],
  ['quadruped-canid', 'canid'],
  ['single-mast-sloop', 'sloop'],
  ['deck-cannon', 'cannon']
] as const;

describe('procedural geometry', () => {
  for (const [templateId, archetype] of cases) {
    it(`generates finite ${archetype} geometry and required sockets`, () => {
      const spec = createFamilySpecFromDescription(`Generate a grounded ${archetype}`, templateId);
      const candidate = generateCandidates(spec, 1, 1)[0]!;
      const object = createAssetObject(spec, candidate);
      const metrics = collectGeometryMetrics(object);
      expect(metrics.meshCount).toBeGreaterThan(0);
      expect(metrics.triangleCount).toBeGreaterThan(0);
      expect(metrics.nonFinitePositions).toBe(0);
      expect(metrics.degenerateTriangles).toBe(0);
      expect(metrics.normalCoverage).toBeGreaterThanOrEqual(0.99);
      expect(metrics.uvCoverage).toBeGreaterThanOrEqual(0.95);
      expect(metrics.colliderCount).toBeGreaterThan(0);
      expect(spec.family.familyDna.requiredSockets.every((socket) => metrics.socketNames.includes(socket))).toBe(true);
      expect(Object.values(metrics.bounds).every((value) => Number.isFinite(value) && value > 0)).toBe(true);
      disposeAssetObject(object);
    });
  }

  for (const [templateId, archetype] of cases) {
    it(`rebuilds distinct monotonic LOD geometry for the ${archetype} generator`, () => {
      const spec = createFamilySpecFromDescription(`Generate a grounded ${archetype}`, templateId);
      const candidate = generateCandidates(spec, 1, 1)[0]!;
      const objects = [0, 1, 2].map((level) => createAssetObject(spec, candidate, undefined, level as 0 | 1 | 2));
      const metrics = objects.map(collectGeometryMetrics);
      expect(metrics[1]!.vertexCount).toBeLessThan(metrics[0]!.vertexCount);
      expect(metrics[2]!.vertexCount).toBeLessThan(metrics[1]!.vertexCount);
      expect(metrics[1]!.triangleCount).toBeLessThan(metrics[0]!.triangleCount);
      expect(metrics[2]!.triangleCount).toBeLessThan(metrics[1]!.triangleCount);
      for (const entry of metrics) {
        expect(spec.family.familyDna.requiredSockets.every((socket) => entry.socketNames.includes(socket))).toBe(true);
        expect(entry.colliderCount).toBeGreaterThan(0);
      }
      objects.forEach(disposeAssetObject);
    });
  }
});
