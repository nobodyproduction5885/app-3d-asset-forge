import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { compileBuild } from '../src/core/exporter';
import type { ExportedGlbAudit, ExportedGlbPartAudit } from '../src/core/glbAudit';
import { inspectExportedGlb } from '../src/core/glbAudit';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';

interface TestAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType?: number;
}

interface TestBufferView {
  byteOffset?: number;
}

interface TestPrimitive {
  attributes?: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
}

interface TestNode {
  name?: string;
  children?: number[];
  mesh?: number;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  extras?: Record<string, unknown>;
}

interface TestDocument {
  nodes?: TestNode[];
  meshes?: Array<{ name?: string; primitives?: TestPrimitive[] }>;
  materials?: Array<{ name?: string; extras?: Record<string, unknown>; [key: string]: unknown }>;
  accessors?: TestAccessor[];
  bufferViews?: TestBufferView[];
}

interface ParsedTestGlb {
  document: TestDocument;
  binary: Uint8Array;
}

function parseTestGlb(buffer: ArrayBuffer): ParsedTestGlb {
  const view = new DataView(buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)).replaceAll('\0', '').trimEnd()) as TestDocument;
  const binaryHeader = 20 + jsonLength;
  const binaryLength = view.getUint32(binaryHeader, true);
  return { document: json, binary: new Uint8Array(buffer, binaryHeader + 8, binaryLength).slice() };
}

function encodeTestGlb(document: TestDocument, binary: Uint8Array): ArrayBuffer {
  const rawJson = new TextEncoder().encode(JSON.stringify(document));
  const paddedJsonLength = Math.ceil(rawJson.length / 4) * 4;
  const paddedBinaryLength = Math.ceil(binary.length / 4) * 4;
  const output = new Uint8Array(12 + 8 + paddedJsonLength + 8 + paddedBinaryLength);
  const view = new DataView(output.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, output.length, true);
  view.setUint32(12, paddedJsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  output.fill(0x20, 20, 20 + paddedJsonLength);
  output.set(rawJson, 20);
  const binaryHeader = 20 + paddedJsonLength;
  view.setUint32(binaryHeader, paddedBinaryLength, true);
  view.setUint32(binaryHeader + 4, 0x004e4942, true);
  output.set(binary, binaryHeader + 8);
  return output.buffer;
}

function mutateTestGlb(buffer: ArrayBuffer, mutate: (parsed: ParsedTestGlb) => void): ArrayBuffer {
  const parsed = parseTestGlb(buffer);
  mutate(parsed);
  return encodeTestGlb(parsed.document, parsed.binary);
}

function nodeMatrix(node: TestNode): THREE.Matrix4 {
  if (node.matrix !== undefined) return new THREE.Matrix4().fromArray(node.matrix);
  const position = new THREE.Vector3().fromArray(node.translation ?? [0, 0, 0]);
  const rotation = new THREE.Quaternion().fromArray(node.rotation ?? [0, 0, 0, 1]);
  const scale = new THREE.Vector3().fromArray(node.scale ?? [1, 1, 1]);
  return new THREE.Matrix4().compose(position, rotation, scale);
}

function writeNodeTrs(node: TestNode): void {
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  nodeMatrix(node).decompose(position, rotation, scale);
  delete node.matrix;
  node.translation = position.toArray();
  node.rotation = rotation.toArray();
  node.scale = scale.toArray();
}

function partByNode(audit: ExportedGlbAudit, nodeIndex: number): ExportedGlbPartAudit {
  const part = audit.parts.find((candidate) => candidate.nodeIndex === nodeIndex);
  if (!part) throw new Error(`Fixture part node ${nodeIndex} is unavailable.`);
  return part;
}

describe('canonical exported GLB part audit', () => {
  let buffer: ArrayBuffer;
  let baseline: ExportedGlbAudit;

  beforeAll(async () => {
    const spec = createFamilySpecFromDescription('Canonical GLB part-audit fixture', 'single-bit-utility-axe');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const result = await compileBuild(spec, candidate, [spec.generation.representativeVariants[0]!], 'unity-hdrp-realtime', 'prototype-ready', new DeterministicTestEvidenceProvider());
    buffer = result.variants[0]!.lods[0]!.buffer;
    baseline = await inspectExportedGlb(buffer);
  }, 30_000);

  it('records strict deterministic part identity, transforms, bounds, materials, and geometry', async () => {
    const repeated = await inspectExportedGlb(buffer);
    expect(repeated.parts).toEqual(baseline.parts);
    expect(baseline.parts).toHaveLength(baseline.metrics.meshCount);
    expect(baseline.parts.map((part) => part.nodeName)).toEqual([...baseline.parts.map((part) => part.nodeName)].sort());
    for (const part of baseline.parts) {
      expect(part.sourceNodeTransform.matrix).toHaveLength(16);
      expect(part.sourceWorldTransform.matrix).toHaveLength(16);
      expect(part.triangleCount).toBeGreaterThan(0);
      expect(part.vertexCount).toBeGreaterThan(0);
      expect(part.geometryChecksum).toMatch(/^[a-f0-9]{64}$/);
      expect(part.transformChecksum).toMatch(/^[a-f0-9]{64}$/);
      expect(part.materialBindings.length).toBeGreaterThan(0);
      expect(part.sourceLocalBounds.minimum.x).toBeLessThanOrEqual(part.sourceLocalBounds.maximum.x);
      expect(part.expectedSourceWorldBounds.minimum.x).toBeLessThanOrEqual(part.expectedSourceWorldBounds.maximum.x);
    }
  });

  it('preserves the complete GLTF material-object inventory in index order, including duplicates', async () => {
    const changed = mutateTestGlb(buffer, ({ document }) => {
      const source = document.materials?.[0];
      if (!source || !document.materials) throw new Error('Fixture GLTF material is unavailable.');
      document.materials.push(structuredClone(source));
    });
    const changedAudit = await inspectExportedGlb(changed);
    expect(changedAudit.materials).toHaveLength(baseline.materials.length + 1);
    expect(changedAudit.materials.at(-1)).toEqual({
      ...baseline.materials[0],
      gltfMaterialIndex: baseline.materials.length
    });
    expect(changedAudit.metrics.materialCount).toBe(baseline.metrics.materialCount);
  });

  it('preserves parent-derived world transforms when a matrix node is represented as TRS', async () => {
    const sourcePart = baseline.parts.find((part) => part.parentNodeIndex !== null && part.sourceNodeTransform.form === 'matrix');
    if (!sourcePart) throw new Error('Fixture has no parented matrix part.');
    const changed = mutateTestGlb(buffer, ({ document }) => {
      const node = document.nodes?.[sourcePart.nodeIndex];
      if (!node) throw new Error('Fixture matrix node is unavailable.');
      writeNodeTrs(node);
    });
    const changedPart = partByNode(await inspectExportedGlb(changed), sourcePart.nodeIndex);
    expect(changedPart.parentNodeIndex).toBe(sourcePart.parentNodeIndex);
    expect(changedPart.sourceNodeTransform.form).toBe('trs');
    expect(changedPart.sourceNodeTransform.matrix).toEqual(sourcePart.sourceNodeTransform.matrix);
    expect(changedPart.sourceWorldTransform).toEqual(sourcePart.sourceWorldTransform);
    expect(changedPart.expectedSourceWorldBounds).toEqual(sourcePart.expectedSourceWorldBounds);
  });

  it('detects a POSITION change even when triangle and vertex counts do not change', async () => {
    const sourcePart = baseline.parts[0]!;
    const changed = mutateTestGlb(buffer, ({ document, binary }) => {
      const mesh = document.meshes?.[sourcePart.meshIndex];
      const primitive = mesh?.primitives?.[0];
      const accessor = document.accessors?.[primitive?.attributes?.POSITION ?? -1];
      const view = document.bufferViews?.[accessor?.bufferView ?? -1];
      if (!primitive || !accessor || !view || accessor.componentType !== 5126) throw new Error('Fixture POSITION accessor is unavailable.');
      const offset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
      const data = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
      data.setFloat32(offset, data.getFloat32(offset, true) + 0.125, true);
    });
    const changedPart = partByNode(await inspectExportedGlb(changed), sourcePart.nodeIndex);
    expect(changedPart.triangleCount).toBe(sourcePart.triangleCount);
    expect(changedPart.vertexCount).toBe(sourcePart.vertexCount);
    expect(changedPart.geometryChecksum).not.toBe(sourcePart.geometryChecksum);
  });

  it('separates node-transform drift from unchanged geometry', async () => {
    const sourcePart = baseline.parts[0]!;
    const changed = mutateTestGlb(buffer, ({ document }) => {
      const node = document.nodes?.[sourcePart.nodeIndex];
      if (!node) throw new Error('Fixture part node is unavailable.');
      const matrix = nodeMatrix(node);
      matrix.elements[12] += 0.25;
      node.matrix = Array.from(matrix.elements);
      delete node.translation;
      delete node.rotation;
      delete node.scale;
    });
    const changedPart = partByNode(await inspectExportedGlb(changed), sourcePart.nodeIndex);
    expect(changedPart.triangleCount).toBe(sourcePart.triangleCount);
    expect(changedPart.vertexCount).toBe(sourcePart.vertexCount);
    expect(changedPart.geometryChecksum).toBe(sourcePart.geometryChecksum);
    expect(changedPart.transformChecksum).not.toBe(sourcePart.transformChecksum);
    expect(changedPart.sourceWorldTransform).not.toEqual(sourcePart.sourceWorldTransform);
    expect(changedPart.expectedSourceWorldBounds).not.toEqual(sourcePart.expectedSourceWorldBounds);
  });
});
