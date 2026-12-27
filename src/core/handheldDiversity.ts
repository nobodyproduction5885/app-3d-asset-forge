import * as THREE from 'three';
import type { AssetCandidate, AssetFamilySpec } from '../types';
import { createAssetObject, disposeAssetObject } from './geometry';
import { hashObject } from './hash';
import { assertUniqueHandheldInitialRoots } from './handheldGrammar';
import { resolveLodPolicy } from './lodPolicy';

/** Technical shape gate. This contract never grants human-art or engine approval. */
export const HANDHELD_DIVERSITY_VERSION = '1.0.0' as const;
export const DIVERSITY_THRESHOLDS = Object.freeze({
  minimumDirections: 4,
  silhouetteDistance: 0.06,
  proportionDistance: 0.06,
  topologyDistance: 0.12,
  topologySupportProportionDistance: 0.04,
  projectionResolution: 80
});

type Point = [number, number, number];
interface Part {
  name: string;
  role: string;
  vertices: Point[];
  indices: number[];
}
export interface GeometryDiversitySignature {
  inventory: Record<string, number>;
  /** Role-labelled ratios are diagnostic only: labels never authorize structural difference. */
  ratios: Record<string, number>;
  /** Actual normalized mesh bounds and centers, matched without role or mesh-name labels. */
  geometryPartRatios: Array<{ size: Point; center: Point }>;
  vertexCount: number;
  triangleCount: number;
  /** Representation-neutral counts weld coincident final positions and remove duplicate triangles. */
  weldedVertexCount: number;
  uniqueTriangleCount: number;
  geometryFingerprint: string;
  topologyFingerprint: string;
  /** Filled, normalized orthographic triangle masks: front XY, side ZY, top XZ. */
  silhouettes: number[][];
}
export interface DiversityPair {
  left: string;
  right: string;
  inventoryDistance: number;
  proportionDistance: number;
  topologyDistance: number;
  silhouetteDistances: number[];
  silhouetteDistance: number;
  geometryDifferent: boolean;
  passed: boolean;
}
export interface HandheldDiversityReport {
  evaluatorVersion: typeof HANDHELD_DIVERSITY_VERSION;
  thresholds: typeof DIVERSITY_THRESHOLDS;
  candidateIds: string[];
  signatures: GeometryDiversitySignature[];
  pairs: DiversityPair[];
  passed: boolean;
  humanArtApproval: 'pending';
  scope: 'initial-structural-directions';
  geometryPolicy: { targetProfile: string; quality: 'prototype-ready'; lodLevel: 0 };
}

const round = (value: number) => Number(value.toFixed(6));
const roleFor = (name: string) => /haft|shaft/.test(name) ? 'shaft'
  : /grip|handle/.test(name) ? 'grip' : /blade|head|pick|face|peen/.test(name) ? 'working-head'
    : /guard/.test(name) ? 'guard' : /body|board|plank|dish/.test(name) ? 'body'
      : /boss/.test(name) ? 'boss' : /rim/.test(name) ? 'rim' : /pommel|counter|butt/.test(name) ? 'counterweight' : 'support';

function bounds(points: Point[]): { min: Point; max: Point; size: Point } {
  const min: Point = [Infinity, Infinity, Infinity];
  const max: Point = [-Infinity, -Infinity, -Infinity];
  for (const point of points) for (let axis = 0; axis < 3; axis++) {
    min[axis] = Math.min(min[axis], point[axis]); max[axis] = Math.max(max[axis], point[axis]);
  }
  return { min, max, size: max.map((value, axis) => value - min[axis]) as Point };
}

function project(parts: Part[], horizontal: number, vertical: number): number[] {
  const size = DIVERSITY_THRESHOLDS.projectionResolution;
  const mask = new Uint8Array(size * size);
  const cross = (ax: number, ay: number, bx: number, by: number, px: number, py: number) => (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  for (const part of parts) {
    const vertices = part.vertices.map((point) => [(point[horizontal] + 0.5) * (size - 4) + 2, (point[vertical] + 0.5) * (size - 4) + 2]);
    for (let index = 0; index < part.indices.length; index += 3) {
      const a = vertices[part.indices[index]], b = vertices[part.indices[index + 1]], c = vertices[part.indices[index + 2]];
      const area = cross(...a as [number, number], ...b as [number, number], ...c as [number, number]);
      if (Math.abs(area) < 1e-9) continue;
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const ab = cross(a[0], a[1], b[0], b[1], x + 0.5, y + 0.5);
        const bc = cross(b[0], b[1], c[0], c[1], x + 0.5, y + 0.5);
        const ca = cross(c[0], c[1], a[0], a[1], x + 0.5, y + 0.5);
        if ((ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0)) mask[y * size + x] = 1;
      }
    }
  }
  return Array.from(mask);
}

/** Reads final transformed triangles, never candidate labels, materials, seeds or grammar IDs. */
export function measureGeometryDiversity(object: THREE.Object3D): GeometryDiversitySignature {
  object.updateMatrixWorld(true);
  const parts: Part[] = [];
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh) || !child.visible || child.userData.collider) return;
    const position = child.geometry.getAttribute('position');
    if (!position) throw new Error('Diversity requires final mesh positions.');
    const vertices: Point[] = [];
    for (let index = 0; index < position.count; index++) {
      const point = new THREE.Vector3().fromBufferAttribute(position, index).applyMatrix4(child.matrixWorld);
      if (![point.x, point.y, point.z].every(Number.isFinite)) throw new Error('Diversity rejects non-finite final geometry.');
      vertices.push([point.x, point.y, point.z]);
    }
    const source = child.geometry.index;
    const indices = source ? Array.from({ length: source.count }, (_, index) => source.getX(index)) : vertices.map((_, index) => index);
    if (indices.length % 3 || indices.some((index) => !Number.isInteger(index) || index < 0 || index >= vertices.length)) throw new Error('Diversity rejects invalid final topology.');
    const name = child.name.replace(/-\d+$/, '');
    parts.push({ name, role: String(child.userData.structuralRole ?? roleFor(name)), vertices, indices });
  });
  if (!parts.length) throw new Error('Diversity requires final non-empty geometry.');
  const total = bounds(parts.flatMap((part) => part.vertices));
  const scale = Math.max(...total.size);
  if (scale < 1e-8) throw new Error('Diversity rejects zero-size geometry.');
  const center = total.min.map((value, axis) => (value + total.max[axis]) / 2);
  for (const part of parts) part.vertices = part.vertices.map((point) => point.map((value, axis) => (value - center[axis]) / scale) as Point);
  const inventory: Record<string, number> = {};
  const ratios: Record<string, number> = Object.fromEntries(total.size.map((value, index) => [`overall:${index}`, round(value / scale)]));
  const roles = new Map<string, Point[]>();
  for (const part of parts) {
    inventory[part.role] = (inventory[part.role] ?? 0) + 1;
    roles.set(part.role, [...(roles.get(part.role) ?? []), ...part.vertices]);
  }
  for (const [role, points] of roles) {
    const measured = bounds(points);
    for (let axis = 0; axis < 3; axis++) {
      ratios[`${role}:size:${axis}`] = round(measured.size[axis]);
      ratios[`${role}:center:${axis}`] = round((measured.min[axis] + measured.max[axis]) / 2);
    }
  }
  const geometricTriangles = new Map<string, string[]>();
  for (const part of parts) {
    const points = part.vertices.map((point) => point.map(round).join(','));
    for (let index = 0; index < part.indices.length; index += 3) {
      const triangle = part.indices.slice(index, index + 3).map((vertex) => points[vertex]).sort();
      geometricTriangles.set(triangle.join('|'), triangle);
    }
  }
  const vertexIncidences = new Map<string, number>();
  const edgeIncidences = new Map<string, number>();
  for (const triangle of geometricTriangles.values()) {
    for (const vertex of triangle) vertexIncidences.set(vertex, (vertexIncidences.get(vertex) ?? 0) + 1);
    for (const [a, b] of [[0, 1], [1, 2], [0, 2]]) {
      const edge = `${triangle[a]}|${triangle[b]}`;
      edgeIncidences.set(edge, (edgeIncidences.get(edge) ?? 0) + 1);
    }
  }
  return {
    inventory, ratios,
    geometryPartRatios: parts.map((part) => {
      const measured = bounds(part.vertices);
      return { size: measured.size.map(round) as Point, center: measured.min.map((value, axis) => round((value + measured.max[axis]) / 2)) as Point };
    }),
    vertexCount: parts.reduce((sum, part) => sum + part.vertices.length, 0),
    triangleCount: parts.reduce((sum, part) => sum + part.indices.length / 3, 0),
    weldedVertexCount: vertexIncidences.size,
    uniqueTriangleCount: geometricTriangles.size,
    geometryFingerprint: hashObject([...geometricTriangles.keys()].sort()),
    topologyFingerprint: hashObject({ vertices: vertexIncidences.size, triangles: geometricTriangles.size, edges: edgeIncidences.size, vertexIncidences: [...vertexIncidences.values()].sort((a, b) => a - b), edgeIncidences: [...edgeIncidences.values()].sort((a, b) => a - b) }),
    silhouettes: [project(parts, 0, 1), project(parts, 2, 1), project(parts, 0, 2)]
  };
}

function inventoryDistance(a: Record<string, number>, b: Record<string, number>): number {
  let intersection = 0, union = 0;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    intersection += Math.min(a[key] ?? 0, b[key] ?? 0); union += Math.max(a[key] ?? 0, b[key] ?? 0);
  }
  return union ? 1 - intersection / union : 0;
}

export function compareGeometryDiversity(left: string, right: string, a: GeometryDiversitySignature, b: GeometryDiversitySignature): DiversityPair {
  const inventory = inventoryDistance(a.inventory, b.inventory);
  // Symmetric nearest geometric correspondence: role renaming, ordering, and absent labels cannot inflate this signal.
  const descriptorDistance = (left: GeometryDiversitySignature['geometryPartRatios'][number], right: GeometryDiversitySignature['geometryPartRatios'][number]) => Math.max(...left.size.map((value, axis) => Math.abs(value - right.size[axis])), ...left.center.map((value, axis) => Math.abs(value - right.center[axis])));
  const directedDistance = (from: GeometryDiversitySignature['geometryPartRatios'], to: GeometryDiversitySignature['geometryPartRatios']) => Math.max(0, ...from.map((part) => Math.min(...to.map((other) => descriptorDistance(part, other)))));
  const proportions = Math.max(directedDistance(a.geometryPartRatios, b.geometryPartRatios), directedDistance(b.geometryPartRatios, a.geometryPartRatios), ...[0, 1, 2].map((axis) => Math.abs(a.ratios[`overall:${axis}`] - b.ratios[`overall:${axis}`])));
  const topology = Math.abs(a.uniqueTriangleCount - b.uniqueTriangleCount) / Math.max(a.uniqueTriangleCount, b.uniqueTriangleCount);
  const silhouettes = a.silhouettes.map((mask, view) => {
    let intersection = 0, union = 0;
    for (let index = 0; index < mask.length; index++) { intersection += mask[index] && b.silhouettes[view][index] ? 1 : 0; union += mask[index] || b.silhouettes[view][index] ? 1 : 0; }
    return union ? 1 - intersection / union : 0;
  });
  const silhouette = silhouettes.reduce((sum, value) => sum + value, 0) / silhouettes.length;
  const geometryDifferent = a.geometryFingerprint !== b.geometryFingerprint;
  const passed = geometryDifferent && silhouette >= DIVERSITY_THRESHOLDS.silhouetteDistance
    && (proportions >= DIVERSITY_THRESHOLDS.proportionDistance || (topology >= DIVERSITY_THRESHOLDS.topologyDistance && proportions >= DIVERSITY_THRESHOLDS.topologySupportProportionDistance));
  return { left, right, inventoryDistance: round(inventory), proportionDistance: round(proportions), topologyDistance: round(topology), silhouetteDistances: silhouettes.map(round), silhouetteDistance: round(silhouette), geometryDifferent, passed };
}

export function evaluateHandheldDiversity(spec: AssetFamilySpec, candidates: AssetCandidate[]): HandheldDiversityReport {
  assertUniqueHandheldInitialRoots(candidates);
  const targetProfile = spec.targets.find((item) => item.enabled)?.profile ?? 'engine-neutral-glb';
  const policy = resolveLodPolicy(spec.family.classification.archetype, targetProfile, 'prototype-ready');
  const signatures = candidates.map((candidate) => {
    const object = createAssetObject(spec, candidate, spec.generation.representativeVariants[0], 0, policy.levels[0].detailProfile);
    try { return measureGeometryDiversity(object); } finally { disposeAssetObject(object); }
  });
  const pairs: DiversityPair[] = [];
  for (let left = 0; left < candidates.length; left++) for (let right = left + 1; right < candidates.length; right++) pairs.push(compareGeometryDiversity(candidates[left].id, candidates[right].id, signatures[left], signatures[right]));
  return { evaluatorVersion: HANDHELD_DIVERSITY_VERSION, thresholds: DIVERSITY_THRESHOLDS, candidateIds: candidates.map((candidate) => candidate.id), signatures, pairs, passed: candidates.length >= DIVERSITY_THRESHOLDS.minimumDirections && pairs.every((pair) => pair.passed), humanArtApproval: 'pending', scope: 'initial-structural-directions', geometryPolicy: { targetProfile, quality: 'prototype-ready', lodLevel: 0 } };
}
