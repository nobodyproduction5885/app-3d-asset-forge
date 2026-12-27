import { beforeEach, describe, expect, it } from 'vitest';
import { generateLegacyCandidates } from '../src/core/candidates';
import { compileBuild } from '../src/core/exporter';
import {
  TransactionalVisualReferenceController,
  VisualReferenceStore,
  assertEvidenceIntegrity,
  createRenderEnvironmentFingerprint,
  createVisualInputFingerprint,
  decodePngRgbaPortable,
  type EvidenceAsset,
  type EvidenceRenderRequest,
  type VisualReferenceEntry
} from '../src/core/evidence';
import { resolveLodPolicy } from '../src/core/lodPolicy';
import { resolveRenderProfile } from '../src/core/presentation';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider, fixturePng } from '../src/core/testEvidence';

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const output = new Uint8Array(12 + data.length);
  const view = new DataView(output.buffer);
  view.setUint32(0, data.length, false);
  output.set(typeBytes, 4);
  output.set(data, 8);
  const crcInput = new Uint8Array(typeBytes.length + data.length);
  crcInput.set(typeBytes);
  crcInput.set(data, typeBytes.length);
  view.setUint32(8 + data.length, crc32(crcInput), false);
  return output;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function requestFixture(): EvidenceRenderRequest {
  const spec = createFamilySpecFromDescription('Visual evidence transaction fixture', 'single-bit-utility-axe');
  const candidate = generateLegacyCandidates(spec, 1, 1)[0]!;
  return {
    spec,
    candidate,
    variantKey: spec.generation.representativeVariants[0]!,
    lodLevels: [0, 1, 2],
    lodPolicy: resolveLodPolicy('axe', 'unity-hdrp-realtime', 'prototype-ready'),
    renderProfile: resolveRenderProfile('axe')
  };
}

function referenceEntry(key: string, fill: number): VisualReferenceEntry {
  return {
    key,
    visualInputFingerprint: fill.toString(16).padStart(64, '0'),
    environmentFingerprint: (fill + 1).toString(16).padStart(64, '0'),
    signature: (fill + 2).toString(16).padStart(64, '0'),
    compactSignature: (fill + 3).toString(16).padStart(64, '0'),
    comparisonBuffer: new Uint8Array(4096).fill(fill)
  };
}

function cloneAssets(assets: EvidenceAsset[]): EvidenceAsset[] {
  return structuredClone(assets);
}

describe('strict packaged PNG decoding', () => {
  const valid = fixturePng('strict-png', 32, 24);

  it('decodes final packaged PNG bytes to the exact IHDR dimensions and RGBA8 length', async () => {
    await expect(decodePngRgbaPortable(valid)).resolves.toMatchObject({ width: 32, height: 24, pixels: { length: 32 * 24 * 4 } });
  });

  it('rejects malformed signatures, truncation, and invalid chunk CRCs', async () => {
    const malformed = Uint8Array.from(valid);
    malformed[0] = 0;
    const badCrc = Uint8Array.from(valid);
    badCrc[29] ^= 0xff;
    await expect(decodePngRgbaPortable(malformed)).rejects.toThrow(/signature/i);
    await expect(decodePngRgbaPortable(valid.slice(0, valid.length - 3))).rejects.toThrow(/truncated|boundary/i);
    await expect(decodePngRgbaPortable(badCrc)).rejects.toThrow(/CRC/i);
  });

  it('rejects missing IDAT, missing IEND, and an unrelated compressed payload under a valid header', async () => {
    const idatLength = new DataView(valid.buffer, valid.byteOffset, valid.byteLength).getUint32(33, false);
    const idatEnd = 33 + 12 + idatLength;
    const signatureAndHeader = valid.slice(0, 33);
    const end = valid.slice(idatEnd);
    const missingIdat = concat(signatureAndHeader, end);
    const missingEnd = valid.slice(0, idatEnd);
    const unrelatedPayload = concat(signatureAndHeader, pngChunk('IDAT', new Uint8Array([1, 2, 3, 4])), end);
    await expect(decodePngRgbaPortable(missingIdat)).rejects.toThrow(/IDAT is missing/i);
    await expect(decodePngRgbaPortable(missingEnd)).rejects.toThrow(/IEND is missing/i);
    await expect(decodePngRgbaPortable(unrelatedPayload)).rejects.toThrow(/decompressed|zlib/i);
  });

  it('rejects an unrelated raw RGBA buffer', async () => {
    await expect(decodePngRgbaPortable(new Uint8Array(32 * 24 * 4))).rejects.toThrow(/signature/i);
  });
});

describe('bounded transactional visual-reference store', () => {
  it('never exceeds its entry ceiling and evicts oldest entries deterministically', () => {
    const store = new VisualReferenceStore(2, 64 * 1024);
    store.commit([referenceEntry('a', 1), referenceEntry('b', 2)]);
    store.commit([referenceEntry('c', 3)]);
    expect(store.keys()).toEqual(['b', 'c']);
    expect(store.stats()).toEqual({ entryCount: 2, retainedBytes: 8192, maxEntries: 2, maxBytes: 64 * 1024 });
  });

  it('never exceeds its byte ceiling and keeps the newest complete entries', () => {
    const store = new VisualReferenceStore(10, 8192);
    store.commit([referenceEntry('a', 1), referenceEntry('b', 2), referenceEntry('c', 3)]);
    expect(store.keys()).toEqual(['b', 'c']);
    expect(store.stats().retainedBytes).toBeLessThanOrEqual(store.stats().maxBytes);
  });

  it('stages atomically, rolls back without mutation, and commits only a complete transaction', () => {
    const controller = new TransactionalVisualReferenceController(new VisualReferenceStore(10, 64 * 1024));
    controller.begin();
    controller.stage([referenceEntry('a', 1)]);
    expect(controller.stats().entryCount).toBe(0);
    controller.rollback();
    expect(controller.stats().entryCount).toBe(0);
    controller.begin();
    controller.stage([referenceEntry('a', 1), referenceEntry('b', 2)]);
    controller.commit();
    expect(controller.stats()).toMatchObject({ entryCount: 2, retainedBytes: 8192 });
  });

  it('clear and dispose release every retained comparison buffer', () => {
    const store = new VisualReferenceStore();
    store.commit([referenceEntry('a', 1), referenceEntry('b', 2)]);
    store.clear();
    expect(store.stats()).toMatchObject({ entryCount: 0, retainedBytes: 0 });
    store.commit([referenceEntry('c', 3)]);
    store.dispose();
    expect(store.stats()).toMatchObject({ entryCount: 0, retainedBytes: 0 });
  });
});

describe('visual fingerprints, comparisons, and build transactions', () => {
  let request: EvidenceRenderRequest;

  beforeEach(() => {
    request = requestFixture();
  });

  it('uses the matching first-build reference for an unchanged same-environment rebuild', async () => {
    const provider = new DeterministicTestEvidenceProvider();
    const first = await provider.render(request);
    const second = await provider.render(request);
    expect(first.assets).toHaveLength(14);
    expect(second.assets.every((asset) => asset.manifest.comparisonStatus === 'compared')).toBe(true);
    for (const [index, current] of second.assets.entries()) {
      const reference = first.assets[index]!;
      expect(current.manifest.comparison).toMatchObject({
        currentVisualInputFingerprint: reference.manifest.currentVisualEvidence.visualInputFingerprint.value,
        referenceVisualInputFingerprint: reference.manifest.currentVisualEvidence.visualInputFingerprint.value,
        referenceSignature: reference.manifest.currentVisualEvidence.signature.value,
        normalizedDifference: 0,
        result: 'identical'
      });
    }
  });

  it('changes the visual-input fingerprint for candidate parameters, target, quality, or resolved LOD policy', async () => {
    const baseline = await createVisualInputFingerprint(request);
    const changedParameters = structuredClone(request);
    changedParameters.candidate.parameters.length += 0.125;
    const changedTarget = structuredClone(request);
    changedTarget.lodPolicy = resolveLodPolicy('axe', 'web-realtime', 'prototype-ready');
    const changedQuality = structuredClone(request);
    changedQuality.lodPolicy = resolveLodPolicy('axe', 'unity-hdrp-realtime', 'draft');
    const changedPolicy = structuredClone(request);
    changedPolicy.lodPolicy.levels[1]!.maximumTriangleRatio += 0.001;
    for (const changed of [changedParameters, changedTarget, changedQuality, changedPolicy]) {
      await expect(createVisualInputFingerprint(changed)).resolves.not.toEqual(baseline);
    }
  });

  it('scopes references to the exact renderer, GPU, runtime, and profile environment', async () => {
    const provider = new DeterministicTestEvidenceProvider();
    const evidence = await provider.render(request);
    const first = await createRenderEnvironmentFingerprint(evidence.environment);
    for (const [field, value] of [
      ['renderer', 'foreign-renderer'],
      ['gpuVendor', 'foreign-vendor'],
      ['gpuRenderer', 'foreign-gpu'],
      ['runtime', 'foreign-runtime'],
      ['webglVersion', 'foreign-webgl']
    ] as const) {
      const environment = { ...evidence.environment, [field]: value };
      await expect(createRenderEnvironmentFingerprint(environment), field).resolves.not.toEqual(first);
    }
  });

  it('commits all 42 references only after a complete successful three-variant build', async () => {
    const provider = new DeterministicTestEvidenceProvider();
    const result = await compileBuild(
      request.spec,
      request.candidate,
      request.spec.generation.representativeVariants.slice(0, 3),
      'unity-hdrp-realtime',
      'prototype-ready',
      provider
    );
    expect(result.variants.flatMap((variant) => variant.evidence)).toHaveLength(42);
    expect(provider.referenceStoreStats()).toEqual({ entryCount: 42, retainedBytes: 42 * 4096, maxEntries: 256, maxBytes: 1024 * 1024 });
  });

  it('does not commit partial references after injected failure or cancellation', async () => {
    const failed = new DeterministicTestEvidenceProvider();
    failed.failAfterForTesting(3);
    await expect(compileBuild(request.spec, request.candidate, [request.variantKey], 'unity-hdrp-realtime', 'prototype-ready', failed)).rejects.toThrow(/Injected test evidence failure/i);
    expect(failed.referenceStoreStats()).toMatchObject({ entryCount: 0, retainedBytes: 0 });

    const cancelled = new DeterministicTestEvidenceProvider();
    const controller = new AbortController();
    controller.abort();
    await expect(compileBuild(request.spec, request.candidate, [request.variantKey], 'unity-hdrp-realtime', 'prototype-ready', cancelled, undefined, controller.signal)).rejects.toThrow(/cancel/i);
    expect(cancelled.referenceStoreStats()).toMatchObject({ entryCount: 0, retainedBytes: 0 });
  });

  it('blocks same-input same-environment divergence and preserves the committed reference set', async () => {
    const provider = new DeterministicTestEvidenceProvider();
    await compileBuild(request.spec, request.candidate, [request.variantKey], 'unity-hdrp-realtime', 'prototype-ready', provider);
    const before = provider.referenceStoreStats();
    provider.setOutputSaltForTesting('deliberate-divergence');
    await expect(compileBuild(request.spec, request.candidate, [request.variantKey], 'unity-hdrp-realtime', 'prototype-ready', provider)).rejects.toThrow(/above tolerance/i);
    expect(provider.referenceStoreStats()).toEqual(before);
  });

  it('does not compare a changed candidate under the same candidate ID to stale evidence', async () => {
    const provider = new DeterministicTestEvidenceProvider();
    const first = await provider.render(request);
    request.candidate.parameters.length += 0.125;
    const second = await provider.render(request);
    expect(second.assets.every((asset) => asset.manifest.comparisonStatus === 'uncompared-reference')).toBe(true);
    expect(second.assets[0]!.manifest.currentVisualEvidence.visualInputFingerprint).not.toEqual(first.assets[0]!.manifest.currentVisualEvidence.visualInputFingerprint);
  });

  it.each([
    ['comparison without reference', (assets: EvidenceAsset[]) => { assets[0]!.manifest.comparisonStatus = 'compared'; delete assets[0]!.manifest.comparison; }],
    ['wrong reference fingerprint', (assets: EvidenceAsset[]) => { assets[0]!.manifest.comparison!.referenceVisualInputFingerprint = '0'.repeat(64); }],
    ['wrong reference signature', (assets: EvidenceAsset[]) => { assets[0]!.manifest.comparison!.referenceSignature = '0'.repeat(64); }],
    ['profile tolerance', (assets: EvidenceAsset[]) => { assets[0]!.manifest.perceptualTolerance += 0.001; }],
    ['signature tolerance', (assets: EvidenceAsset[]) => { assets[0]!.manifest.currentVisualEvidence.signature.tolerance += 0.001; }],
    ['decoded dimensions', (assets: EvidenceAsset[]) => { assets[0]!.manifest.width += 1; }],
    ['MIME profile', (assets: EvidenceAsset[]) => { assets[0]!.manifest.mediaType = 'image/jpeg' as 'image/png'; }]
  ] as const)('rejects %s mismatch', async (_label, mutate) => {
    const provider = new DeterministicTestEvidenceProvider();
    await provider.render(request);
    const evidence = await provider.render(request);
    const assets = cloneAssets(evidence.assets);
    mutate(assets);
    const fingerprint = await createVisualInputFingerprint(request);
    await expect(assertEvidenceIntegrity(assets, { variantKey: request.variantKey, renderProfile: request.renderProfile, environment: evidence.environment, visualInputFingerprint: fingerprint })).rejects.toThrow();
  });

  it.each([
    ['width', 1],
    ['height', 1],
    ['pixelRatio', 0.5],
    ['perceptualTolerance', 0.001],
    ['colorSpace', 'display-p3']
  ] as const)('rejects render-environment %s mismatch against the resolved profile', async (field, delta) => {
    const provider = new DeterministicTestEvidenceProvider();
    const evidence = await provider.render(request);
    const environment = structuredClone(evidence.environment);
    if (field === 'colorSpace') environment.colorSpace = delta as 'srgb';
    else environment[field] += delta as number;
    const fingerprint = await createVisualInputFingerprint(request);
    await expect(assertEvidenceIntegrity(evidence.assets, { variantKey: request.variantKey, renderProfile: request.renderProfile, environment, visualInputFingerprint: fingerprint })).rejects.toThrow(/environment/i);
  });

  it('dispose removes every successfully retained reference', async () => {
    const provider = new DeterministicTestEvidenceProvider();
    await provider.render(request);
    expect(provider.referenceStoreStats().entryCount).toBe(14);
    provider.dispose();
    expect(provider.referenceStoreStats()).toMatchObject({ entryCount: 0, retainedBytes: 0 });
  });
});
