import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { generateCandidates, generateLegacyCandidates } from '../src/core/candidates';
import { collectGeometryMetrics, createAssetObject, disposeAssetObject } from '../src/core/geometry';
import { hashObject } from '../src/core/hash';
import { createFamilySpecFromDescription } from '../src/core/spec';

const families = ['single-bit-utility-axe', 'straight-blade-sword', 'hafted-pickaxe', 'hafted-hammer', 'shafted-spear', 'round-shield'];

function shapeHash(object: THREE.Object3D): string {
  object.updateMatrixWorld(true);
  const parts: unknown[] = [];
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    parts.push({ name: child.name, position: Array.from(child.geometry.getAttribute('position').array), indices: Array.from(child.geometry.index!.array), matrix: child.matrixWorld.elements });
  });
  return hashObject(parts);
}

describe('bounded handheld physical grammar', () => {
  for (const template of families) {
    it(`constructs all six ${template} theses with family DNA and clean geometry at every LOD`, () => {
      const spec = createFamilySpecFromDescription('A grounded work asset', template);
      const sourceDna = structuredClone(spec.family.familyDna);
      const candidates = generateCandidates(spec, 1, 6);
      const inventories: string[] = [];
      const topologies: string[] = [];
      const proportions: string[] = [];
      for (const candidate of candidates) {
        const objects = ([0, 1, 2] as const).map((lod) => createAssetObject(spec, candidate, undefined, lod));
        const metrics = objects.map(collectGeometryMetrics);
        const colliderIdentity = objects.map((object) => object.children.filter((child) => child.userData.collider).map((child) => ({ name: child.name, position: child.position.toArray(), data: child.userData })));
        expect(colliderIdentity[1], candidate.name).toEqual(colliderIdentity[0]);
        expect(colliderIdentity[2], candidate.name).toEqual(colliderIdentity[0]);
        for (const object of objects) {
          object.updateMatrixWorld(true);
          const colliderBounds = object.children.filter((child) => child.userData.collider).map((child) => {
            const size = child.userData.size as { x: number; y: number; z: number };
            return new THREE.Box3().setFromCenterAndSize(child.getWorldPosition(new THREE.Vector3()), new THREE.Vector3(size.x, size.y, size.z)).expandByScalar(.00002);
          });
          object.traverse((child) => {
            if (child instanceof THREE.Mesh) expect(colliderBounds.some((bounds) => bounds.containsBox(new THREE.Box3().setFromObject(child))), `${candidate.name}: ${child.name} collider coverage`).toBe(true);
          });
        }
        for (const entry of metrics) {
          expect(entry.nonFinitePositions, candidate.name).toBe(0);
          expect(entry.degenerateTriangles, candidate.name).toBe(0);
          expect(entry.invalidIndexCount, candidate.name).toBe(0);
          expect(entry.uvCoverage, candidate.name).toBeGreaterThanOrEqual(.95);
          expect(entry.normalCoverage, candidate.name).toBe(1);
          expect(entry.nonFiniteTangents, candidate.name).toBe(0);
          expect(entry.colliderCount, candidate.name).toBeGreaterThan(0);
          expect(spec.family.familyDna.requiredSockets.every((socket) => entry.socketNames.includes(socket)), candidate.name).toBe(true);
        }
        expect(metrics[0].triangleCount, candidate.name).toBeGreaterThan(metrics[1].triangleCount);
        expect(metrics[1].triangleCount, candidate.name).toBeGreaterThan(metrics[2].triangleCount);
        const names: string[] = [];
        objects[0].traverse((child) => { if (child instanceof THREE.Mesh) { names.push(child.name); expect(child.userData.structuralRole).toBeTruthy(); } });
        inventories.push(names.sort().join('|'));
        topologies.push(shapeHash(objects[0]));
        const bounds = metrics[0].bounds;
        proportions.push([bounds.width / bounds.height, bounds.depth / bounds.height].map((value) => value.toFixed(2)).join(':'));
        objects.forEach(disposeAssetObject);
      }
      expect(new Set(inventories).size).toBeGreaterThanOrEqual(4);
      expect(new Set(topologies).size).toBe(6);
      expect(new Set(proportions).size).toBeGreaterThanOrEqual(4);
      expect(spec.family.familyDna).toEqual(sourceDna);
    });
  }

  it('keeps the swept axe grip and binding rings centered on its continuous wooden haft', () => {
    const spec = createFamilySpecFromDescription('Work axe', 'single-bit-utility-axe');
    const candidate = generateCandidates(spec, 1, 6).find((entry) => entry.grammar?.directionId === 'swept-haft')!;
    for (const lod of [0, 1, 2] as const) {
      const object = createAssetObject(spec, candidate, 'bound-stone-new', lod);
      object.updateMatrixWorld(true);
      const haft = object.getObjectByName('swept-haft') as THREE.Mesh<THREE.TubeGeometry>;
      const sleeve = object.getObjectByName('grip') as THREE.Mesh<THREE.TubeGeometry>;
      function actualRingCenters(part: THREE.Mesh<THREE.TubeGeometry>): THREE.Vector3[] {
        const { tubularSegments, radialSegments } = part.geometry.parameters;
        const positions = part.geometry.getAttribute('position');
        return Array.from({ length: tubularSegments + 1 }, (_, ring) => {
          const center = new THREE.Vector3();
          for (let side = 0; side < radialSegments; side += 1) center.add(new THREE.Vector3().fromBufferAttribute(positions, ring * (radialSegments + 1) + side));
          return center.divideScalar(radialSegments).applyMatrix4(part.matrixWorld);
        });
      }
      const centers = actualRingCenters(haft);
      const distanceToHaft = (point: THREE.Vector3) => Math.min(...centers.slice(1).map((center, index) => new THREE.Line3(centers[index], center).closestPointToPoint(point, true, new THREE.Vector3()).distanceTo(point)));
      for (const center of actualRingCenters(sleeve)) expect(distanceToHaft(center)).toBeLessThan(candidate.parameters.handleRadius * .24);
      for (const wrap of object.children.filter((child) => child.name.startsWith('physical-binding-'))) expect(distanceToHaft(wrap.getWorldPosition(new THREE.Vector3()))).toBeLessThan(candidate.parameters.handleRadius * .24);
      expect(distanceToHaft(object.getObjectByName('socket_grip-primary')!.getWorldPosition(new THREE.Vector3()))).toBeLessThan(candidate.parameters.handleRadius * .24);
      disposeAssetObject(object);
    }
  });

  it('keeps historical objects on the unversioned geometry path and replays them exactly', () => {
    for (const template of families) {
      const spec = createFamilySpecFromDescription('Legacy work asset', template);
      const candidate = generateLegacyCandidates(spec, 1, 1)[0];
      const before = JSON.stringify(candidate);
      const first = createAssetObject(spec, candidate);
      const second = createAssetObject(spec, JSON.parse(before));
      expect(first.userData).not.toHaveProperty('grammar');
      expect(shapeHash(first)).toBe(shapeHash(second));
      expect(JSON.stringify(candidate)).toBe(before);
      disposeAssetObject(first); disposeAssetObject(second);
    }
  });

  it('preserves axe construction, condition, attachment and grip pivot semantics for each new thesis', () => {
    const spec = createFamilySpecFromDescription('Work axe', 'single-bit-utility-axe');
    for (const candidate of generateCandidates(spec, 1, 6)) {
      const stone = createAssetObject(spec, candidate, 'bound-stone-weathered', 0, undefined, 'complete', { construction: 'bound-stone', condition: 'weathered', assetState: 'complete' });
      const steel = createAssetObject(spec, candidate, 'forged-steel-new', 0, undefined, 'complete', { construction: 'forged-steel', condition: 'new', assetState: 'complete' });
      expect(stone.getObjectByName('knapped-stone-head')).toBeTruthy();
      expect(stone.getObjectByName('physical-binding-1')).toBeTruthy();
      expect(stone.getObjectByName('forged-eye-socket')).toBeUndefined();
      expect(steel.getObjectByName('refined-forged-head')).toBeTruthy();
      expect(steel.getObjectByName('forged-eye-socket')).toBeTruthy();
      expect(steel.getObjectByName('haft-wedge')).toBeTruthy();
      expect(steel.getObjectByName('physical-binding-1')).toBeUndefined();
      for (const object of [stone, steel]) {
        expect(object.getObjectByName('socket_grip-primary')!.position.length()).toBe(0);
        expect(object.userData.colliderPolicy).toBe('handheld-grammar-compound-collider-v1');
        expect(object.userData.structuralReviewRequired).toBe(true);
      }
      expect(shapeHash(stone)).not.toBe(shapeHash(steel));
      disposeAssetObject(stone); disposeAssetObject(steel);
    }
  });
});
