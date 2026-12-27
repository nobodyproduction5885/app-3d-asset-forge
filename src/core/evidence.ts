import type {
  AssetCandidate,
  AssetFamilySpec,
  BuildEvidenceManifest,
  CurrentVisualEvidence,
  LodLevel,
  LodPolicySnapshot,
  RenderEnvironment,
  RenderEnvironmentFingerprint,
  ProductionAssetState,
  ResolvedRenderProfile,
  VisualEvidenceComparison,
  VisualInputFingerprint,
  VisualPixelSignature
} from '../types';
import { sha256Hex, stableStringify } from './hash';
import {
  EVIDENCE_SIGNATURE_ALGORITHM,
  EVIDENCE_SIGNATURE_VERSION,
  PRESENTATION_VERSION,
  resolveRenderProfile
} from './presentation';

export const VISUAL_INPUT_FINGERPRINT_VERSION = '1.0.0' as const;
export const RENDER_ENVIRONMENT_FINGERPRINT_VERSION = '1.0.0' as const;
export const VISUAL_COMPARISON_ALGORITHM = 'normalized-rgba-l1-grid32' as const;
export const VISUAL_COMPARISON_VERSION = '1.0.0' as const;
export const DEFAULT_REFERENCE_STORE_MAX_ENTRIES = 256;
export const DEFAULT_REFERENCE_STORE_MAX_BYTES = 1024 * 1024;
const COMPARISON_GRID_SIZE = 32;

export interface EvidenceAsset {
  manifest: BuildEvidenceManifest;
  bytes: Uint8Array;
}

export interface EvidenceRenderRequest {
  spec: AssetFamilySpec;
  candidate: AssetCandidate;
  variantKey: string;
  assetState?: ProductionAssetState;
  productionSelection?: import('../types').ProductionSelection;
  lodLevels: readonly LodLevel[];
  lodPolicy: LodPolicySnapshot;
  renderProfile: ResolvedRenderProfile;
  signal?: AbortSignal;
}

export interface EvidenceRenderResult {
  assets: EvidenceAsset[];
  environment: RenderEnvironment;
}

export interface ReferenceStoreStats {
  entryCount: number;
  retainedBytes: number;
  maxEntries: number;
  maxBytes: number;
}

export interface VisualEvidenceProvider {
  render(request: EvidenceRenderRequest): Promise<EvidenceRenderResult>;
  beginReferenceTransaction?(): void;
  commitReferenceTransaction?(): void;
  rollbackReferenceTransaction?(): void;
  referenceStoreStats?(): ReferenceStoreStats;
  clear?(): void;
  dispose?(): void;
}

export class VisualEvidenceError extends Error {
  readonly code: 'WEBGL_UNAVAILABLE' | 'EVIDENCE_INCOMPLETE' | 'EVIDENCE_INVALID' | 'RENDER_FAILED' | 'RENDER_CANCELLED' | 'DETERMINISTIC_DIVERGENCE';

  constructor(code: VisualEvidenceError['code'], message: string) {
    super(message);
    this.name = 'VisualEvidenceError';
    this.code = code;
  }
}

export interface DecodedPng {
  width: number;
  height: number;
  pixels: Uint8Array;
}

export interface PngDecoder {
  decode(bytes: Uint8Array): Promise<DecodedPng>;
}

interface ParsedPng {
  width: number;
  height: number;
  colorType: number;
  bytesPerPixel: number;
  compressed: Uint8Array;
}

export interface VisualReferenceEntry {
  key: string;
  visualInputFingerprint: string;
  environmentFingerprint: string;
  signature: string;
  compactSignature: string;
  comparisonBuffer: Uint8Array;
}

function pngInvalid(message: string): never {
  throw new VisualEvidenceError('EVIDENCE_INVALID', `Invalid PNG: ${message}`);
}

function crc32Parts(typeBytes: Uint8Array, data: Uint8Array): number {
  let value = 0xffffffff;
  for (const bytes of [typeBytes, data]) {
    for (const byte of bytes) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}

function parsePng(bytes: Uint8Array): ParsedPng {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 || !signature.every((value, index) => bytes[index] === value)) pngInvalid('signature is malformed.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bytesPerPixel = 0;
  let sawHeader = false;
  let sawEnd = false;
  const idatParts: Uint8Array[] = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) pngInvalid('chunk header is truncated.');
    const length = view.getUint32(offset, false);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcOffset = dataEnd;
    const next = crcOffset + 4;
    if (dataEnd < dataStart || next > bytes.length) pngInvalid('chunk boundary exceeds the file.');
    const typeBytes = bytes.subarray(typeStart, typeStart + 4);
    const type = new TextDecoder('ascii').decode(typeBytes);
    const data = bytes.subarray(dataStart, dataEnd);
    if (view.getUint32(crcOffset, false) !== crc32Parts(typeBytes, data)) pngInvalid(`${type} chunk CRC is invalid.`);
    if (!sawHeader && type !== 'IHDR') pngInvalid('IHDR must be the first chunk.');
    if (type === 'IHDR') {
      if (sawHeader || length !== 13) pngInvalid('IHDR is missing, duplicated, or malformed.');
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      const bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9]!;
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) pngInvalid('dimensions are outside the supported profile range.');
      if (bitDepth !== 8) pngInvalid('only 8-bit channels are supported.');
      bytesPerPixel = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
      if (bytesPerPixel === 0) pngInvalid(`color type ${colorType} is unsupported.`);
      if (bytes[dataStart + 10] !== 0 || bytes[dataStart + 11] !== 0 || bytes[dataStart + 12] !== 0) pngInvalid('compression, filter, or interlace method is unsupported.');
      sawHeader = true;
    } else if (type === 'IDAT') {
      if (!sawHeader || sawEnd) pngInvalid('IDAT appears outside the image data sequence.');
      idatParts.push(data.slice());
    } else if (type === 'IEND') {
      if (!sawHeader || sawEnd || length !== 0) pngInvalid('IEND is missing, duplicated, or malformed.');
      sawEnd = true;
      if (next !== bytes.length) pngInvalid('trailing bytes follow IEND.');
    }
    offset = next;
  }
  if (!sawHeader) pngInvalid('IHDR is missing.');
  if (idatParts.length === 0) pngInvalid('IDAT is missing.');
  if (!sawEnd) pngInvalid('IEND is missing.');
  const compressedLength = idatParts.reduce((total, part) => total + part.length, 0);
  const compressed = new Uint8Array(compressedLength);
  let cursor = 0;
  for (const part of idatParts) {
    compressed.set(part, cursor);
    cursor += part.length;
  }
  return { width, height, colorType, bytesPerPixel, compressed };
}

function paethPredictor(left: number, above: number, upperLeft: number): number {
  const prediction = left + above - upperLeft;
  const leftDistance = Math.abs(prediction - left);
  const aboveDistance = Math.abs(prediction - above);
  const upperLeftDistance = Math.abs(prediction - upperLeft);
  return leftDistance <= aboveDistance && leftDistance <= upperLeftDistance ? left : aboveDistance <= upperLeftDistance ? above : upperLeft;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  try {
    if (typeof process !== 'undefined' && process.versions?.node) {
      const moduleName = 'node:zlib';
      const nodeZlib = await import(/* @vite-ignore */ moduleName) as { inflateSync(input: Uint8Array): Uint8Array };
      return Uint8Array.from(nodeZlib.inflateSync(bytes));
    }
    const stream = new Blob([Uint8Array.from(bytes).buffer]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return pngInvalid('IDAT zlib payload cannot be decompressed.');
  }
}

export async function decodePngRgbaPortable(bytes: Uint8Array): Promise<DecodedPng> {
  const parsed = parsePng(bytes);
  const inflated = await inflate(parsed.compressed);
  const rowBytes = parsed.width * parsed.bytesPerPixel;
  const expectedLength = (rowBytes + 1) * parsed.height;
  if (inflated.length !== expectedLength) pngInvalid('decoded scanline length does not match IHDR dimensions.');
  const unfiltered = new Uint8Array(rowBytes * parsed.height);
  for (let row = 0; row < parsed.height; row += 1) {
    const sourceOffset = row * (rowBytes + 1);
    const filter = inflated[sourceOffset]!;
    if (filter > 4) pngInvalid(`scanline ${row} uses invalid filter ${filter}.`);
    const targetOffset = row * rowBytes;
    if (filter === 0) {
      unfiltered.set(inflated.subarray(sourceOffset + 1, sourceOffset + 1 + rowBytes), targetOffset);
      continue;
    }
    for (let column = 0; column < rowBytes; column += 1) {
      const raw = inflated[sourceOffset + 1 + column]!;
      const left = column >= parsed.bytesPerPixel ? unfiltered[targetOffset + column - parsed.bytesPerPixel]! : 0;
      const above = row > 0 ? unfiltered[targetOffset - rowBytes + column]! : 0;
      const upperLeft = row > 0 && column >= parsed.bytesPerPixel ? unfiltered[targetOffset - rowBytes + column - parsed.bytesPerPixel]! : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? Math.floor((left + above) / 2) : paethPredictor(left, above, upperLeft);
      unfiltered[targetOffset + column] = (raw + predictor) & 0xff;
    }
  }
  if (parsed.colorType === 6) return { width: parsed.width, height: parsed.height, pixels: unfiltered };
  const pixels = new Uint8Array(parsed.width * parsed.height * 4);
  for (let pixel = 0; pixel < parsed.width * parsed.height; pixel += 1) {
    const source = pixel * parsed.bytesPerPixel;
    const target = pixel * 4;
    if (parsed.colorType === 6) pixels.set(unfiltered.subarray(source, source + 4), target);
    else if (parsed.colorType === 2) {
      pixels[target] = unfiltered[source]!;
      pixels[target + 1] = unfiltered[source + 1]!;
      pixels[target + 2] = unfiltered[source + 2]!;
      pixels[target + 3] = 255;
    } else if (parsed.colorType === 4) {
      pixels[target] = unfiltered[source]!;
      pixels[target + 1] = unfiltered[source]!;
      pixels[target + 2] = unfiltered[source]!;
      pixels[target + 3] = unfiltered[source + 1]!;
    } else {
      pixels[target] = unfiltered[source]!;
      pixels[target + 1] = unfiltered[source]!;
      pixels[target + 2] = unfiltered[source]!;
      pixels[target + 3] = 255;
    }
  }
  return { width: parsed.width, height: parsed.height, pixels };
}

export async function decodePngRgbaBrowser(bytes: Uint8Array): Promise<DecodedPng> {
  const parsed = parsePng(bytes);
  if (typeof createImageBitmap !== 'function') return decodePngRgbaPortable(bytes);
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes).buffer], { type: 'image/png' }), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none'
  });
  try {
    if (bitmap.width !== parsed.width || bitmap.height !== parsed.height) pngInvalid('browser-decoded dimensions differ from IHDR.');
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(parsed.width, parsed.height)
      : Object.assign(document.createElement('canvas'), { width: parsed.width, height: parsed.height });
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) pngInvalid('browser 2D decoding context is unavailable.');
    context.drawImage(bitmap, 0, 0);
    const pixels = new Uint8Array(context.getImageData(0, 0, parsed.width, parsed.height).data);
    canvas.width = 1;
    canvas.height = 1;
    return { width: parsed.width, height: parsed.height, pixels };
  } finally {
    bitmap.close();
  }
}

export const defaultPngDecoder: PngDecoder = {
  decode(bytes) {
    return typeof document !== 'undefined' ? decodePngRgbaBrowser(bytes) : decodePngRgbaPortable(bytes);
  }
};

export function compareCanonicalPixels(reference: Uint8Array, candidate: Uint8Array, tolerance: number): { difference: number; withinTolerance: boolean } {
  if (reference.length !== candidate.length || reference.length === 0) return { difference: 1, withinTolerance: false };
  let difference = 0;
  for (let index = 0; index < reference.length; index += 1) difference += Math.abs(reference[index]! - candidate[index]!);
  const normalized = difference / (reference.length * 255);
  return { difference: Number(normalized.toFixed(8)), withinTolerance: normalized <= tolerance };
}

export async function createPerceptualSignature(pixels: Uint8Array, width: number, height: number, tolerance: number): Promise<VisualPixelSignature> {
  if (pixels.length !== width * height * 4) throw new VisualEvidenceError('EVIDENCE_INVALID', `Decoded RGBA byte length does not match ${width}×${height}.`);
  return {
    algorithm: EVIDENCE_SIGNATURE_ALGORITHM,
    version: EVIDENCE_SIGNATURE_VERSION,
    value: await sha256Hex(pixels),
    sourceWidth: width,
    sourceHeight: height,
    channels: 'rgba8',
    colorSpace: 'srgb',
    tolerance
  };
}

export async function createVisualInputFingerprint(request: EvidenceRenderRequest): Promise<VisualInputFingerprint> {
  return {
    algorithm: 'sha256',
    version: VISUAL_INPUT_FINGERPRINT_VERSION,
    value: await sha256Hex(stableStringify({
      familySpecification: request.spec,
      candidateId: request.candidate.id,
      candidateFamilyId: request.candidate.familyId,
      candidateSeed: request.candidate.seed,
      candidateParameters: request.candidate.parameters,
      variantKey: request.variantKey,
      assetState: request.assetState ?? 'complete',
      productionSelection: request.productionSelection,
      targetProfile: request.lodPolicy.targetProfile,
      quality: request.lodPolicy.quality,
      resolvedLodPolicy: request.lodPolicy,
      resolvedRenderProfile: request.renderProfile,
      presentationVersion: PRESENTATION_VERSION,
      evidenceSignatureAlgorithm: EVIDENCE_SIGNATURE_ALGORITHM,
      evidenceSignatureVersion: EVIDENCE_SIGNATURE_VERSION
    }))
  };
}

export async function createRenderEnvironmentFingerprint(environment: RenderEnvironment): Promise<RenderEnvironmentFingerprint> {
  return {
    algorithm: 'sha256',
    version: RENDER_ENVIRONMENT_FINGERPRINT_VERSION,
    value: await sha256Hex(stableStringify({
      provider: environment.provider,
      providerVersion: environment.providerVersion,
      renderer: environment.renderer,
      rendererVersion: environment.rendererVersion,
      runtime: environment.runtime,
      platform: environment.platform,
      gpuVendor: environment.gpuVendor,
      gpuRenderer: environment.gpuRenderer,
      webglVersion: environment.webglVersion,
      outputColorSpace: environment.colorSpace,
      pixelRatio: environment.pixelRatio,
      width: environment.width,
      height: environment.height,
      renderProfileId: environment.renderProfileId,
      renderProfileVersion: environment.renderProfileVersion,
      presentationVersion: environment.presentationVersion,
      perceptualTolerance: environment.perceptualTolerance
    }))
  };
}

export function createCompactComparisonBuffer(pixels: Uint8Array, width: number, height: number): Uint8Array {
  if (pixels.length !== width * height * 4) throw new VisualEvidenceError('EVIDENCE_INVALID', 'Comparison source pixels do not match their dimensions.');
  const compact = new Uint8Array(COMPARISON_GRID_SIZE * COMPARISON_GRID_SIZE * 4);
  for (let y = 0; y < COMPARISON_GRID_SIZE; y += 1) {
    const sourceY = Math.min(height - 1, Math.floor((y + 0.5) * height / COMPARISON_GRID_SIZE));
    for (let x = 0; x < COMPARISON_GRID_SIZE; x += 1) {
      const sourceX = Math.min(width - 1, Math.floor((x + 0.5) * width / COMPARISON_GRID_SIZE));
      const source = (sourceY * width + sourceX) * 4;
      compact.set(pixels.subarray(source, source + 4), (y * COMPARISON_GRID_SIZE + x) * 4);
    }
  }
  return compact;
}

export class VisualReferenceStore {
  private entries = new Map<string, VisualReferenceEntry>();
  private retainedBytes = 0;

  constructor(
    readonly maxEntries = DEFAULT_REFERENCE_STORE_MAX_ENTRIES,
    readonly maxBytes = DEFAULT_REFERENCE_STORE_MAX_BYTES
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || !Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('Reference-store limits must be positive integers.');
  }

  peek(key: string): VisualReferenceEntry | undefined {
    return this.entries.get(key);
  }

  commit(staged: readonly VisualReferenceEntry[]): void {
    const next = new Map<string, VisualReferenceEntry>();
    for (const [key, entry] of this.entries) next.set(key, { ...entry, comparisonBuffer: entry.comparisonBuffer.slice() });
    for (const entry of staged) {
      if (entry.comparisonBuffer.byteLength > this.maxBytes) throw new Error(`Reference ${entry.key} exceeds the store byte ceiling.`);
      next.delete(entry.key);
      next.set(entry.key, { ...entry, comparisonBuffer: entry.comparisonBuffer.slice() });
    }
    let retainedBytes = [...next.values()].reduce((total, entry) => total + entry.comparisonBuffer.byteLength, 0);
    while (next.size > this.maxEntries || retainedBytes > this.maxBytes) {
      const oldestKey = next.keys().next().value as string | undefined;
      if (!oldestKey) break;
      retainedBytes -= next.get(oldestKey)!.comparisonBuffer.byteLength;
      next.delete(oldestKey);
    }
    this.entries = next;
    this.retainedBytes = retainedBytes;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  stats(): ReferenceStoreStats {
    return { entryCount: this.entries.size, retainedBytes: this.retainedBytes, maxEntries: this.maxEntries, maxBytes: this.maxBytes };
  }

  clear(): void {
    this.entries.clear();
    this.retainedBytes = 0;
  }

  dispose(): void {
    this.clear();
  }
}

export class TransactionalVisualReferenceController {
  private staged: Map<string, VisualReferenceEntry> | undefined;

  constructor(readonly store = new VisualReferenceStore()) {}

  get active(): boolean {
    return this.staged !== undefined;
  }

  begin(): void {
    if (this.staged) throw new Error('A visual-reference transaction is already active.');
    this.staged = new Map();
  }

  peek(key: string): VisualReferenceEntry | undefined {
    return this.store.peek(key);
  }

  stage(entries: readonly VisualReferenceEntry[]): void {
    if (!this.staged) throw new Error('Visual references must be staged inside a transaction.');
    const next = new Map(this.staged);
    for (const entry of entries) next.set(entry.key, { ...entry, comparisonBuffer: entry.comparisonBuffer.slice() });
    this.staged = next;
  }

  commit(): void {
    if (!this.staged) throw new Error('No visual-reference transaction is active.');
    this.store.commit([...this.staged.values()]);
    this.staged.clear();
    this.staged = undefined;
  }

  rollback(): void {
    this.staged?.clear();
    this.staged = undefined;
  }

  stats(): ReferenceStoreStats {
    return this.store.stats();
  }

  clear(): void {
    this.rollback();
    this.store.clear();
  }

  dispose(): void {
    this.clear();
  }
}

export async function createEvidenceContract(
  pixels: Uint8Array,
  width: number,
  height: number,
  tolerance: number,
  visualInputFingerprint: VisualInputFingerprint,
  environmentFingerprint: RenderEnvironmentFingerprint,
  reference?: VisualReferenceEntry
): Promise<{ current: CurrentVisualEvidence; comparisonStatus: BuildEvidenceManifest['comparisonStatus']; comparison?: VisualEvidenceComparison; referenceEntry: Omit<VisualReferenceEntry, 'key'> }> {
  const signature = await createPerceptualSignature(pixels, width, height, tolerance);
  const comparisonBuffer = createCompactComparisonBuffer(pixels, width, height);
  const compactSignature = await sha256Hex(comparisonBuffer);
  const current: CurrentVisualEvidence = { visualInputFingerprint, environmentFingerprint, signature };
  let comparison: VisualEvidenceComparison | undefined;
  if (reference) {
    if (reference.visualInputFingerprint !== visualInputFingerprint.value || reference.environmentFingerprint !== environmentFingerprint.value) {
      throw new VisualEvidenceError('EVIDENCE_INVALID', 'Reference fingerprint scope does not match the current evidence.');
    }
    const result = compareCanonicalPixels(reference.comparisonBuffer, comparisonBuffer, tolerance);
    if (!result.withinTolerance) throw new VisualEvidenceError('DETERMINISTIC_DIVERGENCE', `Same-input, same-environment evidence differs by ${result.difference}, above tolerance ${tolerance}.`);
    comparison = {
      algorithm: VISUAL_COMPARISON_ALGORITHM,
      version: VISUAL_COMPARISON_VERSION,
      currentVisualInputFingerprint: visualInputFingerprint.value,
      referenceVisualInputFingerprint: reference.visualInputFingerprint,
      currentSignature: signature.value,
      referenceSignature: reference.signature,
      currentCompactSignature: compactSignature,
      referenceCompactSignature: reference.compactSignature,
      currentEnvironmentFingerprint: environmentFingerprint.value,
      referenceEnvironmentFingerprint: reference.environmentFingerprint,
      tolerance,
      normalizedDifference: result.difference,
      result: signature.value === reference.signature ? 'identical' : 'within-tolerance'
    };
  }
  return {
    current,
    comparisonStatus: comparison ? 'compared' : 'uncompared-reference',
    ...(comparison ? { comparison } : {}),
    referenceEntry: {
      visualInputFingerprint: visualInputFingerprint.value,
      environmentFingerprint: environmentFingerprint.value,
      signature: signature.value,
      compactSignature,
      comparisonBuffer
    }
  };
}

export interface EvidenceValidationContext {
  variantKey: string;
  assetState?: ProductionAssetState;
  renderProfile: ResolvedRenderProfile;
  environment?: RenderEnvironment;
  visualInputFingerprint?: VisualInputFingerprint;
  decoder?: PngDecoder;
}

export function assertEvidenceComplete(assets: EvidenceAsset[], context?: EvidenceValidationContext): void {
  const profile = context?.renderProfile ?? resolveRenderProfile('axe');
  const variantKey = context?.variantKey ?? assets[0]?.manifest.path.split('/')[1];
  if (!variantKey) throw new VisualEvidenceError('EVIDENCE_INCOMPLETE', 'Canonical evidence has no variant ownership path.');
  const singletonKinds = ['thumbnail', 'front', 'side', 'perspective', 'wireframe', 'lod-comparison'] as const;
  for (const kind of singletonKinds) {
    const matching = assets.filter((asset) => asset.manifest.kind === kind);
    if (matching.length !== 1) throw new VisualEvidenceError('EVIDENCE_INCOMPLETE', `Canonical visual evidence requires exactly one ${kind}; received ${matching.length}.`);
  }
  const turntable = assets.filter((asset) => asset.manifest.kind === 'turntable');
  if (turntable.length !== profile.turntable.frameCount) throw new VisualEvidenceError('EVIDENCE_INCOMPLETE', `Canonical turntable evidence requires exactly ${profile.turntable.frameCount} frames; received ${turntable.length}.`);
  const paths = new Set<string>();
  const frames = new Set<number>();
  const stateSegment = context?.assetState ? `${context.assetState}/` : '';
  const pathPrefix = `evidence/${variantKey}/${stateSegment}`;
  for (const asset of assets) {
    const { manifest } = asset;
    if (!manifest.path.startsWith(pathPrefix) || !/^evidence\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:(?:complete|construction-frame|damaged)\/)?(?:thumbnail|front|side|perspective|wireframe|lod-comparison|turntable\/frame-[0-9]{2})\.png$/.test(manifest.path)) throw new VisualEvidenceError('EVIDENCE_INVALID', `Evidence path ${manifest.path} is not a portable path owned by ${variantKey}.`);
    if (paths.has(manifest.path.toLowerCase())) throw new VisualEvidenceError('EVIDENCE_INVALID', `Evidence path ${manifest.path} is duplicated.`);
    paths.add(manifest.path.toLowerCase());
    if (manifest.mediaType !== 'image/png') throw new VisualEvidenceError('EVIDENCE_INVALID', `${manifest.path} must declare image/png.`);
    const expectedDimensions = manifest.kind === 'thumbnail' ? profile.dimensions.thumbnail : manifest.kind === 'lod-comparison' ? profile.dimensions.lodComparison : profile.dimensions.standard;
    if (manifest.width !== expectedDimensions.width || manifest.height !== expectedDimensions.height) throw new VisualEvidenceError('EVIDENCE_INVALID', `${manifest.path} dimensions do not match the resolved render profile.`);
    if (manifest.kind === 'lod-comparison') {
      if (manifest.frame !== undefined || manifest.lodLevel !== undefined || JSON.stringify(manifest.lodLevels) !== '[0,1,2]') throw new VisualEvidenceError('EVIDENCE_INVALID', 'LOD comparison evidence must declare exactly LOD0/1/2 and no singleton frame or LOD.');
    } else if (manifest.lodLevel !== 0 || manifest.lodLevels !== undefined) throw new VisualEvidenceError('EVIDENCE_INVALID', `${manifest.path} must be associated with LOD0 only.`);
    if (manifest.kind === 'turntable') {
      if (manifest.frame === undefined || frames.has(manifest.frame)) throw new VisualEvidenceError('EVIDENCE_INVALID', 'Turntable frame metadata is missing or duplicated.');
      frames.add(manifest.frame);
      if (manifest.path !== `${pathPrefix}turntable/frame-${String(manifest.frame).padStart(2, '0')}.png`) throw new VisualEvidenceError('EVIDENCE_INVALID', `${manifest.path} does not match frame ${manifest.frame}.`);
    } else if (manifest.frame !== undefined) throw new VisualEvidenceError('EVIDENCE_INVALID', `${manifest.kind} singleton evidence must not carry turntable frame metadata.`);
  }
  if ([...frames].sort((left, right) => left - right).some((frame, index) => frame !== index)) throw new VisualEvidenceError('EVIDENCE_INVALID', 'Turntable frames must be contiguous and begin at zero.');
}

function assertEnvironmentMatchesProfile(environment: RenderEnvironment, profile: ResolvedRenderProfile): void {
  if (environment.colorSpace !== profile.outputColorSpace
    || environment.pixelRatio !== profile.pixelRatio
    || environment.width !== profile.dimensions.standard.width
    || environment.height !== profile.dimensions.standard.height
    || environment.perceptualTolerance !== profile.perceptualTolerance
    || environment.renderProfileId !== profile.profileId
    || environment.renderProfileVersion !== profile.profileVersion
    || environment.presentationVersion !== profile.presentationVersion) {
    throw new VisualEvidenceError('EVIDENCE_INVALID', 'Render environment does not match the resolved render profile.');
  }
}

export async function assertEvidenceIntegrity(assets: EvidenceAsset[], context: EvidenceValidationContext): Promise<void> {
  assertEvidenceComplete(assets, context);
  if (!context.environment) throw new VisualEvidenceError('EVIDENCE_INVALID', 'Evidence integrity requires an explicit render environment.');
  assertEnvironmentMatchesProfile(context.environment, context.renderProfile);
  const expectedEnvironmentFingerprint = await createRenderEnvironmentFingerprint(context.environment);
  const decoder = context.decoder ?? defaultPngDecoder;
  for (const asset of assets) {
    if (await sha256Hex(asset.bytes) !== asset.manifest.checksum) throw new VisualEvidenceError('EVIDENCE_INVALID', `${asset.manifest.path} checksum does not match the PNG bytes.`);
    const decoded = await decoder.decode(asset.bytes);
    if (decoded.width !== asset.manifest.width || decoded.height !== asset.manifest.height) throw new VisualEvidenceError('EVIDENCE_INVALID', `${asset.manifest.path} decoded dimensions do not match its manifest.`);
    const expectedSignature = await createPerceptualSignature(decoded.pixels, decoded.width, decoded.height, context.renderProfile.perceptualTolerance);
    const current = asset.manifest.currentVisualEvidence;
    if (asset.manifest.perceptualTolerance !== context.renderProfile.perceptualTolerance
      || current.signature.tolerance !== context.renderProfile.perceptualTolerance
      || stableStringify(current.signature) !== stableStringify(expectedSignature)
      || stableStringify(current.environmentFingerprint) !== stableStringify(expectedEnvironmentFingerprint)
      || (context.visualInputFingerprint && stableStringify(current.visualInputFingerprint) !== stableStringify(context.visualInputFingerprint))) {
      throw new VisualEvidenceError('EVIDENCE_INVALID', `${asset.manifest.path} current visual evidence does not match its decoded packaged PNG or resolved profile.`);
    }
    const comparison = asset.manifest.comparison;
    if (asset.manifest.comparisonStatus === 'uncompared-reference') {
      if (comparison !== undefined) throw new VisualEvidenceError('EVIDENCE_INVALID', `${asset.manifest.path} has an unexpected comparison record.`);
      continue;
    }
    if (!comparison) throw new VisualEvidenceError('EVIDENCE_INVALID', `${asset.manifest.path} claims comparison without a reference record.`);
    const currentCompactSignature = await sha256Hex(createCompactComparisonBuffer(decoded.pixels, decoded.width, decoded.height));
    const expectedResult = comparison.currentSignature === comparison.referenceSignature ? 'identical' : 'within-tolerance';
    if (comparison.algorithm !== VISUAL_COMPARISON_ALGORITHM
      || comparison.version !== VISUAL_COMPARISON_VERSION
      || comparison.currentVisualInputFingerprint !== current.visualInputFingerprint.value
      || comparison.referenceVisualInputFingerprint !== current.visualInputFingerprint.value
      || comparison.currentEnvironmentFingerprint !== current.environmentFingerprint.value
      || comparison.referenceEnvironmentFingerprint !== current.environmentFingerprint.value
      || comparison.currentSignature !== current.signature.value
      || comparison.currentCompactSignature !== currentCompactSignature
      || !/^[a-f0-9]{64}$/.test(comparison.referenceSignature)
      || !/^[a-f0-9]{64}$/.test(comparison.referenceCompactSignature)
      || comparison.tolerance !== context.renderProfile.perceptualTolerance
      || comparison.normalizedDifference < 0
      || comparison.normalizedDifference > comparison.tolerance
      || comparison.result !== expectedResult
      || (comparison.result === 'identical' && (comparison.normalizedDifference !== 0 || comparison.currentCompactSignature !== comparison.referenceCompactSignature))) {
      throw new VisualEvidenceError('EVIDENCE_INVALID', `${asset.manifest.path} comparison claim is incomplete or inconsistent with the current packaged PNG.`);
    }
  }
}
