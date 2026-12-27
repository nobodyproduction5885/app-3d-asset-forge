import JSZip from 'jszip';
import { assertAcceptedProductionCandidate } from '../core/candidateRecipeIdentity';
import { assertHandheldCandidate } from '../core/handheldGrammar';
import type {
  AssetBuildManifestV3,
  AssetBuildRecord,
  AssetCandidate,
  AssetFamilySpec,
  QualityProfile,
  BuildLodManifestV3,
  ProductionVariantManifest,
  ValidationReport
} from '../types';
import { stableStringify } from '../core/hash';
import {
  assertProductionForgePackageBytes,
  type CompiledProductionVariant,
  type ProductionBuildRequest,
  type ProductionBuildResult
} from '../core/productionPack';
import type { EvidenceAsset } from '../core/evidence';
import type { CompiledLod } from '../core/exporter';
import type { ProductionMaterialAsset } from '../core/materialPipeline';
import type { AppState } from '../types';
import type { CacheLookupResult } from './backend';
import {
  MAX_BINARY_CHUNK_BYTES,
  type NativeBuildBinding,
  type CacheScope,
  type NativeCacheEntry,
  type NativeCacheKey,
  type Sha256,
  canonicalJsonPretty,
  canonicalJsonSha256,
  createCanonicalDocument,
  sha256Bytes,
  validateNativeBuildBinding,
  validateNativeCacheEntry,
  validateNativeCacheKey
} from './contracts';
import { CURRENT_WORKSPACE_VERSIONS } from './sourceSnapshot';
import type { WorkspaceSessionController } from './sessionController';

const PACKAGE_PAYLOAD_PATH = 'package.forgepack.zip';
const RESULT_PAYLOAD_PATH = 'build-result.json';

interface CachedProductionBuildMetadata {
  schemaVersion: '1.0';
  record: AssetBuildRecord & { manifest: AssetBuildManifestV3 };
  lodValidations: [ValidationReport, ValidationReport, ValidationReport][];
}

export interface ProductionCacheIdentity {
  key: NativeCacheKey;
  keyHash: Sha256;
  revisionId: Sha256;
  sourceRootHash: Sha256;
}

export interface ProductionCacheHit {
  disposition: 'verified-cache-hit';
  keyHash: Sha256;
  packageBytes: Uint8Array;
  result: ProductionBuildResult;
}

export interface ProductionCacheMiss {
  disposition: Exclude<CacheLookupResult['disposition'], 'verified-cache-hit'>;
  keyHash: Sha256;
  errors: string[];
}

export async function readProductionCachePayloadPair(
  readPayload: (path: string) => Promise<Uint8Array>
): Promise<{ packageBytes: Uint8Array; metadataBytes: Uint8Array }> {
  const [packageBytes, metadataBytes] = await Promise.all([
    readPayload(PACKAGE_PAYLOAD_PATH),
    readPayload(RESULT_PAYLOAD_PATH)
  ]);
  return { packageBytes, metadataBytes };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.byteLength, offset + 32_768)));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function exactKeys(value: unknown, expected: readonly string[], label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const keys = Object.keys(value).sort();
  if (stableStringify(keys) !== stableStringify([...expected].sort())) throw new Error(`${label} has unknown or missing fields.`);
}

async function archiveFile(archive: JSZip, path: string): Promise<Uint8Array> {
  const file = archive.file(path);
  if (!file) throw new Error(`Cached forgepack is missing ${path}.`);
  return file.async('uint8array');
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned.buffer;
}

export async function rehydrateCachedProductionBuild(
  packageBytes: Uint8Array,
  metadataBytes: Uint8Array,
  spec: AssetFamilySpec,
  candidate: AssetCandidate
): Promise<ProductionBuildResult> {
  const metadataValue = JSON.parse(new TextDecoder().decode(metadataBytes)) as unknown;
  exactKeys(metadataValue, ['schemaVersion', 'record', 'lodValidations'], 'Cached build metadata');
  if (metadataValue.schemaVersion !== '1.0' || !Array.isArray(metadataValue.lodValidations)) throw new Error('Cached build metadata version or LOD validations are invalid.');
  const metadata = metadataValue as unknown as CachedProductionBuildMetadata;
  const archive = await JSZip.loadAsync(packageBytes);
  const recipe = JSON.parse(new TextDecoder().decode(await archiveFile(archive, 'recipe.json'))) as { spec?: unknown; selectedCandidate?: unknown };
  if (stableStringify(recipe.spec) !== stableStringify(spec) || stableStringify(recipe.selectedCandidate) !== stableStringify(candidate)) {
    throw new Error('Cached forgepack source recipe differs from the active family and candidate.');
  }
  const manifest = JSON.parse(new TextDecoder().decode(await archiveFile(archive, 'manifest.json'))) as AssetBuildManifestV3;
  if (stableStringify(metadata.record.manifest) !== stableStringify(manifest)) throw new Error('Cached build record manifest differs from the packaged manifest.');
  if (metadata.lodValidations.length !== manifest.variants.length) throw new Error('Cached LOD validation inventory differs from the packaged variants.');

  const materials: ProductionMaterialAsset[] = await Promise.all(manifest.materials.map(async (record) => ({
    record,
    textures: await Promise.all(record.channels.map(async (texture) => ({ record: texture, bytes: await archiveFile(archive, texture.path) })))
  })));
  const variants: CompiledProductionVariant[] = await Promise.all(manifest.variants.map(async (variant: ProductionVariantManifest, variantIndex) => {
    const validations = metadata.lodValidations[variantIndex];
    if (!validations || validations.length !== 3 || variant.lods.length !== 3) throw new Error(`Cached LOD validation tuple is incomplete for ${variant.variantKey}.`);
    const lods = await Promise.all(variant.lods.map(async (lod: BuildLodManifestV3, lodIndex) => ({
      manifest: lod,
      buffer: ownedBuffer(await archiveFile(archive, lod.path)),
      validation: validations[lodIndex]!
    }))) as unknown as [CompiledLod, CompiledLod, CompiledLod];
    const evidence = await Promise.all(variant.evidence.map(async (record): Promise<EvidenceAsset> => ({
      manifest: record,
      bytes: await archiveFile(archive, record.path)
    })));
    return { manifest: variant, lods, evidence, renderEnvironment: manifest.renderEnvironment };
  }));
  const result: ProductionBuildResult = {
    record: metadata.record,
    variants,
    materials,
    familyBoard: await archiveFile(archive, manifest.familyReview.boardPath)
  };
  await assertProductionForgePackageBytes(ownedBuffer(packageBytes), spec, candidate, result);
  return result;
}

export async function createProductionCacheIdentity(
  controller: WorkspaceSessionController,
  state: AppState,
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  requests: ProductionBuildRequest[],
  target: string,
  renderEnvironmentFingerprint: Sha256,
  scope?: 'collection-member'
): Promise<ProductionCacheIdentity> {
  assertAcceptedProductionCandidate(spec, candidate);
  const revision = scope === 'collection-member' ? await controller.ensureCollectionMemberRevision(state, spec.family.familyId) : await controller.ensureBuildRevision(state);
  return { ...await createCandidateCacheKey(spec, candidate, revision, requests.map((request) => request.selection), target, 'game-ready', 'package-assembly', renderEnvironmentFingerprint), ...revision };
}

/**
 * Cache v1 already binds the complete source revision/root and semantic candidate ID.
 * The source snapshot includes the entire grammar binding; numeric parameter hashing
 * retains its historical meaning and old cache bytes require no migration.
 */
export async function createCandidateCacheKey(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  revision: { revisionId: Sha256; sourceRootHash: Sha256 },
  selections: unknown,
  target: string,
  quality: QualityProfile,
  scope: CacheScope,
  renderEnvironmentFingerprint: Sha256 | null
): Promise<{ key: NativeCacheKey; keyHash: Sha256 }> {
  assertHandheldCandidate(spec, candidate);
  const key: NativeCacheKey = {
    schemaVersion: '1.0',
    contract: 'asset-forge-cache-key',
    scope,
    sourceRevisionId: revision.revisionId,
    sourceRootHash: revision.sourceRootHash,
    familyId: spec.family.familyId,
    candidateId: candidate.id,
    candidateSeed: candidate.seed,
    candidateParametersHash: await canonicalJsonSha256(candidate.parameters),
    selectionsHash: await canonicalJsonSha256(selections),
    target,
    quality,
    versions: CURRENT_WORKSPACE_VERSIONS,
    renderEnvironmentFingerprint
  };
  const validation = validateNativeCacheKey(key);
  if (!validation.accepted) throw new Error(`Candidate cache key rejected: ${validation.errors.join('; ')}`);
  return { key, keyHash: await canonicalJsonSha256(key) };
}

export class NativeProductionCacheService {
  constructor(private readonly controller: WorkspaceSessionController, private readonly assertCurrent: () => void = () => undefined) {}

  async lookup(identity: ProductionCacheIdentity, spec: AssetFamilySpec, candidate: AssetCandidate): Promise<ProductionCacheHit | ProductionCacheMiss> {
    this.assertCurrent();
    const lookup = await this.controller.lookupCache(identity.key, identity.keyHash);
    this.assertCurrent();
    if (lookup.disposition !== 'verified-cache-hit') {
      if (lookup.disposition === 'stale-cache-entry' || lookup.disposition === 'corrupt-cache-entry') {
        await this.controller.quarantineCache(identity.keyHash, `${lookup.disposition}: ${lookup.errors.map((error) => error.code).join(', ') || 'backend validation failed'}`);
      }
      return { disposition: lookup.disposition, keyHash: identity.keyHash, errors: lookup.errors.map((error) => `${error.code}: ${error.message}`) };
    }
    if (!lookup.entry) return { disposition: 'corrupt-cache-entry', keyHash: identity.keyHash, errors: ['Verified cache hit omitted its cache entry.'] };
    try {
      const expectedPaths = [PACKAGE_PAYLOAD_PATH, RESULT_PAYLOAD_PATH].sort();
      if (stableStringify(lookup.payloadHandles.map((payload) => payload.path).sort()) !== stableStringify(expectedPaths)) throw new Error('Cached package payload inventory is incomplete or contains unexpected files.');
      const { packageBytes, metadataBytes } = await readProductionCachePayloadPair((path) => this.readPayload(identity.keyHash, path));
      const result = await rehydrateCachedProductionBuild(packageBytes, metadataBytes, spec, candidate);
      if (result.record.manifest.renderEnvironmentFingerprint.value !== identity.key.renderEnvironmentFingerprint) throw new Error('Cached package render environment differs from the requested cache key.');
      return { disposition: 'verified-cache-hit', keyHash: identity.keyHash, packageBytes, result };
    } catch (error) {
      this.assertCurrent();
      const message = error instanceof Error ? error.message : String(error);
      await this.controller.quarantineCache(identity.keyHash, `Application validation failed: ${message}`);
      return { disposition: 'corrupt-cache-entry', keyHash: identity.keyHash, errors: [message] };
    }
  }

  async store(identity: ProductionCacheIdentity, packageBytes: Uint8Array, result: ProductionBuildResult, spec: AssetFamilySpec, candidate: AssetCandidate): Promise<void> {
    if (result.record.manifest.technicalEligibility !== 'passed' || result.record.manifest.packageDisposition !== 'ordinary-review') {
      throw new Error('Blocked or diagnostic packages are not reusable cache entries.');
    }
    if (result.record.manifest.renderEnvironmentFingerprint.value !== identity.key.renderEnvironmentFingerprint) {
      throw new Error('Production render environment changed after the cache key was probed; the package was not cached.');
    }
    await assertProductionForgePackageBytes(ownedBuffer(packageBytes), spec, candidate, result);
    const metadata: CachedProductionBuildMetadata = {
      schemaVersion: '1.0',
      record: result.record,
      lodValidations: result.variants.map((variant) => variant.lods.map((lod) => lod.validation) as [ValidationReport, ValidationReport, ValidationReport])
    };
    const metadataBytes = new TextEncoder().encode(canonicalJsonPretty(metadata));
    const payloads = [
      { path: PACKAGE_PAYLOAD_PATH, bytes: packageBytes, mediaType: 'application/zip' },
      { path: RESULT_PAYLOAD_PATH, bytes: metadataBytes, mediaType: 'application/json' }
    ].sort((left, right) => left.path.localeCompare(right.path));
    const now = new Date().toISOString();
    const entry: NativeCacheEntry = {
      schemaVersion: '1.0', cacheKey: identity.key, cacheKeyHash: identity.keyHash, artifactKind: 'package-assembly', dependencyKeys: [],
      sourceRevisionId: identity.revisionId, sourceRootHash: identity.sourceRootHash, createdAt: now, lastVerifiedAt: now, lastAccessedAt: now,
      byteSize: payloads.reduce((total, payload) => total + payload.bytes.byteLength, 0),
      payloads: await Promise.all(payloads.map(async (payload) => ({ path: payload.path, sha256: await sha256Bytes(payload.bytes), byteLength: payload.bytes.byteLength, mediaType: payload.mediaType }))),
      versions: identity.key.versions, validationDisposition: 'technically-eligible', status: 'verified'
    };
    const validation = validateNativeCacheEntry(entry);
    if (!validation.accepted) throw new Error(`Production cache entry rejected: ${validation.errors.join('; ')}`);
    const entryDocument = await createCanonicalDocument(`.assetforge/cache/objects/sha256/${identity.keyHash.slice(0, 2)}/${identity.keyHash}/entry.json`, 'cache-entry', entry);
    this.assertCurrent();
    const transfer = await this.controller.beginCacheWrite(entryDocument);
    for (const payload of payloads) {
      for (let offset = 0; offset < payload.bytes.byteLength; offset += transfer.maxChunkBytes) {
        const chunk = payload.bytes.subarray(offset, Math.min(payload.bytes.byteLength, offset + transfer.maxChunkBytes));
        this.assertCurrent();
        await this.controller.writeCacheChunk(transfer.transferId, payload.path, offset, bytesToBase64(chunk));
      }
    }
    this.assertCurrent();
    const committed = await this.controller.commitCacheWrite(transfer.transferId);
    if (committed.disposition !== 'verified-cache-hit') throw new Error(`Completed cache entry did not verify: ${committed.disposition}.`);
  }

  async recordBuild(identity: ProductionCacheIdentity, packageBytes: Uint8Array, result: ProductionBuildResult): Promise<NativeBuildBinding> {
    const snapshot = this.controller.currentSnapshot;
    if (!snapshot.index) throw new Error('Native build recording requires an active native workspace identity.');
    const archive = await JSZip.loadAsync(packageBytes);
    const manifestBytes = await archiveFile(archive, 'manifest.json');
    const binding: NativeBuildBinding = {
      schemaVersion: '1.0', recordKind: 'build', workspaceId: snapshot.index.workspaceId,
      revisionId: identity.revisionId, sourceRootHash: identity.sourceRootHash, cacheKey: identity.keyHash, dependencyKeys: [],
      buildId: result.record.id, recipeChecksum: result.record.manifest.recipeChecksum,
      manifestChecksum: await sha256Bytes(manifestBytes), packageChecksum: await sha256Bytes(packageBytes),
      target: result.record.targetProfile, quality: result.record.quality,
      technicalEligibility: result.record.manifest.technicalEligibility,
      humanApproval: result.record.manifest.humanArtApproval,
      engineAcceptance: result.record.manifest.nativeEngineAcceptance,
      projectAcceptance: result.record.manifest.projectAcceptance,
      createdAt: result.record.createdAt
    };
    const validation = validateNativeBuildBinding(binding);
    if (!validation.accepted) throw new Error(`Native build binding rejected: ${validation.errors.join('; ')}`);
    const document = await createCanonicalDocument(`builds/records/${binding.buildId}.json`, 'build-record', { schemaVersion: '1.0', binding, buildRecord: result.record });
    this.assertCurrent();
    await this.controller.recordBuild(binding, document);
    this.assertCurrent();
    return binding;
  }

  private async readPayload(keyHash: Sha256, path: string): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let total = -1;
    do {
      this.assertCurrent();
      const chunk = await this.controller.readCacheChunk(keyHash, path, offset, MAX_BINARY_CHUNK_BYTES);
      if (chunk.offset !== offset || chunk.byteLength <= 0 || (total >= 0 && chunk.totalByteLength !== total)) throw new Error(`Cache chunk sequence is invalid for ${path}.`);
      total = chunk.totalByteLength;
      const bytes = base64ToBytes(chunk.base64Data);
      if (bytes.byteLength !== chunk.byteLength) throw new Error(`Cache chunk byte length differs for ${path}.`);
      chunks.push(bytes);
      offset += bytes.byteLength;
      if (chunk.eof !== (offset === total)) throw new Error(`Cache EOF contract differs for ${path}.`);
    } while (offset < total);
    const result = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of chunks) { result.set(chunk, cursor); cursor += chunk.byteLength; }
    return result;
  }
}
