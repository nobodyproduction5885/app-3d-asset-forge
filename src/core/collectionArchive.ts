import JSZip from 'jszip';
import { assertCollectionJsonSchema } from './collectionContracts';
import type { AssetBuildManifestV3, AssetBuildRecord, FamilyRecord } from '../types';
import { assertCollectionSource, type CollectionSource } from './collections';
import type { CollectionBuildResult } from '../workspace/collectionBuild';
import { rehydrateCachedProductionBuild } from '../workspace/buildCache';
import { assertCaseInsensitiveUniquePaths, canonicalJson, canonicalJsonPretty, canonicalJsonSha256, sha256Bytes, validateNativeRevisionRecord, type NativeBuildBinding, type NativeRevisionRecord } from '../workspace/contracts';
import { decodePngRgbaPortable } from './evidence';

// This is a package-evidence projection, not a portable native cache binding.
// The five native-only provenance fields remain in the immutable native records.
export type CollectionBuildReference = Pick<NativeBuildBinding,
  'schemaVersion' | 'buildId' | 'recipeChecksum' | 'manifestChecksum' | 'packageChecksum' |
  'target' | 'quality' | 'technicalEligibility' | 'humanApproval' | 'engineAcceptance' |
  'projectAcceptance' | 'createdAt'> & { recordKind: 'build' };

function buildReference(record: AssetBuildRecord & { manifest: AssetBuildManifestV3 }, manifestChecksum: string, packageChecksum: string): CollectionBuildReference {
  const manifest = record.manifest;
  if (record.id !== manifest.buildId || record.targetProfile !== manifest.targetProfile || record.quality !== manifest.quality || record.createdAt !== manifest.generatedAt) throw new Error('Build record identity/timestamp differs from its packaged manifest.');
  return {
    schemaVersion: '1.0', recordKind: 'build', buildId: record.id, recipeChecksum: manifest.recipeChecksum,
    manifestChecksum, packageChecksum, target: record.targetProfile, quality: record.quality,
    technicalEligibility: manifest.technicalEligibility, humanApproval: manifest.humanArtApproval,
    engineAcceptance: manifest.nativeEngineAcceptance, projectAcceptance: manifest.projectAcceptance,
    createdAt: record.createdAt
  };
}

export interface CollectionManifest {
  schemaVersion: '1.1';
  format: 'asset-forge-collection';
  collectionId: string;
  deliveryId: string;
  source: { path: string; sha256: string; revisionPath: string; revisionId: string; sourceRootHash: string };
  members: Array<{ memberId: string; familyId: string; candidateId: string; selections: CollectionSource['members'][number]['selections']; targetProfile: string; quality: string; packagePath: string; packageSha256: string; manifestSha256: string; metadataPath: string; familySourcePath: string; build: CollectionBuildReference }>;
  preview: { path: string; scope: 'final-glb-coordinated-scene' | 'test-only'; units: 'meters' };
  guidancePath: string;
  entries: Array<{ path: string; sha256: string; byteLength: number }>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const MAX_COLLECTION_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = MAX_COLLECTION_ARCHIVE_BYTES;
const MANIFEST_PATH = 'collection-manifest.json';
const HASH = /^[0-9a-f]{64}$/;

function exact(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || canonicalJson(Object.keys(value).sort()) !== canonicalJson(keys.sort())) throw new Error(`${label} has unknown or missing fields.`);
}

/** Read the physical ZIP directory before JSZip can normalize names or collapse duplicates. */
export function assertCollectionZipInventory(bytes: Uint8Array): string[] {
  if (bytes.length < 22 || bytes.length > MAX_ARCHIVE_BYTES) throw new Error('Collection ZIP size is outside the bounded archive contract.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = bytes.length - 22;
  while (eocd >= Math.max(0, bytes.length - 65557) && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0 || view.getUint32(eocd, true) !== 0x06054b50 || eocd + 22 + view.getUint16(eocd + 20, true) !== bytes.length) throw new Error('Invalid collection ZIP end record.');
  const count = view.getUint16(eocd + 10, true);
  if (view.getUint32(eocd + 4, true) !== 0 || view.getUint16(eocd + 8, true) !== count || count < 1 || count > 4096) throw new Error('Split, ZIP64 or excessive ZIP inventory is unsupported.');
  let offset = view.getUint32(eocd + 16, true);
  const end = offset + view.getUint32(eocd + 12, true);
  if (end !== eocd) throw new Error('Unexpected ZIP directory extent.');
  const paths: string[] = [];
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) throw new Error('Invalid ZIP directory entry.');
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const nameLength = view.getUint16(offset + 28, true);
    const uncompressed = view.getUint32(offset + 24, true);
    const compressed = view.getUint32(offset + 20, true);
    const local = view.getUint32(offset + 42, true);
    const path = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if ((flags & 1) !== 0 || ![0, 8].includes(method) || uncompressed > MAX_ARCHIVE_BYTES || compressed > MAX_ARCHIVE_BYTES) throw new Error('Unsupported encrypted/compressed or oversized ZIP member.');
    if (local + 30 > offset || view.getUint32(local, true) !== 0x04034b50 || view.getUint16(local + 6, true) !== flags || view.getUint16(local + 8, true) !== method || view.getUint16(local + 26, true) !== nameLength || decoder.decode(bytes.subarray(local + 30, local + 30 + nameLength)) !== path) throw new Error('ZIP local and central identities differ.');
    if (local + 30 + nameLength + view.getUint16(local + 28, true) + compressed > view.getUint32(eocd + 16, true)) throw new Error('ZIP payload overlaps its directory.');
    if (((view.getUint32(offset + 38, true) >>> 16) & 0xf000) === 0xa000) throw new Error('ZIP symlinks are forbidden.');
    total += uncompressed;
    if (total > MAX_ARCHIVE_BYTES) throw new Error('Expanded ZIP exceeds the collection limit.');
    paths.push(path);
    offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  if (offset !== end) throw new Error('ZIP directory contains undeclared bytes.');
  // Family forgepacks can contain directory records; they must still be unique and safe.
  assertCaseInsensitiveUniquePaths(paths.map((path) => path.endsWith('/') ? path.slice(0, -1) : path));
  return paths;
}

function assertManifest(value: unknown): asserts value is CollectionManifest {
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === '1.0') throw new Error('Collection delivery v1.0 requires reassembly as v1.1 from verified family builds; native provenance claims are not portable build evidence.');
  assertCollectionJsonSchema('manifest', value);
  exact(value, ['schemaVersion', 'format', 'collectionId', 'deliveryId', 'source', 'members', 'preview', 'guidancePath', 'entries'], 'Collection manifest');
  if (value.schemaVersion !== '1.1' || value.format !== 'asset-forge-collection' || typeof value.deliveryId !== 'string' || !HASH.test(value.deliveryId)) throw new Error('Unsupported collection manifest version or identity.');
  exact(value.source, ['path', 'sha256', 'revisionPath', 'revisionId', 'sourceRootHash'], 'Collection source binding');
  exact(value.preview, ['path', 'scope', 'units'], 'Collection preview');
  if (!['final-glb-coordinated-scene', 'test-only'].includes(String(value.preview.scope)) || value.preview.units !== 'meters') throw new Error('Invalid preview contract.');
  if (!Array.isArray(value.members) || value.members.length < 1 || value.members.length > 16 || !Array.isArray(value.entries) || value.entries.length > 128) throw new Error('Invalid bounded collection inventory.');
  for (const member of value.members) {
    exact(member, ['memberId', 'familyId', 'candidateId', 'selections', 'targetProfile', 'quality', 'packagePath', 'packageSha256', 'manifestSha256', 'metadataPath', 'familySourcePath', 'build'], 'Collection member binding');
  }
  for (const entry of value.entries) {
    exact(entry, ['path', 'sha256', 'byteLength'], 'Collection payload');
    if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256) || !Number.isSafeInteger(entry.byteLength) || Number(entry.byteLength) < 1 || Number(entry.byteLength) > MAX_ARCHIVE_BYTES) throw new Error('Invalid payload inventory.');
  }
}

export async function createCollectionArchive(build: CollectionBuildResult, previewBytes: Uint8Array, previewScope: CollectionManifest['preview']['scope']): Promise<{ bytes: Uint8Array; sha256: string; manifest: CollectionManifest }> {
  if (!build.complete || build.members.length !== build.source.members.length || build.members.some((entry) => !entry.binding || !entry.packageBytes || !entry.result)) throw new Error('Incomplete collection: no delivery may be created.');
  assertCollectionSource(build.source);
  await decodePngRgbaPortable(previewBytes);
  const entries = new Map<string, Uint8Array>();
  const add = (path: string, bytes: Uint8Array) => {
    const prior = entries.get(path);
    if (prior && (prior.length !== bytes.length || !prior.every((byte, index) => byte === bytes[index]))) throw new Error(`Non-identical shared payload collision at ${path}.`);
    entries.set(path, bytes);
  };
  const sourceBytes = encoder.encode(canonicalJsonPretty(build.source));
  add('source/collection.json', sourceBytes);
  add('source/revision.json', encoder.encode(canonicalJsonPretty(build.revision)));
  add('preview/collection.png', previewBytes);
  add('IMPORT.md', encoder.encode('Asset Forge collection v1.1\n\nVerify collection-manifest.json and the entire archive before extraction. Inspect the collection import plan before mutation. Each family forgepack remains independently verifiable. Unreal collection adapter orchestrates v1.2 family plans in disposable fixtures; Unity requires the exact supported editor and HDRP. Source units are meters. Game-authored placements and overrides belong to the game. Conflicts require explicit resolution. No consumer project content is included.\n'));
  const members: CollectionManifest['members'] = [];
  for (const entry of build.members) {
    const { member, result, packageBytes, binding } = entry;
    if (!result || !packageBytes || !binding) throw new Error('Member failed during assembly.');
    const packageSha256 = await sha256Bytes(packageBytes);
    const packagePath = `families/${packageSha256}.forgepack.zip`;
    const metadata = encoder.encode(canonicalJsonPretty({ schemaVersion: '1.0', record: result.record, lodValidations: result.variants.map((variant) => variant.lods.map((lod) => lod.validation)) }));
    const metadataPath = `builds/${await sha256Bytes(metadata)}.json`;
    const familySource = build.sourceDocuments.find((document) => document.path === `source/families/${member.familyId}.forgeasset.json`);
    if (!familySource) throw new Error(`Missing exact source for ${member.id}.`);
    const familySourcePath = `source/families/${familySource.sha256}.json`;
    add(packagePath, packageBytes); add(metadataPath, metadata); add(familySourcePath, encoder.encode(familySource.canonicalJson));
    members.push({ memberId: member.id, familyId: member.familyId, candidateId: member.candidateId, selections: member.selections, targetProfile: member.targetProfile, quality: member.quality, packagePath, packageSha256, manifestSha256: binding.manifestChecksum, metadataPath, familySourcePath, build: buildReference(result.record, binding.manifestChecksum, binding.packageChecksum) });
    // Assembly must not silently correct contradictory native production evidence.
    const projected = members.at(-1)!.build;
    for (const key of Object.keys(projected) as Array<keyof CollectionBuildReference>) {
      if (binding[key] !== projected[key]) throw new Error('Native build evidence differs at ' + key + '.');
    }
  }
  const identity = {
    schemaVersion: '1.1' as const, format: 'asset-forge-collection' as const, collectionId: build.source.id,
    source: { path: 'source/collection.json', sha256: await sha256Bytes(sourceBytes), revisionPath: 'source/revision.json', revisionId: build.revision.revisionId, sourceRootHash: build.revision.sourceRootHash }, members,
    preview: { path: 'preview/collection.png', scope: previewScope, units: 'meters' as const }, guidancePath: 'IMPORT.md',
    entries: await Promise.all([...entries].sort(([a], [b]) => a.localeCompare(b)).map(async ([path, bytes]) => ({ path, sha256: await sha256Bytes(bytes), byteLength: bytes.length })))
  };
  const manifest: CollectionManifest = { ...identity, deliveryId: await canonicalJsonSha256(identity) };
  const zip = new JSZip();
  entries.set(MANIFEST_PATH, encoder.encode(canonicalJsonPretty(manifest)));
  for (const [path, bytes] of [...entries].sort(([a], [b]) => a.localeCompare(b))) zip.file(path, bytes, { date: new Date('2000-01-01T00:00:00Z'), createFolders: false });
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'STORE', platform: 'DOS' });
  await verifyCollectionArchive(bytes);
  return { bytes, sha256: await sha256Bytes(bytes), manifest };
}

export async function verifyCollectionArchive(bytes: Uint8Array): Promise<{ manifest: CollectionManifest; source: CollectionSource; payloads: Map<string, Uint8Array> }> {
  const physicalPaths = assertCollectionZipInventory(bytes);
  const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const read = async (path: string) => { const file = archive.file(path); if (!file) throw new Error(`Collection payload missing: ${path}`); return file.async('uint8array'); };
  const manifest: unknown = JSON.parse(decoder.decode(await read(MANIFEST_PATH)));
  assertManifest(manifest);
  const { deliveryId, ...identity } = manifest;
  if (await canonicalJsonSha256(identity) !== deliveryId) throw new Error('Collection delivery identity mismatch.');
  const paths = manifest.entries.map((entry) => entry.path);
  assertCaseInsensitiveUniquePaths([MANIFEST_PATH, ...paths]);
  if (canonicalJson([...physicalPaths].sort()) !== canonicalJson([MANIFEST_PATH, ...paths].sort())) throw new Error('Collection archive inventory differs from the exact manifest.');
  const payloads = new Map<string, Uint8Array>();
  for (const entry of manifest.entries) {
    const payload = await read(entry.path);
    if (payload.length !== entry.byteLength || await sha256Bytes(payload) !== entry.sha256) throw new Error(`Collection payload hash/length mismatch: ${entry.path}`);
    payloads.set(entry.path, payload);
  }
  const get = (path: string) => { const payload = payloads.get(path); if (!payload) throw new Error(`Undeclared collection reference: ${path}`); return payload; };
  const source: unknown = JSON.parse(decoder.decode(get(manifest.source.path)));
  assertCollectionSource(source);
  if (source.id !== manifest.collectionId || await sha256Bytes(get(manifest.source.path)) !== manifest.source.sha256 || source.members.length !== manifest.members.length) throw new Error('Collection source/member binding mismatch.');
  const revision = JSON.parse(decoder.decode(get(manifest.source.revisionPath))) as NativeRevisionRecord;
  const validation = validateNativeRevisionRecord(revision);
  if (!validation.accepted) throw new Error(validation.errors.join('; '));
  const { revisionId, identityCanonicalSha256, createdAt, ...revisionIdentity } = revision;
  void createdAt;
  if (revisionId !== manifest.source.revisionId || identityCanonicalSha256 !== revisionId || await canonicalJsonSha256(revisionIdentity) !== revisionId || revision.sourceRootHash !== manifest.source.sourceRootHash || await canonicalJsonSha256({ schemaVersion: revision.schemaVersion, canonicalization: 'asset-forge-canonical-json-v1', entries: revision.contentObjects }) !== revision.sourceRootHash) throw new Error('Collection revision identity mismatch.');
  if (!revision.contentObjects.some((entry) => entry.kind === 'collection' && entry.sourcePath === `source/collections/${source.id}.forgecollection.json` && entry.sha256 === manifest.source.sha256)) throw new Error('Revision does not bind the collection source.');
  const references = new Set([manifest.source.path, manifest.source.revisionPath, manifest.preview.path, manifest.guidancePath]);
  for (const [index, member] of manifest.members.entries()) {
    const selection = source.members[index]!;
    if (canonicalJson({ id: member.memberId, familyId: member.familyId, candidateId: member.candidateId, selections: member.selections, targetProfile: member.targetProfile, quality: member.quality }) !== canonicalJson({ id: selection.id, familyId: selection.familyId, candidateId: selection.candidateId, selections: selection.selections, targetProfile: selection.targetProfile, quality: selection.quality })) throw new Error('Exact collection member order/selection mismatch.');
    const familySource = JSON.parse(decoder.decode(get(member.familySourcePath))) as { family: FamilyRecord };
    const family = familySource.family;
    const candidate = family?.candidates.find((entry) => entry.id === member.candidateId);
    if (!candidate || family.id !== member.familyId || !revision.contentObjects.some((entry) => entry.kind === 'family' && entry.sourcePath === `source/families/${member.familyId}.forgeasset.json` && entry.sha256 === member.familySourcePath.split('/').at(-1)?.slice(0, -5))) throw new Error('Family source is not bound to the collection revision.');
    if (member.familySourcePath !== `source/families/${await sha256Bytes(get(member.familySourcePath))}.json`) throw new Error('Family source content address mismatch.');
    const packageBytes = get(member.packagePath);
    if (member.packagePath !== `families/${member.packageSha256}.forgepack.zip` || await sha256Bytes(packageBytes) !== member.packageSha256 || member.build.packageChecksum !== member.packageSha256) throw new Error('Family package identity mismatch.');
    assertCollectionZipInventory(packageBytes);
    if (member.metadataPath !== `builds/${await sha256Bytes(get(member.metadataPath))}.json`) throw new Error('Build metadata content address mismatch.');
    const result = await rehydrateCachedProductionBuild(packageBytes, get(member.metadataPath), family.spec, candidate);
    const familyArchive = await JSZip.loadAsync(packageBytes);
    const manifestBytes = await familyArchive.file('manifest.json')!.async('uint8array');
    const expectedBuild = buildReference(result.record, await sha256Bytes(manifestBytes), await sha256Bytes(packageBytes));
    if (canonicalJson(member.build) !== canonicalJson(expectedBuild)) throw new Error('Family build reference differs from reopened production evidence.');
    if (await sha256Bytes(manifestBytes) !== member.manifestSha256 || member.build.manifestChecksum !== member.manifestSha256 || member.build.buildId !== result.record.id || member.build.recipeChecksum !== result.record.manifest.recipeChecksum || member.build.target !== member.targetProfile || member.build.quality !== member.quality || member.build.technicalEligibility !== 'passed' || result.record.manifest.technicalEligibility !== 'passed' || result.record.manifest.packageDisposition !== 'ordinary-review' || result.record.manifest.familyId !== member.familyId || result.record.manifest.candidateId !== member.candidateId || result.record.targetProfile !== member.targetProfile || canonicalJson(result.record.manifest.variants.map((variant) => variant.selection)) !== canonicalJson(member.selections)) throw new Error('Family build binding mismatch.');
    references.add(member.packagePath); references.add(member.metadataPath); references.add(member.familySourcePath);
  }
  if (canonicalJson([...references].sort()) !== canonicalJson(paths.sort())) throw new Error('Unreferenced or missing collection payload.');
  await decodePngRgbaPortable(get(manifest.preview.path));
  get(manifest.guidancePath);
  return { manifest, source, payloads };
}
