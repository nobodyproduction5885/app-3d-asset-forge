import { mkdirSync, writeFileSync } from 'node:fs';
import * as THREE from 'three';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { compareGeometryDiversity, evaluateHandheldDiversity, measureGeometryDiversity } from '../src/core/handheldDiversity';
import { createAssetObject, disposeAssetObject } from '../src/core/geometry';

const families = ['single-bit-utility-axe', 'straight-blade-sword', 'hafted-pickaxe', 'hafted-hammer', 'shafted-spear', 'round-shield'];
describe('final geometry handheld diversity v1', () => {
  it.each(families)('%s passes every initial structural pair and reproduces its geometry signals', (template) => {
    const spec = createFamilySpecFromDescription('Grounded utility family', template);
    spec.targets = [{ profile: 'engine-neutral-glb', quality: 'prototype-ready', enabled: true }];
    const candidates = generateCandidates(spec, 1, 6);
    const report = evaluateHandheldDiversity(spec, candidates);
    expect(report.pairs, JSON.stringify(report.pairs.filter((pair) => !pair.passed).map((pair) => ({ ...pair, left: candidates.find((candidate) => candidate.id === pair.left)?.grammar?.directionId, right: candidates.find((candidate) => candidate.id === pair.right)?.grammar?.directionId })))).toHaveLength(15);
    expect(report.passed, JSON.stringify(report.pairs.filter((pair) => !pair.passed).map((pair) => ({ ...pair, left: candidates.find((candidate) => candidate.id === pair.left)?.grammar?.directionId, right: candidates.find((candidate) => candidate.id === pair.right)?.grammar?.directionId })))).toBe(true);
    expect(evaluateHandheldDiversity(spec, generateCandidates(spec, 1, 6))).toEqual(report);
    if (process.env.ISSUE22_EVIDENCE_DIR) {
      mkdirSync(process.env.ISSUE22_EVIDENCE_DIR, { recursive: true });
      writeFileSync(join(process.env.ISSUE22_EVIDENCE_DIR, `${spec.family.classification.archetype}-diversity.json`), JSON.stringify({ ...report, candidates, signatures: report.signatures.map(({ silhouettes, ...signature }) => ({ ...signature, silhouettePixels: silhouettes.map((mask) => mask.reduce((sum, pixel) => sum + pixel, 0)) })) }, null, 2));
    }
  }, 30000);

  it.each(families)('%s rejects renamed small rotations and anisotropic scaling', (template) => {
    const spec = createFamilySpecFromDescription('Near-duplicate perturbation audit', template);
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const original = createAssetObject(spec, candidate);
    const baseline = measureGeometryDiversity(original);
    try {
      for (const [label, mutate] of [
        ['yaw-0.01rad', (object: typeof original) => { object.rotation.y += 0.01; }],
        ['yaw-0.03rad', (object: typeof original) => { object.rotation.y += 0.03; }],
        ['x-scale-1.01', (object: typeof original) => { object.scale.x *= 1.01; }],
        ['x-scale-1.025', (object: typeof original) => { object.scale.x *= 1.025; }],
        ['z-scale-1.025', (object: typeof original) => { object.scale.z *= 1.025; }]
      ] as const) {
        const duplicate = original.clone(true);
        mutate(duplicate);
        duplicate.traverse((part) => { part.name = `renamed-${part.name}`; });
        const pair = compareGeometryDiversity('original', label, baseline, measureGeometryDiversity(duplicate));
        expect(pair.passed, `${template}/${label}: ${JSON.stringify(pair)}`).toBe(false);
      }
    } finally { disposeAssetObject(original); }
  });

  it.each(families)('%s rejects name and structural-role spoofing under both small yaw perturbations for every thesis', (template) => {
    const spec = createFamilySpecFromDescription('Near-duplicate perturbation audit', template);
    for (const candidate of generateCandidates(spec, 1, 6)) {
      const original = createAssetObject(spec, candidate);
      const baseline = measureGeometryDiversity(original);
      try {
        for (const yaw of [0.01, 0.03]) {
          const duplicate = original.clone(true);
          duplicate.rotation.y += yaw;
          duplicate.traverse((part) => {
            part.name = `spoofed-${part.name}`;
            if (part.userData.structuralRole) part.userData.structuralRole = `spoofed-${part.userData.structuralRole}`;
          });
          const pair = compareGeometryDiversity('original', 'renamed-role-yaw', baseline, measureGeometryDiversity(duplicate));
          expect(pair.passed, `${template}/${candidate.grammar!.directionId}/yaw-${yaw}: ${JSON.stringify(pair)}`).toBe(false);
          expect(pair.proportionDistance).toBeLessThan(0.06);
        }
      } finally { disposeAssetObject(original); }
    }
  });
  it.each(families)('%s ignores indexed versus expanded vertex storage under small scale perturbations for every thesis', (template) => {
    const spec = createFamilySpecFromDescription('Equivalent indexing audit', template);
    for (const candidate of generateCandidates(spec, 1, 6)) {
      const original = createAssetObject(spec, candidate);
      const baseline = measureGeometryDiversity(original);
      try {
        for (const scaleAxis of ['none', 'x', 'z'] as const) {
          const duplicate = original.clone(true);
          duplicate.traverse((part) => {
            if (part instanceof THREE.Mesh && part.geometry.index) part.geometry = part.geometry.toNonIndexed();
          });
          if (scaleAxis !== 'none') duplicate.scale[scaleAxis] *= 1.025;
          const signature = measureGeometryDiversity(duplicate);
          const pair = compareGeometryDiversity('indexed', 'expanded', baseline, signature);
          expect(signature.uniqueTriangleCount).toBe(baseline.uniqueTriangleCount);
          expect(signature.weldedVertexCount).toBe(baseline.weldedVertexCount);
          expect(pair.topologyDistance).toBe(0);
          if (scaleAxis === 'none') {
            expect(signature.geometryFingerprint).toBe(baseline.geometryFingerprint);
            expect(signature.topologyFingerprint).toBe(baseline.topologyFingerprint);
          }
          expect(pair.passed, `${template}/${candidate.grammar!.directionId}/${scaleAxis}: ${JSON.stringify(pair)}`).toBe(false);
        }
      } finally { disposeAssetObject(original); }
    }
  });

  it.each(['x', 'z'] as const)('rejects equivalent midpoint-subdivided spear surfaces with a 2.5 percent %s scale', (scaleAxis) => {
    const spec = createFamilySpecFromDescription('Equivalent subdivided surface audit', 'shafted-spear');
    for (const candidate of generateCandidates(spec, 1, 6)) {
      const original = createAssetObject(spec, candidate);
      const baseline = measureGeometryDiversity(original);
      try {
        const duplicate = original.clone(true);
        duplicate.traverse((part) => {
          if (!(part instanceof THREE.Mesh) || part.userData.collider) return;
          const geometry = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry;
          const positions = geometry.getAttribute('position');
          const subdivided: number[] = [];
          for (let index = 0; index < positions.count; index += 3) {
            const a = new THREE.Vector3().fromBufferAttribute(positions, index);
            const b = new THREE.Vector3().fromBufferAttribute(positions, index + 1);
            const c = new THREE.Vector3().fromBufferAttribute(positions, index + 2);
            const ab = a.clone().add(b).multiplyScalar(0.5), bc = b.clone().add(c).multiplyScalar(0.5), ca = c.clone().add(a).multiplyScalar(0.5);
            for (const point of [a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca]) subdivided.push(point.x, point.y, point.z);
          }
          part.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(subdivided, 3));
        });
        duplicate.scale[scaleAxis] *= 1.025;
        const pair = compareGeometryDiversity('original', 'equivalent-subdivision', baseline, measureGeometryDiversity(duplicate));
        expect(pair.topologyDistance).toBeGreaterThanOrEqual(0.12);
        expect(pair.proportionDistance).toBeLessThan(0.04);
        expect(pair.passed, `${candidate.grammar!.directionId}/${scaleAxis}: ${JSON.stringify(pair)}`).toBe(false);
      } finally { disposeAssetObject(original); }
    }
  });
  it.each(families)('%s rejects a renamed and uniformly scaled near duplicate', (template) => {
    const spec = createFamilySpecFromDescription('Grounded utility family', template);
    const candidate = generateCandidates(spec, 1, 1)[0];
    const original = createAssetObject(spec, candidate);
    const duplicate = original.clone(true);
    duplicate.scale.multiplyScalar(1.025);
    duplicate.traverse((part) => { part.name = `renamed-${part.name}`; });
    try {
      const a = measureGeometryDiversity(original), b = measureGeometryDiversity(duplicate);
      const pair = compareGeometryDiversity('original', 'renamed-scaled', a, b);
      expect(pair.silhouetteDistance).toBe(0);
      expect(pair.passed).toBe(false);
      expect(compareGeometryDiversity('original', 'identical', a, a).passed).toBe(false);
      // Metadata/inventory claims alone cannot authorize unchanged triangles.
      expect(compareGeometryDiversity('original', 'spoofed', a, { ...a, inventory: { invented: 20 }, geometryFingerprint: 'spoof' }).passed).toBe(false);
    } finally { disposeAssetObject(original); }
  });
});
