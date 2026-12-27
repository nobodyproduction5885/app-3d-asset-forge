import { deflateSync } from 'node:zlib';
import type { BuildEvidenceManifest, EvidenceKind, LodLevel, RenderEnvironment } from '../types';
import { sha256Hex, stableStringify } from './hash';
import type { EvidenceAsset, EvidenceRenderRequest, EvidenceRenderResult, VisualEvidenceProvider, VisualReferenceEntry } from './evidence';
import {
  TransactionalVisualReferenceController,
  VisualEvidenceError,
  VisualReferenceStore,
  assertEvidenceIntegrity,
  createEvidenceContract,
  createRenderEnvironmentFingerprint,
  createVisualInputFingerprint,
  decodePngRgbaPortable
} from './evidence';

export const TEST_EVIDENCE_PROVIDER_VERSION = '2.0.0';
const kinds: EvidenceKind[] = ['thumbnail', 'front', 'side', 'perspective', 'wireframe', 'lod-comparison'];

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const payload = Buffer.from(data);
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length, 0);
  typeBytes.copy(chunk, 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBytes, payload])), 8 + payload.length);
  return chunk;
}

export function fixturePng(key: string, width: number, height: number): Uint8Array {
  let color = 2166136261;
  for (const character of key) color = Math.imul(color ^ character.charCodeAt(0), 16777619) >>> 0;
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    for (let x = 0; x < width; x += 1) {
      const pixel = row + 1 + x * 4;
      scanlines[pixel] = color & 0xff;
      scanlines[pixel + 1] = color >>> 8 & 0xff;
      scanlines[pixel + 2] = color >>> 16 & 0xff;
      scanlines[pixel + 3] = 0xff;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND', new Uint8Array())
  ]);
}

export class DeterministicTestEvidenceProvider implements VisualEvidenceProvider {
  private readonly references: TransactionalVisualReferenceController;
  private outputSalt = '';
  private failAfterAssetCount: number | undefined;

  constructor(store = new VisualReferenceStore()) {
    this.references = new TransactionalVisualReferenceController(store);
  }

  beginReferenceTransaction(): void { this.references.begin(); }
  commitReferenceTransaction(): void { this.references.commit(); }
  rollbackReferenceTransaction(): void { this.references.rollback(); }
  referenceStoreStats() { return this.references.stats(); }
  referenceKeys() { return this.references.store.keys(); }
  clear(): void { this.references.clear(); }
  dispose(): void { this.references.dispose(); }
  setOutputSaltForTesting(value: string): void { this.outputSalt = value; }
  failAfterForTesting(assetCount?: number): void { this.failAfterAssetCount = assetCount; }

  async render(request: EvidenceRenderRequest): Promise<EvidenceRenderResult> {
    const implicitTransaction = !this.references.active;
    if (implicitTransaction) this.references.begin();
    const profile = request.renderProfile;
    const environment: RenderEnvironment = {
      provider: 'deterministic-test-evidence',
      providerVersion: TEST_EVIDENCE_PROVIDER_VERSION,
      renderer: 'fixture',
      rendererVersion: '2.0.0',
      runtime: 'node-vitest-fixture',
      platform: process.platform,
      gpuVendor: 'fixture',
      gpuRenderer: 'fixture',
      webglVersion: 'fixture',
      colorSpace: profile.outputColorSpace,
      pixelRatio: profile.pixelRatio,
      width: profile.dimensions.standard.width,
      height: profile.dimensions.standard.height,
      renderProfileId: profile.profileId,
      renderProfileVersion: profile.profileVersion,
      presentationVersion: profile.presentationVersion,
      deterministicClass: 'tolerance-deterministic',
      perceptualTolerance: profile.perceptualTolerance
    };
    const definitions: Array<{ kind: EvidenceKind; frame?: number }> = [
      ...kinds.map((kind) => ({ kind })),
      ...Array.from({ length: profile.turntable.frameCount }, (_, frame) => ({ kind: 'turntable' as const, frame }))
    ];
    const assets: EvidenceAsset[] = [];
    const stagedReferences: VisualReferenceEntry[] = [];
    try {
      const visualInputFingerprint = await createVisualInputFingerprint(request);
      const environmentFingerprint = await createRenderEnvironmentFingerprint(environment);
      for (const definition of definitions) {
        if (request.signal?.aborted) throw new VisualEvidenceError('RENDER_CANCELLED', 'Test evidence rendering was cancelled.');
        if (this.failAfterAssetCount !== undefined && assets.length >= this.failAfterAssetCount) throw new VisualEvidenceError('RENDER_FAILED', 'Injected test evidence failure.');
        const dimensions = definition.kind === 'thumbnail' ? profile.dimensions.thumbnail : definition.kind === 'lod-comparison' ? profile.dimensions.lodComparison : profile.dimensions.standard;
        const bytes = fixturePng(stableStringify({
          familyId: request.spec.family.familyId,
          candidateId: request.candidate.id,
          candidateFamilyId: request.candidate.familyId,
          candidateSeed: request.candidate.seed,
          candidateParameters: request.candidate.parameters,
          variantKey: request.variantKey,
          assetState: request.assetState ?? 'complete',
          productionSelection: request.productionSelection,
          target: request.lodPolicy.targetProfile,
          quality: request.lodPolicy.quality,
          kind: definition.kind,
          frame: definition.frame,
          outputSalt: this.outputSalt
        }), dimensions.width, dimensions.height);
        const decoded = await decodePngRgbaPortable(bytes);
        const evidenceRoot = `evidence/${request.variantKey}/${request.assetState ? `${request.assetState}/` : ''}`;
        const path = definition.kind === 'turntable'
          ? `${evidenceRoot}turntable/frame-${String(definition.frame).padStart(2, '0')}.png`
          : `${evidenceRoot}${definition.kind}.png`;
        const referenceKey = `${visualInputFingerprint.value}:${environmentFingerprint.value}:${path}`;
        const contract = await createEvidenceContract(decoded.pixels, decoded.width, decoded.height, profile.perceptualTolerance, visualInputFingerprint, environmentFingerprint, this.references.peek(referenceKey));
        stagedReferences.push({ key: referenceKey, ...contract.referenceEntry });
        const manifest: BuildEvidenceManifest = {
          kind: definition.kind,
          path,
          checksum: await sha256Hex(bytes),
          mediaType: 'image/png',
          width: dimensions.width,
          height: dimensions.height,
          ...(definition.kind === 'lod-comparison' ? { lodLevels: [0, 1, 2] as LodLevel[] } : { lodLevel: 0 as LodLevel }),
          ...(definition.frame === undefined ? {} : { frame: definition.frame }),
          deterministicClass: 'tolerance-deterministic',
          perceptualTolerance: profile.perceptualTolerance,
          currentVisualEvidence: contract.current,
          comparisonStatus: contract.comparisonStatus,
          ...(contract.comparison ? { comparison: contract.comparison } : {}),
          ...(request.productionSelection ? { productionSelection: structuredClone(request.productionSelection) } : {})
        };
        assets.push({ manifest, bytes });
      }
      if (implicitTransaction) await assertEvidenceIntegrity(assets, { variantKey: request.variantKey, assetState: request.assetState, renderProfile: profile, environment, visualInputFingerprint, decoder: { decode: decodePngRgbaPortable } });
      this.references.stage(stagedReferences);
      if (implicitTransaction) this.references.commit();
      return { assets, environment };
    } catch (error) {
      this.references.rollback();
      throw error;
    }
  }
}
