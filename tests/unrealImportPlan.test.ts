import { beforeAll, describe, expect, it } from 'vitest';
import buildManifestV2Schema from '../schemas/asset-build-manifest-v2.schema.json';
import buildManifestV3Schema from '../schemas/asset-build-manifest-v3.schema.json';
import unrealPlanSchema from '../schemas/unreal-import-plan-v1.schema.json';
import unrealRequestSchema from '../schemas/unreal-adapter-request-v1.schema.json';
import unrealResultSchema from '../schemas/unreal-adapter-result-v1.schema.json';
import { generateLegacyCandidates } from '../src/core/candidates';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { sha256Hex, stableStringify } from '../src/core/hash';
import { compileProductionBuild, type ProductionBuildResult } from '../src/core/productionPack';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import { validateUnrealAdapterRequestJsonSchema, validateUnrealAdapterResultJsonSchema, validateUnrealImportPlanJsonSchema } from '../src/core/jsonSchemaContracts';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import {
  assertUnrealExecutionEnvironment,
  createUnrealFailureResult,
  createUnrealImportPlan,
  sourcePointToImportedMeshLocal,
  sourcePointToUnrealSemantic,
  sourceRotationToImportedMeshLocal,
  sourceRotationToUnrealSemantic,
  sourceTransformToImportedMeshLocal,
  sourceTransformToUnrealSemantic,
  sanitizeUnrealName,
  sanitizedUnrealEvidence,
  UNREAL_COORDINATE_SYSTEM,
  UNREAL_CONTRACT_PACKAGE_PATHS,
  UnrealPlanError,
  verifyExternalUnrealPlan,
  verifyUnrealAdapterRequestPlanBinding,
  verifyUnrealPlanIntegrity,
  verifyUnrealPlanPackageEntries,
  verifyUnrealReuseSnapshot,
  type UnrealVerificationSummary
} from '../src/core/unrealImportPlan';
import type { AssetBuildManifestV3, ProductionTextureRecord } from '../src/types';

let result: ProductionBuildResult;
let manifest: AssetBuildManifestV3;
let entries: Map<string, Uint8Array>;

const encode = (value: unknown) => new TextEncoder().encode(stableStringify(value, 2));

function classifyAsProductionWebGlFixture(value: AssetBuildManifestV3): void {
  value.renderEnvironment.provider = 'asset-forge-browser-evidence';
  value.renderEnvironment.runtime = 'Mozilla/5.0 Chrome/128.0.0.0 AssetForgeContractTest';
  value.familyReview.board.providerClassification = 'production-webgl';
  value.familyReview.board.renderEnvironment.provider = 'browser-family-board-webgl';
  value.familyReview.board.renderEnvironment.runtime = value.renderEnvironment.runtime;
}

function addContractEntries(target: Map<string, Uint8Array>): void {
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.manifestV2, encode(buildManifestV2Schema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.manifestV3, encode(buildManifestV3Schema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.plan, encode(unrealPlanSchema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.request, encode(unrealRequestSchema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.result, encode(unrealResultSchema));
}

function refreshManifestEntry(value: AssetBuildManifestV3, target = entries): void {
  target.set('manifest.json', encode(value));
}

beforeAll(async () => {
  const spec = createFamilySpecFromDescription('Grounded Unreal realtime production axe acceptance', 'single-bit-utility-axe');
  const candidate = generateLegacyCandidates(spec)[0]!;
  const provider = new DeterministicTestEvidenceProvider();
  try {
    result = await compileProductionBuild(
      spec,
      candidate,
      [{ selection: productionSelectionForRepresentative('axe', 'forged-iron-used') }],
      'unreal-realtime',
      provider,
      new DeterministicTestFamilyBoardRenderer()
    );
  } finally {
    provider.dispose();
  }
  manifest = structuredClone(result.record.manifest);
  classifyAsProductionWebGlFixture(manifest);
  entries = new Map<string, Uint8Array>();
  for (const material of result.materials) for (const texture of material.textures) entries.set(texture.record.path, texture.bytes);
  for (const variant of result.variants) for (const lod of variant.lods) entries.set(lod.manifest.path, new Uint8Array(lod.buffer));
  entries.set('recipe.json', encode({ spec, selectedCandidate: candidate }));
  addContractEntries(entries);
  refreshManifestEntry(manifest);
}, 120_000);

function cloneManifest(): AssetBuildManifestV3 {
  return structuredClone(manifest);
}

function exactSnapshot(): UnrealVerificationSummary {
  return {
    importedSources: [{
      assetClass: 'StaticMesh', assetPath: '/Game/Root/Sources/A', sourcePackagePath: 'models/a.glb', sourceChecksum: 'a'.repeat(64),
      packageFileSha256: 'b'.repeat(64), geometryFingerprint: 'c'.repeat(64),
      metadata: { familyId: 'f', familySlug: 'family', buildId: 'build', variantKey: 'variant', assetState: 'complete', lodLevel: 0, packageChecksum: 'a'.repeat(64) }
    }],
    nativeMeshes: [{
      assetPath: '/Game/Root/Meshes/SM_A', assetClass: 'StaticMesh', identityMetadata: '{}', packageFileSha256: 'b'.repeat(64),
      lods: [{ level: 0, triangleCount: 100, vertexCount: 60, geometryFingerprint: 'f'.repeat(64), screenSize: 1, boundsMinCm: { x: 0, y: 0, z: 0 }, boundsMaxCm: { x: 1, y: 1, z: 1 } }],
      materialSlots: ['/Game/Root/Materials/MI_A'],
      sockets: [{ name: 'grip-primary', managementTag: 'AssetForgeManagedV1', transform: { locationCm: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } } }],
      collision: [{ name: 'head', type: 'box', centerCm: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, dimensionsCm: { x: 1, y: 1, z: 1 } }]
    }],
    materials: [{ assetPath: '/Game/Root/Materials/MI_A', assetClass: 'MaterialInstanceConstant', identityMetadata: '{}', packageFileSha256: 'b'.repeat(64), parentMaterial: '/Game/Root/Materials/M_A', parentIdentityMetadata: '{}', parentPackageFileSha256: 'b'.repeat(64), sourceMaterial: '/Game/Root/Sources/M_A', graphExpressionCount: 4, textureBindings: [{ channel: 'base-color', assetPath: '/Game/Root/T_A', samplerType: 'color' }], emissiveConnected: false, emissiveOutput: 0 }],
    textures: [{ assetPath: '/Game/Root/T_A', assetClass: 'Texture2D', identityMetadata: '{}', packageFileSha256: 'b'.repeat(64), sourceMaterial: '/Game/Root/Sources/M_A', textureSetId: 'mat-a', channel: 'base-color', width: 1024, height: 1024, srgb: true, compression: 'default', greenChannel: 'unchanged', adjustBrightness: 1 }],
    assemblies: [{
      rootId: 'AF_Root', rootActorLabel: 'AF_Root', rootActorClass: 'StaticMeshActor', level: '/Game/Maps/Fixture',
      rootTransform: { locationCm: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: -0.707107, w: 0.707107 }, scale: { x: 1, y: 1, z: 1 } },
      rootMeshPath: '/Game/Root/Meshes/SM_A', identityTag: '{}', childPolicy: 'attach-keep-relative-destroy-children-before-root',
      meshLocalTransformDisposition: 'baked-into-imported-mesh', rootSemanticCorrection: structuredClone(UNREAL_COORDINATE_SYSTEM.importedMeshToSemanticRootCorrection),
      finalSemanticForwardVector: { x: 1, y: 0, z: 0 }, finalSemanticUpVector: { x: 0, y: 0, z: 1 }, finalSemanticLeftVector: { x: 0, y: -1, z: 0 },
      actualSemanticForwardVector: { x: 1, y: 0, z: 0 }, actualSemanticUpVector: { x: 0, y: 0, z: 1 }, actualSemanticLeftVector: { x: 0, y: -1, z: 0 },
      sourceAggregateBounds: { minimum: { x: 0, y: 0, z: 0 }, maximum: { x: 0.01, y: 0.01, z: 0.01 } },
      expectedImportedMeshAggregateBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } }, actualImportedMeshAggregateBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } },
      expectedSemanticWorldAggregateBounds: { minimumCm: { x: 0, y: -1, z: 0 }, maximumCm: { x: 1, y: 0, z: 1 } }, actualSemanticWorldAggregateBounds: { minimumCm: { x: 0, y: -1, z: 0 }, maximumCm: { x: 1, y: 0, z: 1 } },
      sourceParts: [{ partName: 'A', sourceCenterMeters: { x: 0.005, y: 0.005, z: 0.005 }, sourceExtentsMeters: { x: 0.005, y: 0.005, z: 0.005 }, expectedImportedMeshCenterCm: { x: 0.5, y: 0.5, z: 0.5 }, expectedImportedMeshExtentsCm: { x: 0.5, y: 0.5, z: 0.5 }, expectedSemanticWorldCenterCm: { x: 0.5, y: -0.5, z: 0.5 }, expectedSemanticWorldExtentsCm: { x: 0.5, y: 0.5, z: 0.5 } }],
      nativeParts: [{ partName: 'A', meshBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } }, actorLocalTransform: { locationCm: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }, importedMeshCenterCm: { x: 0.5, y: 0.5, z: 0.5 }, importedMeshExtentsCm: { x: 0.5, y: 0.5, z: 0.5 }, semanticWorldCenterCm: { x: 0.5, y: -0.5, z: 0.5 }, semanticWorldExtentsCm: { x: 0.5, y: 0.5, z: 0.5 } }], sourceToNativeToleranceCm: 0.1, directionalWitnessResult: 'matched', dispositionResult: 'matched', children: []
    }],
    extraManagedAssets: [], extraManagedActors: [], lodFallbacks: []
  };
}

describe('Unreal import plan v1.2', () => {
  it('has a versioned deterministic schema and stable destination root', async () => {
    const first = await createUnrealImportPlan(manifest, entries);
    const secondManifest = cloneManifest();
    const secondEntries = new Map(entries); refreshManifestEntry(secondManifest, secondEntries);
    const second = await createUnrealImportPlan(secondManifest, secondEntries);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ schemaVersion: '1.2.0', adapterVersion: '1.2.0', engineProfile: '5.3', conflictPolicy: 'verified-reuse' });
    expect(first.destinationRoot).toBe(`/Game/AssetForgeImports/${sanitizeUnrealName(manifest.familySlug)}/${sanitizeUnrealName(manifest.buildId)}`);
    expect(first.execution.orderedStages).toEqual(['validate', 'lod-sources', 'native-assets', 'textures', 'materials', 'sockets', 'collision', 'placement', 'save', 'inspect']);
  });

  it('validates the strict plan, request, and structured result schemas', async () => {
    const plan = await createUnrealImportPlan(manifest, entries);
    expect(validateUnrealImportPlanJsonSchema(plan)).toEqual({ valid: true, issues: [] });
    expect(validateUnrealAdapterRequestJsonSchema({
      schemaVersion: '1.2.0', requestSchema: 'asset-forge.unreal-request/1.2.0', mode: 'full', packagePath: 'fixture.forgepack.zip',
      packageSha256: 'a'.repeat(64), planPath: 'adapters/unreal/import-plan.json', planChecksum: plan.integrity.planChecksum,
      externalSourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
      expectedFixtureProject: 'AssetForgeIssue3', conflictPolicy: 'verified-reuse'
    })).toEqual({ valid: true, issues: [] });
    const failure = createUnrealFailureResult('validate', new UnrealPlanError('INJECTED', 'injected'), [], [], {
      packageSha256: 'a'.repeat(64), manifestChecksum: plan.source.manifestChecksum, planChecksum: plan.integrity.planChecksum,
      sourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
      engine: { version: '5.3.2', build: '5.3.2', compatibleBuild: '5.3.0', branch: '++UE5+Release-5.3' },
      fixture: { expectedProject: 'AssetForgeIssue3', actualProject: 'AssetForgeIssue3', matched: true }, mode: 'full'
    });
    expect(validateUnrealAdapterResultJsonSchema(failure)).toEqual({ valid: true, issues: [] });
  });

  it('maps one attached assembly, part-local transforms, and ordered native LOD sources', async () => {
    const asset = (await createUnrealImportPlan(manifest, entries)).assets[0]!;
    expect(asset).toMatchObject({ variantKey: 'forged-iron-used', assetState: 'complete', nativeRepresentation: 'attached-actor-assembly' });
    expect(asset.parts.filter((part) => part.relationship === 'root')).toHaveLength(1);
    expect(asset.parts.filter((part) => part.relationship === 'child').every((part) => part.parentActorLabel === asset.assemblyRoot.actorLabel)).toBe(true);
    expect(asset.parts.every((part) => part.lodSources.map((lod) => lod.level).join(',') === '0,1,2')).toBe(true);
    expect(asset.parts.every((part) => part.transformDisposition === 'baked-into-imported-mesh')).toBe(true);
    expect(asset.parts.every((part) => part.actorLocalTransform.locationCm.x === 0 && part.actorLocalTransform.locationCm.y === 0 && part.actorLocalTransform.locationCm.z === 0)).toBe(true);
    expect(asset.parts.every((part) => part.transformChecksum === part.lodSources[0]!.sourceTransformChecksum)).toBe(true);
    expect(asset.parts.every((part) => part.lodSources.every((source) => source.sourceNodeTransform.matrix.length === 16 && source.sourceWorldTransform.matrix.length === 16))).toBe(true);
    expect(asset.assemblyValidation).toMatchObject({ meshLocalTransformDisposition: 'baked-into-imported-mesh', sourceToNativeToleranceCm: 0.1 });
    expect(asset.assemblyValidation.parts.map((part) => part.partName)).toEqual(asset.parts.map((part) => part.name));
    expect(asset.lods.map((lod) => lod.level)).toEqual([0, 1, 2]);
  });

  it('verifies every schema, GLB, and texture checksum before Unreal changes', async () => {
    const plan = await createUnrealImportPlan(manifest, entries);
    await expect(verifyUnrealPlanPackageEntries(plan, entries)).resolves.toBeUndefined();
    const changed = new Map(entries); changed.set(plan.assets[0]!.lods[0]!.packagePath, new Uint8Array([1, 2, 3]));
    await expect(verifyUnrealPlanPackageEntries(plan, changed)).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
    const missing = new Map(entries); missing.delete(UNREAL_CONTRACT_PACKAGE_PATHS.result);
    await expect(verifyUnrealPlanPackageEntries(plan, missing)).rejects.toMatchObject({ code: 'MISSING_PACKAGE_ENTRY' });
  });

  it('binds any external plan byte-for-byte and rejects commandlet execution', async () => {
    const plan = await createUnrealImportPlan(manifest, entries);
    const packaged = new TextEncoder().encode(JSON.stringify(plan));
    await expect(verifyExternalUnrealPlan(packaged, packaged.slice())).resolves.toEqual(plan);
    const tampered = packaged.slice(); tampered[tampered.length - 2] ^= 1;
    await expect(verifyExternalUnrealPlan(packaged, tampered)).rejects.toMatchObject({ code: 'EXTERNAL_PLAN_MISMATCH' });
    expect(() => assertUnrealExecutionEnvironment('UnrealEditor.exe Fixture.uproject')).not.toThrow();
    expect(() => assertUnrealExecutionEnvironment('UnrealEditor-Cmd.exe Fixture.uproject -run=pythonscript -unattended')).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_EXECUTION_ENVIRONMENT' }));
  });

  it('requires the packaged plan checksum with or without an external plan path', async () => {
    const plan = await createUnrealImportPlan(manifest, entries);
    const packaged = new TextEncoder().encode(stableStringify(plan, 2));
    const request = {
      schemaVersion: '1.2.0', requestSchema: 'asset-forge.unreal-request/1.2.0', mode: 'full', packagePath: 'fixture.forgepack.zip',
      packageSha256: 'a'.repeat(64), planChecksum: plan.integrity.planChecksum,
      externalSourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
      expectedFixtureProject: 'AssetForgeIssue3', conflictPolicy: 'verified-reuse'
    } as const;
    await expect(verifyUnrealAdapterRequestPlanBinding(request, packaged)).resolves.toMatchObject({ plan: { integrity: { planChecksum: plan.integrity.planChecksum } } });
    await expect(verifyUnrealAdapterRequestPlanBinding({ ...request, planChecksum: 'f'.repeat(64) }, packaged)).rejects.toMatchObject({ code: 'PLAN_CHECKSUM_MISMATCH' });
    const externalRequest = { ...request, planPath: 'adapters/unreal/import-plan.json' };
    await expect(verifyUnrealAdapterRequestPlanBinding(externalRequest, packaged, packaged.slice())).resolves.toBeDefined();
    const changedExternal = packaged.slice(); changedExternal[changedExternal.length - 2] ^= 1;
    await expect(verifyUnrealAdapterRequestPlanBinding(externalRequest, packaged, changedExternal)).rejects.toMatchObject({ code: 'EXTERNAL_PLAN_MISMATCH' });
    const changedPackaged = packaged.slice(); changedPackaged[changedPackaged.length - 2] ^= 1;
    await expect(verifyUnrealAdapterRequestPlanBinding(request, changedPackaged)).rejects.toMatchObject({ code: 'INVALID_PLAN_JSON' });
  });

  it('compares complete desired state without mutating either snapshot', () => {
    const expected = exactSnapshot();
    expect(verifyUnrealReuseSnapshot(expected, structuredClone(expected))).toBe('verified-reuse');
    const mutations: Array<(value: UnrealVerificationSummary) => void> = [
      (value) => { value.nativeMeshes[0]!.lods[0]!.vertexCount += 1; },
      (value) => { value.materials[0]!.parentMaterial = '/Game/Wrong'; },
      (value) => { value.textures[0]!.srgb = false; },
      (value) => { value.nativeMeshes[0]!.sockets[0]!.transform.rotation.z = 0.1; },
      (value) => { value.nativeMeshes[0]!.collision[0]!.dimensionsCm.x = 2; },
      (value) => { value.assemblies[0]!.rootTransform.locationCm.x = 1; },
      (value) => { value.extraManagedActors.push('AF_Extra'); }
    ];
    for (const mutate of mutations) {
      const actual = structuredClone(expected); mutate(actual); const before = structuredClone(actual);
      expect(() => verifyUnrealReuseSnapshot(expected, actual)).toThrowError(expect.objectContaining({ code: 'PREEXISTING_ASSET_CONFLICT' }));
      expect(actual).toEqual(before);
    }
  });

  it('rejects unsafe paths, reserved names, and duplicate destinations', async () => {
    const traversal = cloneManifest(); traversal.variants[0]!.lods[0]!.path = '../escape.glb'; refreshManifestEntry(traversal);
    await expect(createUnrealImportPlan(traversal, entries)).rejects.toMatchObject({ code: 'INVALID_MANIFEST_SCHEMA' });
    const absolute = cloneManifest(); absolute.materials[0]!.channels[0]!.path = 'C:\\private\\texture.png'; refreshManifestEntry(absolute);
    await expect(createUnrealImportPlan(absolute, entries)).rejects.toMatchObject({ code: 'INVALID_MANIFEST_SCHEMA' });
    const reserved = cloneManifest(); reserved.familySlug = 'engine'; refreshManifestEntry(reserved);
    await expect(createUnrealImportPlan(reserved, entries)).rejects.toMatchObject({ code: 'RESERVED_UNREAL_NAME' });
    const duplicate = cloneManifest(); duplicate.variants.push(structuredClone(duplicate.variants[0]!));
    const duplicateEntries = new Map(entries); refreshManifestEntry(duplicate, duplicateEntries);
    await expect(createUnrealImportPlan(duplicate, duplicateEntries)).rejects.toMatchObject({ code: 'DUPLICATE_DESTINATION' });
    refreshManifestEntry(manifest);
  });

  it('maps PBR color, packed masks, and OpenGL normal semantics explicitly', async () => {
    const channels = (await createUnrealImportPlan(manifest, entries)).materials.flatMap((material) => material.channels);
    expect(channels.find((channel) => channel.canonicalChannel === 'base-color')).toMatchObject({ srgb: true, compression: 'default', samplerType: 'color' });
    expect(channels.find((channel) => channel.canonicalChannel === 'normal')).toMatchObject({ srgb: false, compression: 'normal-map', samplerType: 'normal', greenChannel: 'flip-for-directx' });
    expect(channels.find((channel) => channel.canonicalChannel === 'ambient-occlusion')).toMatchObject({ srgb: false, compression: 'masks', samplerType: 'masks' });
    expect(channels.find((channel) => channel.canonicalChannel === 'metallic-roughness')).toMatchObject({ srgb: false, compression: 'masks', samplerType: 'masks' });
    expect(channels.find((channel) => channel.canonicalChannel === 'metallic-roughness')).toMatchObject({ srgb: false, compression: 'masks', packedChannels: { red: 'unused', green: 'roughness', blue: 'metallic' } });
    expect(channels.every((channel) => channel.importedAssetNameCandidates.includes(`${channel.materialInstanceId}_${channel.canonicalChannel}`))).toBe(true);
  });

  it('maps Beacon emissive to a required nonzero native output', async () => {
    const beacon = cloneManifest();
    const source = beacon.materials[0]!.channels[0]!;
    const bytes = new Uint8Array([1]);
    beacon.materials[0]!.channels.push({ ...source, channel: 'emissive', path: 'textures/beacon/emissive.png', checksum: await sha256Hex(bytes) } as ProductionTextureRecord);
    const beaconEntries = new Map(entries); beaconEntries.set('textures/beacon/emissive.png', bytes); refreshManifestEntry(beacon, beaconEntries);
    const material = (await createUnrealImportPlan(beacon, beaconEntries)).materials[0]!;
    expect(material.emissive).toEqual({ enabled: true, outputMultiplier: 1, sourceMaterialProperty: 'emissive' });
    expect(material.channels.find((channel) => channel.canonicalChannel === 'emissive')).toMatchObject({ nativeRequired: true, srgb: true, samplerType: 'color' });
  });

  it('separates imported-mesh and final Unreal semantic coordinate conversions', () => {
    expect(sourcePointToImportedMeshLocal({ x: 1, y: 2, z: 3 })).toEqual({ x: 100, y: 300, z: 200 });
    expect(sourcePointToUnrealSemantic({ x: 1, y: 2, z: 3 })).toEqual({ x: 300, y: -100, z: 200 });
    expect(sourcePointToUnrealSemantic({ x: 0, y: 0, z: 0 })).toEqual({ x: 0, y: 0, z: 0 });
    expect(sourcePointToUnrealSemantic({ x: 0, y: 1, z: 0 })).toEqual({ x: 0, y: 0, z: 100 });
    expect(sourcePointToUnrealSemantic({ x: 0, y: 0, z: 1 })).toEqual({ x: 100, y: 0, z: 0 });
    expect(sourcePointToUnrealSemantic({ x: 1, y: 0, z: 0 })).toEqual({ x: 0, y: -100, z: 0 });
    expect(sourcePointToUnrealSemantic({ x: -1, y: 0, z: 0 })).toEqual({ x: 0, y: 100, z: 0 });
    const source = { position: { x: 1, y: 2, z: 3 }, rotation: { x: 0.1, y: 0.2, z: 0.3, w: 0.4 }, scale: { x: 4, y: 5, z: 6 } };
    expect(sourceTransformToImportedMeshLocal(source)).toEqual({
      locationCm: { x: 100, y: 300, z: 200 }, rotation: { x: -0.182574, y: -0.547723, z: -0.365148, w: 0.730296 }, scale: { x: 4, y: 6, z: 5 }
    });
    expect(sourceTransformToUnrealSemantic(source)).toEqual({
      locationCm: { x: 300, y: -100, z: 200 }, rotation: { x: -0.547723, y: 0.182574, z: -0.365148, w: 0.730296 }, scale: { x: 6, y: 4, z: 5 }
    });
    expect(sourceRotationToImportedMeshLocal({ x: 0, y: 0, z: 0, w: 1 })).toEqual({ x: 0, y: 0, z: 0, w: 1 });
    expect(sourceRotationToUnrealSemantic({ x: 0, y: 0, z: 0, w: -1 })).toEqual({ x: 0, y: 0, z: 0, w: 1 });
    const half = Math.SQRT1_2;
    expect(sourceRotationToUnrealSemantic({ x: half, y: 0, z: 0, w: half })).toEqual({ x: 0, y: 0.707107, z: 0, w: 0.707106 });
    expect(sourceRotationToUnrealSemantic({ x: 0, y: half, z: 0, w: half })).toEqual({ x: 0, y: 0, z: -0.707107, w: 0.707106 });
    expect(sourceRotationToUnrealSemantic({ x: 0, y: 0, z: half, w: half })).toEqual({ x: -0.707107, y: 0, z: 0, w: 0.707106 });
  });

  it('translates complete socket and compound-collider contracts', async () => {
    const plan = await createUnrealImportPlan(manifest, entries);
    const source = manifest.variants[0]!.lods[0]!.identity;
    expect(plan.assets[0]!.sockets.map((socket) => socket.name)).toEqual(source.sockets.map((socket) => socket.name));
    expect(plan.assets[0]!.colliders.map((collider) => collider.name)).toEqual(source.colliders.map((collider) => collider.name));
    expect(plan.assets[0]!.colliders.every((collider) => ['box', 'capsule', 'cylinder'].includes(collider.shape))).toBe(true);
  });

  it('rejects non-production evidence, unsupported capabilities, targets, and state/LOD relationships', async () => {
    const testProvider = cloneManifest();
    testProvider.renderEnvironment.provider = 'deterministic-test-evidence'; testProvider.renderEnvironment.runtime = 'node-vitest-fixture'; refreshManifestEntry(testProvider);
    await expect(createUnrealImportPlan(testProvider, entries)).rejects.toMatchObject({ code: 'NON_PRODUCTION_EVIDENCE' });
    refreshManifestEntry(manifest);
    await expect(createUnrealImportPlan(manifest, entries, { capabilities: ['gltf-interchange'] })).rejects.toMatchObject({ code: 'UNSUPPORTED_UNREAL_CAPABILITY' });
    const target = cloneManifest(); target.targetProfile = 'unity-hdrp-realtime'; refreshManifestEntry(target);
    await expect(createUnrealImportPlan(target, entries)).rejects.toMatchObject({ code: 'UNSUPPORTED_TARGET_PROFILE' });
    const lod = cloneManifest(); lod.variants[0]!.lods[1]!.level = 2; refreshManifestEntry(lod);
    await expect(createUnrealImportPlan(lod, entries)).rejects.toMatchObject({ code: 'INVALID_MANIFEST_SCHEMA' });
    const state = cloneManifest(); state.variants[0]!.assetState = 'damaged'; refreshManifestEntry(state);
    await expect(createUnrealImportPlan(state, entries)).rejects.toMatchObject({ code: 'INVALID_STATE_RELATIONSHIP' });
    refreshManifestEntry(manifest);
  });

  it('makes repeated plans deterministic and conflicts explicit', async () => {
    const plan = await createUnrealImportPlan(manifest, entries);
    const source = plan.assets[0]!.lods[0]!;
    await expect(createUnrealImportPlan(manifest, entries, { conflictPolicy: 'verified-reuse', existingAssets: new Map([[source.importDestination, source.checksum]]) })).resolves.toBeDefined();
    await expect(createUnrealImportPlan(manifest, entries, { conflictPolicy: 'verified-reuse', existingAssets: new Map([[source.importDestination, '0'.repeat(64)]]) })).rejects.toMatchObject({ code: 'PREEXISTING_ASSET_CONFLICT' });
  });

  it('rejects recomputed coordinate and semantic-bound attacks after rebinding the request checksum', async () => {
    const original = await createUnrealImportPlan(manifest, entries);
    const attacks: Array<(plan: typeof original) => void> = [
      (plan) => { plan.coordinateSystem.importedMeshLocal.basisMatrix[0] = 0; },
      (plan) => { plan.coordinateSystem.importedMeshToSemanticRootCorrection.matrix[0] = 1; },
      (plan) => { plan.coordinateSystem.netSourceToTarget.basisMatrix[0] = 1; },
      (plan) => { plan.assets[0]!.assemblyRoot.finalSemanticForwardVector = { x: 0, y: 1, z: 0 }; },
      (plan) => { plan.assets[0]!.assemblyRoot.rootSemanticCorrection.rotation = { x: 0, y: 0, z: 0.707107, w: 0.707107 }; },
      (plan) => { plan.assets[0]!.assemblyRoot.placementTransform.rotation = { x: 0, y: 0, z: 0, w: 1 }; },
      (plan) => { plan.assets[0]!.parts[0]!.expectedSemanticWorldBounds.maximumCm.x += 1; }
    ];
    for (const attack of attacks) {
      const plan = structuredClone(original);
      attack(plan);
      plan.integrity.planChecksum = '';
      plan.integrity.planChecksum = await sha256Hex(stableStringify(plan));
      await expect(verifyUnrealPlanIntegrity(plan)).rejects.toBeInstanceOf(UnrealPlanError);
      const request = {
        schemaVersion: '1.2.0', requestSchema: 'asset-forge.unreal-request/1.2.0', mode: 'full', packagePath: 'fixture.forgepack.zip',
        packageSha256: 'a'.repeat(64), planChecksum: plan.integrity.planChecksum,
        externalSourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
        expectedFixtureProject: 'AssetForgeIssue3', conflictPolicy: 'verified-reuse'
      };
      await expect(verifyUnrealAdapterRequestPlanBinding(request, encode(plan))).rejects.toBeInstanceOf(UnrealPlanError);
    }
  });

  it('returns strict structured failure and unsupported-execution records', () => {
    const failure = createUnrealFailureResult('native-assets', new UnrealPlanError('INJECTED', 'injected'), ['validate', 'textures'], ['/Game/Temporary']);
    expect(failure).toMatchObject({ status: 'failed', disposition: 'partial-failure', rollback: { required: true, recoverableAssets: ['/Game/Temporary'], performed: false }, errors: [{ code: 'INJECTED', operation: 'native-assets', message: 'injected' }] });
    const unsupported = createUnrealFailureResult('adapter', new UnrealPlanError('UNSUPPORTED_EXECUTION_ENVIRONMENT', 'commandlet rejected'));
    expect(unsupported).toMatchObject({ status: 'failed', disposition: 'unsupported-execution', writeOperationCount: 0, saveOperationCount: 0 });
    expect(validateUnrealAdapterResultJsonSchema(unsupported)).toEqual({ valid: true, issues: [] });
  });

  it('sanitizes durable evidence and leaks no local or production-project path', () => {
    const evidence = sanitizedUnrealEvidence({ source: 'C:\\Samples\\Demo\\fixture\\lod0.glb', project: '\\\\server\\private-consumer-project\\Content' });
    expect(evidence).not.toMatch(/[A-Za-z]:[\\/]|private-consumer-project|\\\\server/i);
    expect(evidence).toContain('<local-path>');
  });
});
