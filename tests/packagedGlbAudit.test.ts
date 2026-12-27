import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import type { CompiledVariant } from '../src/core/exporter';
import { assertPackageIdentity, compileBuild, createForgePackage } from '../src/core/exporter';
import { createPerceptualSignature, decodePngRgbaPortable } from '../src/core/evidence';
import { inspectExportedGlb } from '../src/core/glbAudit';
import { sha256Hex } from '../src/core/hash';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import type { AssetBuildRecord, AssetCandidate, AssetFamilySpec, BuildLodManifest, BuildLodManifestV2 } from '../src/types';

interface TestAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType?: number;
  count?: number;
  type?: string;
}

type MutableLodManifest = BuildLodManifest | BuildLodManifestV2;

interface TestBufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength?: number;
  byteStride?: number;
}

interface TestPrimitive {
  attributes?: Record<string, number>;
  indices?: number;
}

interface TestDocument {
  accessors?: TestAccessor[];
  bufferViews?: TestBufferView[];
  meshes?: Array<{ primitives?: TestPrimitive[] }>;
  nodes?: Array<{ children?: number[]; extras?: Record<string, unknown> }>;
  scenes?: Array<{ nodes?: number[] }>;
  scene?: number;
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

function assetForgeRoot(document: TestDocument) {
  const entry = document.nodes?.find((node) => node.extras?.assetForge === true);
  if (!entry?.extras) throw new Error('Fixture Asset Forge root is unavailable.');
  return entry;
}

function firstPrimitive(document: TestDocument): TestPrimitive {
  const primitive = document.meshes?.flatMap((mesh) => mesh.primitives ?? [])[0];
  if (!primitive) throw new Error('Fixture primitive is unavailable.');
  return primitive;
}

function writeComponent(binary: Uint8Array, offset: number, componentType: number, value: number): void {
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  if (componentType === 5121) view.setUint8(offset, value);
  else if (componentType === 5123) view.setUint16(offset, value, true);
  else if (componentType === 5125) view.setUint32(offset, value, true);
  else throw new Error(`Unexpected index component type ${componentType}.`);
}

function mutateFirstIndexOutOfRange(parsed: ParsedTestGlb): void {
  const primitive = firstPrimitive(parsed.document);
  const indexAccessor = parsed.document.accessors?.[primitive.indices ?? -1];
  const positionAccessor = parsed.document.accessors?.[primitive.attributes?.POSITION ?? -1];
  const view = parsed.document.bufferViews?.[indexAccessor?.bufferView ?? -1];
  if (!indexAccessor || !positionAccessor || !view || indexAccessor.componentType === undefined || positionAccessor.count === undefined) throw new Error('Fixture index accessor is unavailable.');
  writeComponent(parsed.binary, (view.byteOffset ?? 0) + (indexAccessor.byteOffset ?? 0), indexAccessor.componentType, positionAccessor.count);
}

function setLodManifest(
  record: AssetBuildRecord,
  variants: CompiledVariant[],
  variantIndex: number,
  lodIndex: number,
  mutate: (manifest: BuildLodManifest | BuildLodManifestV2) => void
): void {
  if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 fixture.');
  const manifests = new Set<BuildLodManifest | BuildLodManifestV2>([
    record.manifest.variants[variantIndex]!.lods[lodIndex]!,
    variants[variantIndex]!.manifest.lods[lodIndex]!,
    variants[variantIndex]!.lods[lodIndex]!.manifest
  ]);
  for (const manifest of manifests) mutate(manifest);
}

describe('packaged-byte GLB audit and identity convergence', () => {
  let spec: AssetFamilySpec;
  let candidate: AssetCandidate;
  let record: AssetBuildRecord;
  let variants: CompiledVariant[];

  beforeAll(async () => {
    spec = createFamilySpecFromDescription('Packaged GLB audit fixture', 'single-bit-utility-axe');
    candidate = generateCandidates(spec, 1, 1)[0]!;
    const result = await compileBuild(
      spec,
      candidate,
      spec.generation.representativeVariants.slice(0, 2),
      'unity-hdrp-realtime',
      'prototype-ready',
      new DeterministicTestEvidenceProvider()
    );
    record = result.record;
    variants = result.variants;
  });

  it('derives every stored metric and complete root identity from final GLB bytes', async () => {
    if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 fixture.');
    for (const [variantIndex, variant] of variants.entries()) {
      for (const [lodIndex, lod] of variant.lods.entries()) {
        const audit = await inspectExportedGlb(lod.buffer);
        const stored = record.manifest.variants[variantIndex]!.lods[lodIndex]!;
        expect(audit.metrics).toMatchObject(stored.metrics);
        expect(audit.identity).toMatchObject(stored.identity);
        expect(audit.identity.rootMetadata).toMatchObject({
          familyId: spec.family.familyId,
          familySlug: spec.family.familySlug,
          candidateId: candidate.id,
          variantKey: variant.manifest.variantKey,
          lodLevel: lodIndex,
          units: 'meters',
          metersPerUnit: 1,
          upAxis: '+Y',
          forwardAxis: '+Z'
        });
      }
    }
  });

  it('re-audits every GLB metric and PNG signature from the final forgepack entries', async () => {
    if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 fixture.');
    const archive = await JSZip.loadAsync(await (await createForgePackage(spec, candidate, record, variants)).arrayBuffer());
    for (const [variantIndex, variant] of record.manifest.variants.entries()) {
      for (const [lodIndex, lod] of variant.lods.entries()) {
        const bytes = await archive.file(lod.path)?.async('uint8array');
        if (!bytes) throw new Error(`Missing packaged ${lod.path}.`);
        expect(await sha256Hex(bytes)).toBe(lod.checksum);
        const audit = await inspectExportedGlb(bytes.slice().buffer);
        expect(audit.metrics).toMatchObject(lod.metrics);
        expect(audit.identity).toMatchObject(lod.identity);
        expect(audit.identity.rootMetadata.variantKey).toBe(record.manifest.variants[variantIndex]!.variantKey);
        expect(audit.identity.rootMetadata.lodLevel).toBe(lodIndex);
      }
      for (const evidence of variant.evidence) {
        const bytes = await archive.file(evidence.path)?.async('uint8array');
        if (!bytes) throw new Error(`Missing packaged ${evidence.path}.`);
        expect(await sha256Hex(bytes)).toBe(evidence.checksum);
        const decoded = await decodePngRgbaPortable(bytes);
        expect(decoded).toMatchObject({ width: evidence.width, height: evidence.height });
        await expect(createPerceptualSignature(decoded.pixels, decoded.width, decoded.height, evidence.perceptualTolerance)).resolves.toEqual(evidence.currentVisualEvidence.signature);
      }
    }
  });

  it.each(['familyId', 'candidateId', 'variantKey', 'lodLevel'] as const)('rejects changed %s root metadata', async (field) => {
    const changed = mutateTestGlb(variants[0]!.lods[0]!.buffer, ({ document }) => {
      const root = assetForgeRoot(document);
      root.extras![field] = field === 'lodLevel' ? 2 : `foreign-${field}`;
    });
    await expect(inspectExportedGlb(changed)).resolves.toBeDefined();
    const clonedRecord = structuredClone(record);
    const clonedVariants = structuredClone(variants);
    clonedVariants[0]!.lods[0]!.buffer = changed;
    const checksum = await sha256Hex(new Uint8Array(changed));
    setLodManifest(clonedRecord, clonedVariants, 0, 0, (manifest) => { manifest.checksum = checksum; });
    await expect(assertPackageIdentity(spec, candidate, clonedRecord, clonedVariants)).rejects.toThrow(/identity|root metadata/i);
  });

  it('rejects missing, duplicate, and unreachable Asset Forge roots', async () => {
    const source = variants[0]!.lods[0]!.buffer;
    const missing = mutateTestGlb(source, ({ document }) => { delete assetForgeRoot(document).extras!.assetForge; });
    const duplicate = mutateTestGlb(source, ({ document }) => {
      const second = document.nodes?.find((node) => node.extras?.assetForge !== true && node.extras);
      if (!second) throw new Error('Fixture second node is unavailable.');
      second.extras = { ...second.extras, assetForge: true };
    });
    const unreachable = mutateTestGlb(source, ({ document }) => {
      const original = assetForgeRoot(document);
      const extras = structuredClone(original.extras!);
      delete original.extras!.assetForge;
      document.nodes!.push({ extras });
    });
    await expect(inspectExportedGlb(missing)).rejects.toThrow(/exactly one Asset Forge root/i);
    await expect(inspectExportedGlb(duplicate)).rejects.toThrow(/exactly one Asset Forge root/i);
    await expect(inspectExportedGlb(unreachable)).rejects.toThrow(/not reachable/i);
  });

  it.each([
    ['accessor range', (parsed: ParsedTestGlb) => { parsed.document.accessors![0]!.count = 0x7fffffff; }],
    ['buffer view range', (parsed: ParsedTestGlb) => { parsed.document.bufferViews![0]!.byteLength = 0x7fffffff; }],
    ['stride', (parsed: ParsedTestGlb) => { parsed.document.bufferViews![0]!.byteStride = 3; }],
    ['component type', (parsed: ParsedTestGlb) => { parsed.document.accessors![0]!.componentType = 5124; }],
    ['binary range', (parsed: ParsedTestGlb) => { parsed.document.bufferViews![0]!.byteOffset = parsed.binary.length + 4; }]
  ] as const)('rejects malformed %s declarations', async (_label, mutate) => {
    await expect(inspectExportedGlb(mutateTestGlb(variants[0]!.lods[0]!.buffer, mutate))).rejects.toThrow(/Malformed GLB/i);
  });

  it('counts invalid exported indices and rejects them during package identity validation', async () => {
    const changed = mutateTestGlb(variants[0]!.lods[0]!.buffer, mutateFirstIndexOutOfRange);
    await expect(inspectExportedGlb(changed)).resolves.toMatchObject({ metrics: { invalidIndexCount: 1 } });
    const clonedRecord = structuredClone(record);
    const clonedVariants = structuredClone(variants);
    clonedVariants[0]!.lods[0]!.buffer = changed;
    const checksum = await sha256Hex(new Uint8Array(changed));
    setLodManifest(clonedRecord, clonedVariants, 0, 0, (manifest) => { manifest.checksum = checksum; });
    await expect(assertPackageIdentity(spec, candidate, clonedRecord, clonedVariants)).rejects.toThrow(/metrics|invalid|identity/i);
  });

  it.each([
    ['vertex count', (manifest: MutableLodManifest) => { manifest.metrics.vertexCount += 1; }],
    ['triangle count', (manifest: MutableLodManifest) => { manifest.metrics.triangleCount += 1; }],
    ['reduction ratio', (manifest: MutableLodManifest) => { manifest.reductionRatio = 0.123456; }],
    ['bounds', (manifest: MutableLodManifest) => { manifest.metrics.bounds.width += 1; }]
  ] as const)('rejects a claimed %s change without matching GLB bytes', async (_label, mutate) => {
    const clonedRecord = structuredClone(record);
    const clonedVariants = structuredClone(variants);
    setLodManifest(clonedRecord, clonedVariants, 0, 1, mutate);
    await expect(assertPackageIdentity(spec, candidate, clonedRecord, clonedVariants)).rejects.toThrow(/manifest|metrics|reduction ratio|geometry/i);
  });

  it('rejects a GLB swapped between variants even when its checksum is updated', async () => {
    const clonedRecord = structuredClone(record);
    const clonedVariants = structuredClone(variants);
    const foreign = clonedVariants[1]!.lods[0]!.buffer.slice(0);
    clonedVariants[0]!.lods[0]!.buffer = foreign;
    const checksum = await sha256Hex(new Uint8Array(foreign));
    setLodManifest(clonedRecord, clonedVariants, 0, 0, (manifest) => { manifest.checksum = checksum; });
    await expect(assertPackageIdentity(spec, candidate, clonedRecord, clonedVariants)).rejects.toThrow(/identity|variant/i);
  });

  it('rejects a GLB swapped between LOD levels even when its checksum is updated', async () => {
    const clonedRecord = structuredClone(record);
    const clonedVariants = structuredClone(variants);
    const foreign = clonedVariants[0]!.lods[2]!.buffer.slice(0);
    clonedVariants[0]!.lods[0]!.buffer = foreign;
    const checksum = await sha256Hex(new Uint8Array(foreign));
    setLodManifest(clonedRecord, clonedVariants, 0, 0, (manifest) => { manifest.checksum = checksum; });
    await expect(assertPackageIdentity(spec, candidate, clonedRecord, clonedVariants)).rejects.toThrow(/identity|LOD/i);
  });
});
