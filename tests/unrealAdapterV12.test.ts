import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import buildManifestV2Schema from '../schemas/asset-build-manifest-v2.schema.json';
import buildManifestV3Schema from '../schemas/asset-build-manifest-v3.schema.json';
import unrealPlanSchema from '../schemas/unreal-import-plan-v1.schema.json';
import unrealRequestSchema from '../schemas/unreal-adapter-request-v1.schema.json';
import unrealResultSchema from '../schemas/unreal-adapter-result-v1.schema.json';
import { generateLegacyCandidates } from '../src/core/candidates';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { stableStringify } from '../src/core/hash';
import { validateUnrealAdapterRequestJsonSchema, validateUnrealAdapterResultJsonSchema } from '../src/core/jsonSchemaContracts';
import { compileProductionBuild } from '../src/core/productionPack';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import {
  createUnrealFailureResult,
  createUnrealImportPlan,
  sanitizedUnrealEvidence,
  UNREAL_CONTRACT_PACKAGE_PATHS,
  UnrealPlanError,
  verifyUnrealAdapterResult,
  verifyUnrealPlanIntegrity,
  type UnrealAdapterResult,
  type UnrealImportPlan
} from '../src/core/unrealImportPlan';
import type { AssetBuildManifestV3 } from '../src/types';

const encode = (value: unknown) => new TextEncoder().encode(stableStringify(value, 2));
const stages = ['validate', 'lod-sources', 'native-assets', 'textures', 'materials', 'sockets', 'collision', 'placement', 'save', 'inspect'];
const unrealImporterSource = readFileSync(new URL('../adapters/unreal/asset_forge_importer.py', import.meta.url), 'utf8');
const unrealInspectionSource = readFileSync(new URL('../adapters/unreal/asset_forge_inspection.py', import.meta.url), 'utf8');
const nativeScenarioSource = readFileSync(new URL('../adapters/unreal/fixture/native_scenario.py', import.meta.url), 'utf8');
const materialGraphProbeSource = readFileSync(new URL('../adapters/unreal/fixture/material_graph_probe.py', import.meta.url), 'utf8');
const familySequenceSource = readFileSync(new URL('../adapters/unreal/fixture/family_sequence.py', import.meta.url), 'utf8');
const pieProbeSource = readFileSync(new URL('../adapters/unreal/fixture/pie_probe.py', import.meta.url), 'utf8');
const nativeSuite = JSON.parse(readFileSync(new URL('../adapters/unreal/fixture/native-suite.json', import.meta.url), 'utf8')) as { schemaVersion: string; runId: string; scenarios: string[] };
const focusedTransformSuite = JSON.parse(readFileSync(new URL('../adapters/unreal/fixture/focused-transform-suite.json', import.meta.url), 'utf8')) as { schemaVersion: string; runId: string; scenarios: string[] };
let plan: UnrealImportPlan;

function looseObjectPaths(value: unknown, path = '$'): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((item, index) => looseObjectPaths(item, `${path}/${index}`));
  const record = value as Record<string, unknown>;
  const own = record.type === 'object' && record.additionalProperties !== false ? [path] : [];
  return own.concat(Object.entries(record).flatMap(([key, item]) => looseObjectPaths(item, `${path}/${key}`)));
}

function successfulReuse(): UnrealAdapterResult {
  const result = createUnrealFailureResult('validate', new UnrealPlanError('FIXTURE_FAILURE', 'fixture'));
  const checksum = 'a'.repeat(64);
  const buildId = `build_${'d'.repeat(20)}`;
  const root = `/Game/AssetForgeImports/family/${buildId}`;
  const transform = { locationCm: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } };
  const rootTransform = { ...structuredClone(transform), rotation: { x: 0, y: 0, z: -0.707107, w: 0.707107 } };
  const rootSemanticCorrection = { matrixLayout: 'row-major' as const, matrix: [0, 1, 0, -1, 0, 0, 0, 0, 1] as [number, number, number, number, number, number, number, number, number], rotation: rootTransform.rotation, checksum: '439401e9cb1723f2d73636b524397ad305d68ff0ffb0bf957c20966023e3fd36' };
  const textureChannels = ['base-color', 'normal', 'ambient-occlusion', 'metallic-roughness'] as const;
  result.status = 'succeeded';
  result.disposition = 'verified-reuse';
  result.identity = {
    packageSha256: checksum,
    planChecksum: checksum,
    manifestChecksum: checksum,
    recipeFileChecksum: checksum,
    recipeChecksum: checksum,
    familyId: 'family',
    familySlug: 'family',
    buildId,
    targetProfile: 'unreal-realtime',
    conflictPolicy: 'verified-reuse',
    destinationRoot: root,
    sourceAttestation: {
      verificationScope: 'external',
      externalSourceCommitAttestation: 'b'.repeat(40),
      externalSourceTreeAttestation: 'c'.repeat(40)
    },
    engine: { version: '5.3.2', build: '5.3.2-29314046+++UE5+Release-5.3', compatibleBuild: '5.3.0', branch: 'UE5+Release-5.3' },
    fixture: { expectedProject: 'AFFixture3', actualProject: 'AFFixture3', matched: true },
    plugins: [
      { name: 'InterchangeEditor', enabled: true, required: true },
      { name: 'PythonScriptPlugin', enabled: true, required: true },
      { name: 'EditorScriptingUtilities', enabled: true, required: true }
    ],
    mode: 'full'
  };
  result.timestamps = { startedAt: '2026-09-01T00:00:00.000Z', completedAt: '2026-09-01T00:01:00.000Z' };
  result.completedStages = [...stages];
  result.rootAssemblies = ['AF_Family_Build_Variant'];
  result.rollback = { required: false, recoverableAssets: [], performed: false, operations: [] };
  result.verification = {
    importedSources: [{
      assetClass: 'StaticMesh', assetPath: `${root}/Sources/LOD0/source`, sourcePackagePath: 'models/fixture.glb', sourceChecksum: checksum,
      packageFileSha256: checksum, geometryFingerprint: checksum,
      metadata: { familyId: 'family', buildId, variantKey: 'variant', assetState: 'complete', lodLevel: 0, packageSha256: checksum, planChecksum: checksum }
    }],
    nativeMeshes: [{
      assetPath: `${root}/Meshes/SM_part`, assetClass: 'StaticMesh', identityMetadata: 'identity', packageFileSha256: checksum,
      lods: [0, 1, 2].map((level) => ({ level, triangleCount: 1, vertexCount: 3, geometryFingerprint: checksum, screenSize: [1, 0.5, 0.2][level]!, boundsMinCm: { x: 0, y: 0, z: 0 }, boundsMaxCm: { x: 1, y: 1, z: 1 } })),
      materialSlots: [`${root}/Materials/MI_material`], sockets: [], collision: []
    }],
    materials: [{
      assetPath: `${root}/Materials/MI_material`, assetClass: 'MaterialInstanceConstant', identityMetadata: 'identity', packageFileSha256: checksum,
      parentMaterial: `${root}/Materials/M_material`, parentIdentityMetadata: 'parent-identity', parentPackageFileSha256: checksum,
      sourceMaterial: `${root}/Sources/LOD0/material`, graphExpressionCount: 4,
      textureBindings: textureChannels.map((channel) => ({
        channel,
        assetPath: `${root}/Textures/T_${channel.replaceAll('-', '_')}`,
        samplerType: channel === 'base-color' ? 'color' : channel === 'normal' ? 'normal' : 'masks'
      })),
      emissiveConnected: false, emissiveOutput: 0
    }],
    textures: textureChannels.map((channel) => ({
      assetPath: `${root}/Textures/T_${channel.replaceAll('-', '_')}`, assetClass: 'Texture2D', identityMetadata: 'identity', packageFileSha256: checksum,
      sourceMaterial: `${root}/Sources/LOD0/material`, textureSetId: 'material', channel, width: 64, height: 64,
      srgb: channel === 'base-color', compression: channel === 'normal' ? 'normal-map' : channel === 'base-color' ? 'default' : 'masks', greenChannel: channel === 'normal' ? 'flip-for-directx' : 'unchanged', adjustBrightness: 1
    })),
    assemblies: [{
      rootId: 'AF_Family_Build_Variant_Root', rootActorLabel: 'AF_Family_Build_Variant', rootActorClass: 'StaticMeshActor', level: '/Game/AssetForgeAcceptance',
      rootTransform, rootMeshPath: `${root}/Meshes/SM_part`, identityTag: 'identity', childPolicy: 'attach-keep-relative-destroy-children-before-root',
      meshLocalTransformDisposition: 'baked-into-imported-mesh', rootSemanticCorrection,
      finalSemanticForwardVector: { x: 1, y: 0, z: 0 }, finalSemanticUpVector: { x: 0, y: 0, z: 1 }, finalSemanticLeftVector: { x: 0, y: -1, z: 0 },
      actualSemanticForwardVector: { x: 1, y: 0, z: 0 }, actualSemanticUpVector: { x: 0, y: 0, z: 1 }, actualSemanticLeftVector: { x: 0, y: -1, z: 0 },
      sourceAggregateBounds: { minimum: { x: 0, y: 0, z: 0 }, maximum: { x: 0.01, y: 0.01, z: 0.01 } },
      expectedImportedMeshAggregateBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } },
      actualImportedMeshAggregateBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } },
      expectedSemanticWorldAggregateBounds: { minimumCm: { x: 0, y: -1, z: 0 }, maximumCm: { x: 1, y: 0, z: 1 } },
      actualSemanticWorldAggregateBounds: { minimumCm: { x: 0, y: -1, z: 0 }, maximumCm: { x: 1, y: 0, z: 1 } },
      sourceParts: [{ partName: 'part', sourceCenterMeters: { x: 0.005, y: 0.005, z: 0.005 }, sourceExtentsMeters: { x: 0.005, y: 0.005, z: 0.005 }, expectedImportedMeshCenterCm: { x: 0.5, y: 0.5, z: 0.5 }, expectedImportedMeshExtentsCm: { x: 0.5, y: 0.5, z: 0.5 }, expectedSemanticWorldCenterCm: { x: 0.5, y: -0.5, z: 0.5 }, expectedSemanticWorldExtentsCm: { x: 0.5, y: 0.5, z: 0.5 } }],
      nativeParts: [{ partName: 'part', meshBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } }, actorLocalTransform: transform, importedMeshCenterCm: { x: 0.5, y: 0.5, z: 0.5 }, importedMeshExtentsCm: { x: 0.5, y: 0.5, z: 0.5 }, semanticWorldCenterCm: { x: 0.5, y: -0.5, z: 0.5 }, semanticWorldExtentsCm: { x: 0.5, y: 0.5, z: 0.5 } }],
      sourceToNativeToleranceCm: 0.1, directionalWitnessResult: 'matched', dispositionResult: 'matched', children: []
    }],
    extraManagedAssets: [], extraManagedActors: [], lodFallbacks: []
  };
  result.errors = [];
  return result;
}

function validAdapterRequest(): Record<string, unknown> {
  return {
    schemaVersion: '1.2.0',
    requestSchema: 'asset-forge.unreal-request/1.2.0',
    mode: 'full',
    packagePath: 'fixture.forgepack.zip',
    packageSha256: 'a'.repeat(64),
    planChecksum: 'b'.repeat(64),
    externalSourceAttestation: {
      verificationScope: 'external',
      externalSourceCommitAttestation: 'c'.repeat(40),
      externalSourceTreeAttestation: 'd'.repeat(40)
    },
    expectedFixtureProject: 'AFFixture3',
    conflictPolicy: 'verified-reuse'
  };
}

beforeAll(async () => {
  const spec = createFamilySpecFromDescription('Unreal v1.2 strict contracts', 'single-bit-utility-axe');
  const candidate = generateLegacyCandidates(spec)[0]!;
  const provider = new DeterministicTestEvidenceProvider();
  let build;
  try {
    build = await compileProductionBuild(spec, candidate, [{ selection: productionSelectionForRepresentative('axe', 'forged-iron-used') }], 'unreal-realtime', provider, new DeterministicTestFamilyBoardRenderer());
  } finally {
    provider.dispose();
  }
  const manifest = structuredClone(build.record.manifest) as AssetBuildManifestV3;
  manifest.renderEnvironment.provider = 'asset-forge-browser-evidence';
  manifest.renderEnvironment.runtime = 'Mozilla/5.0 Chrome/128.0.0.0 AssetForgeContractTest';
  manifest.familyReview.board.providerClassification = 'production-webgl';
  manifest.familyReview.board.renderEnvironment.provider = 'browser-family-board-webgl';
  manifest.familyReview.board.renderEnvironment.runtime = manifest.renderEnvironment.runtime;
  const entries = new Map<string, Uint8Array>([
    ['manifest.json', encode(manifest)],
    ['recipe.json', encode({ spec, selectedCandidate: candidate })],
    [UNREAL_CONTRACT_PACKAGE_PATHS.manifestV2, encode(buildManifestV2Schema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.manifestV3, encode(buildManifestV3Schema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.plan, encode(unrealPlanSchema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.request, encode(unrealRequestSchema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.result, encode(unrealResultSchema)]
  ]);
  for (const material of build.materials) for (const texture of material.textures) entries.set(texture.record.path, texture.bytes);
  for (const variant of build.variants) for (const lod of variant.lods) entries.set(lod.manifest.path, new Uint8Array(lod.buffer));
  plan = await createUnrealImportPlan(manifest, entries);
}, 120_000);

describe('Unreal adapter v1.2 convergence contract', () => {
  it('contains no loose import-plan object schemas', () => expect(looseObjectPaths(unrealPlanSchema)).toEqual([]));
  it('contains no loose request object schemas', () => expect(looseObjectPaths(unrealRequestSchema)).toEqual([]));
  it('contains no loose result object schemas', () => expect(looseObjectPaths(unrealResultSchema)).toEqual([]));

  it('binds a deterministic family/build actor scope and fixture level', () => {
    expect(plan.managedActorPrefix).toMatch(/^AF_.+_$/);
    expect(plan.assets.every((asset) => asset.placementId.startsWith(plan.managedActorPrefix))).toBe(true);
    expect(plan.assets.every((asset) => asset.assemblyRoot.levelPath === '/Game/AssetForgeAcceptance')).toBe(true);
  });

  it('describes one root and explicit attached children per logical asset', () => {
    for (const asset of plan.assets) {
      expect(asset.parts.filter((part) => part.relationship === 'root')).toHaveLength(1);
      expect(asset.parts.filter((part) => part.relationship === 'child').every((part) => part.parentActorLabel === asset.assemblyRoot.actorLabel)).toBe(true);
      expect(asset.parts.every((part) => part.actorLocalTransform.locationCm !== undefined)).toBe(true);
    }
  });

  it('uses Unreal 5.3-supported StaticMeshActor component access', () => {
    expect(unrealImporterSource).not.toContain('.get_root_component(');
    expect(unrealInspectionSource).not.toContain('.get_root_component(');
    expect(unrealImporterSource).toContain('get_editor_property("static_mesh_component")');
    expect(unrealInspectionSource).toContain('get_editor_property("static_mesh_component")');
  });

  it('uses the packaged plan when fixture helpers omit the optional external plan path', () => {
    for (const source of [nativeScenarioSource, materialGraphProbeSource]) {
      expect(source).not.toContain('request["planPath"]');
      expect(source).toContain('request.get("planPath")');
      expect(source).toContain('package.read(PACKAGED_PLAN_ENTRY)');
    }
  });

  it('normalizes integral Unreal floats before exact desired-state comparison', () => {
    expect(unrealInspectionSource).toContain('return int(result) if result.is_integer() else result');
    expect(unrealInspectionSource).toContain('UNREAL_FLOAT_TOLERANCE = 1e-4');
    expect(unrealInspectionSource).toContain('if not _equivalent(collision, desired_collision):');
  });

  it('inspects and repairs controlled native texture-content setting drift', () => {
    expect(unrealInspectionSource).toContain('"adjustBrightness": _number(texture.get_editor_property("adjust_brightness"))');
    expect(unrealImporterSource).toContain('texture.set_editor_property("adjust_brightness", 1.0)');
    const result = successfulReuse();
    result.verification.textures[0]!.adjustBrightness = 1.125 as 1;
    expect(validateUnrealAdapterResultJsonSchema(result).valid).toBe(false);
  });

  it('fails closed on native texture inventory and uses Unreal 5.3 texture samples', () => {
    expect(unrealInspectionSource).toContain('compare_imported_source_inventory');
    expect(unrealInspectionSource).toContain('acceptedAssetNameCandidates');
    expect(unrealImporterSource).toContain('unreal.MaterialExpressionTextureSample');
    expect(unrealImporterSource).not.toContain('unreal.MaterialExpressionTextureSampleParameter2D');
    expect(unrealImporterSource).toContain('result.record_save("material-parent-finalize-save", parent_destination)');
    expect(unrealImporterSource).toContain('unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True)');
    expect(unrealImporterSource).toContain('Mutating adapter modes require a clean fixture package state before execution.');
  });

  it('defines the exact native drift suite and three-phase evidence flow', () => {
    expect(nativeSuite).toMatchObject({ schemaVersion: '1.2.0', runId: 'native-drift-v1-2-final' });
    expect(nativeSuite.scenarios).toHaveLength(22);
    expect(new Set(nativeSuite.scenarios).size).toBe(22);
    for (const scenario of nativeSuite.scenarios) expect(nativeScenarioSource).toContain(`"${scenario}"`);
    expect(focusedTransformSuite).toMatchObject({ schemaVersion: '1.2.0', runId: 'semantic-axis-focused-v1-2' });
    expect(focusedTransformSuite.scenarios).toHaveLength(10);
    expect(new Set(focusedTransformSuite.scenarios).size).toBe(10);
    for (const scenario of focusedTransformSuite.scenarios) expect(nativeScenarioSource).toContain(`"${scenario}"`);
    expect(nativeScenarioSource).toContain('_run_with_policy(request_path, base_request, "verified-reuse")');
    expect(nativeScenarioSource).toContain('_run_with_policy(request_path, base_request, "deterministic-replacement")');
    expect(nativeScenarioSource).toContain('_reopen_saved_level(plan)');
    expect(nativeScenarioSource).toContain('path = channel["nativeDestination"]');
    expect(nativeScenarioSource).toContain('"scenarioSetupSaved": True');
    expect(nativeScenarioSource).toContain('unreal.EditorLevelUtils.create_new_streaming_level(');
    expect(nativeScenarioSource).toContain('unreal.EditorLevelUtils.move_actors_to_level([actor], streaming)');
    expect(nativeScenarioSource).toContain('actor_label = actor.get_actor_label()');
    expect(nativeScenarioSource).toContain('load_level(target_level_path)');
  });

  it('records PIE start and normal stop without closing the editor', () => {
    expect(pieProbeSource).toContain('subsystem.editor_play_simulate()');
    expect(pieProbeSource).toContain('subsystem.editor_request_end_play()');
    expect(pieProbeSource).toContain('subsystem.is_in_play_in_editor()');
    expect(pieProbeSource).not.toContain('request_exit');
    expect(pieProbeSource).not.toContain('unreal.SystemLibrary.quit_editor');
  });

  it('preserves strict per-family results and enforces exact reuse in one interactive editor', () => {
    expect(familySequenceSource).toContain('sequence_path.replace(evidence_dir / "family-sequence-request.json")');
    expect(familySequenceSource).toContain('result = importer.run_from_project_request()');
    expect(familySequenceSource).toContain('result.get("disposition") == "verified-reuse" and _zero_write(result)');
    expect(familySequenceSource).toContain('shutil.copyfile(result_path, evidence_path)');
    expect(familySequenceSource).not.toContain('request_exit');
    expect(familySequenceSource).not.toContain('quit_editor');
  });

  it('distinguishes package-only and native-required material channels', () => {
    for (const material of plan.materials) {
      expect(material.channels.filter((channel) => !channel.nativeRequired).map((channel) => channel.canonicalChannel).sort()).toEqual(['metallic', 'roughness']);
      expect(material.channels.filter((channel) => channel.nativeRequired).every((channel) => channel.channelDisposition === 'native-import-required')).toBe(true);
      expect(material.channels.every((channel) => channel.importedAssetNameCandidates.includes(`${channel.materialInstanceId}_${channel.canonicalChannel}`))).toBe(true);
    }
  });

  it('rejects an asset moved outside the plan actor scope', async () => {
    const changed = structuredClone(plan);
    changed.assets[0]!.placementId = 'AF_AnotherScope';
    await expect(verifyUnrealPlanIntegrity(changed)).rejects.toMatchObject({ code: 'INVALID_ACTOR_SCOPE' });
  });

  it('rejects a variant that differs from its production selection', async () => {
    const changed = structuredClone(plan);
    changed.assets[0]!.variantKey = 'forged-steel-new';
    await expect(verifyUnrealPlanIntegrity(changed)).rejects.toMatchObject({ code: 'INVALID_VARIANT_RELATIONSHIP' });
  });

  it('accepts a required plan checksum without an external plan path', () => {
    expect(validateUnrealAdapterRequestJsonSchema(validAdapterRequest())).toEqual({ valid: true, issues: [] });
  });

  it('rejects a request missing its plan checksum when no external plan path is supplied', () => {
    const request = validAdapterRequest();
    delete request.planChecksum;
    expect(validateUnrealAdapterRequestJsonSchema(request).valid).toBe(false);
  });

  it('rejects an external plan path without its plan checksum', () => {
    const request = validAdapterRequest();
    request.planPath = 'adapters/unreal/import-plan.json';
    delete request.planChecksum;
    expect(validateUnrealAdapterRequestJsonSchema(request).valid).toBe(false);
  });

  it('rejects an incorrectly shaped plan checksum', () => {
    const request = validAdapterRequest();
    request.planChecksum = 'not-a-sha256';
    expect(validateUnrealAdapterRequestJsonSchema(request).valid).toBe(false);
  });

  it('rejects request traversal', () => {
    const result = validateUnrealAdapterRequestJsonSchema({
      schemaVersion: '1.2.0', requestSchema: 'asset-forge.unreal-request/1.2.0', mode: 'full', packagePath: '../fixture.zip', packageSha256: 'a'.repeat(64),
      planChecksum: 'd'.repeat(64),
      externalSourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
      expectedFixtureProject: 'AFFixture3', conflictPolicy: 'fail'
    });
    expect(result.valid).toBe(false);
  });

  it('rejects absolute request paths', () => {
    const result = validateUnrealAdapterRequestJsonSchema({
      schemaVersion: '1.2.0', requestSchema: 'asset-forge.unreal-request/1.2.0', mode: 'full', packagePath: 'C:/fixture.zip', packageSha256: 'a'.repeat(64),
      planChecksum: 'd'.repeat(64),
      externalSourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
      expectedFixtureProject: 'AFFixture3', conflictPolicy: 'fail'
    });
    expect(result.valid).toBe(false);
  });

  it('creates schema-valid failure results with empty operation ledgers', () => {
    const result = createUnrealFailureResult('validate', new UnrealPlanError('FIXTURE_FAILURE', 'fixture'));
    expect(result.writeOperationCount).toBe(0);
    expect(result.writeOperations).toEqual([]);
    expect(result.saveOperations).toEqual([]);
    expect(() => verifyUnrealAdapterResult(result)).not.toThrow();
  });

  it('rejects a write count that differs from its ledger', () => {
    const result = createUnrealFailureResult('validate', new UnrealPlanError('FIXTURE_FAILURE', 'fixture'));
    result.writeOperationCount = 1;
    expect(() => verifyUnrealAdapterResult(result)).toThrowError(expect.objectContaining({ code: 'INVALID_WRITE_OPERATION_COUNT' }));
  });

  it('rejects a save sequence that is not contiguous', () => {
    const result = createUnrealFailureResult('validate', new UnrealPlanError('FIXTURE_FAILURE', 'fixture'));
    result.saveOperationCount = 1;
    result.saveOperations = [{ sequence: 2, kind: 'level-save', target: '/Game/AssetForgeAcceptance' }];
    expect(() => verifyUnrealAdapterResult(result)).toThrowError(expect.objectContaining({ code: 'INVALID_SAVE_OPERATION_SEQUENCE' }));
  });

  it('accepts a typed material-parent finalize save operation', () => {
    const operation: UnrealAdapterResult['saveOperations'][number] = {
      sequence: 1,
      kind: 'material-parent-finalize-save',
      target: '/Game/AssetForgeImports/family/build/Materials/M_material'
    };
    const result = createUnrealFailureResult('validate', new UnrealPlanError('FIXTURE_FAILURE', 'fixture'));
    result.saveOperationCount = 1;
    result.saveOperations = [operation];
    expect(validateUnrealAdapterResultJsonSchema(result)).toEqual({ valid: true, issues: [] });
  });

  it('accepts a strict zero-write verified-reuse result', () => expect(() => verifyUnrealAdapterResult(successfulReuse())).not.toThrow());

  it.each([null, 'validate', 'registry', 'import', 'placement', 'save'] as const)('rejects verified reuse with non-full mode %s', (mode) => {
    const result = successfulReuse();
    result.identity.mode = mode;
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('rejects verified reuse with a hidden mutation', () => {
    const result = successfulReuse();
    result.writeOperationCount = 1;
    result.writeOperations = [{ sequence: 1, kind: 'asset-mutation', target: '/Game/AssetForgeImports/F/B/A', detail: 'hidden mutation' }];
    expect(validateUnrealAdapterResultJsonSchema(result).valid).toBe(false);
  });

  it('rejects no-op with a hidden mutation', () => {
    const result = createUnrealFailureResult('validate', new UnrealPlanError('FIXTURE_FAILURE', 'fixture'));
    result.status = 'succeeded';
    result.disposition = 'no-op';
    result.errors = [];
    result.writeOperationCount = 1;
    result.writeOperations = [{ sequence: 1, kind: 'asset-mutation', target: '/Game/AssetForgeImports/F/B/A', detail: 'hidden mutation' }];
    expect(validateUnrealAdapterResultJsonSchema(result).valid).toBe(false);
  });

  it('rejects verified reuse with extra managed state', () => {
    const result = successfulReuse();
    result.verification.extraManagedActors = ['AF_Extra'];
    expect(() => verifyUnrealAdapterResult(result)).toThrowError(expect.objectContaining({ code: 'INVALID_RESULT_SCHEMA' }));
  });

  it('rejects a successful full result whose completion predates its start', () => {
    const result = successfulReuse();
    result.timestamps = { startedAt: '2026-09-01T00:02:00.000Z', completedAt: '2026-09-01T00:01:00.000Z' };
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('rejects a successful full result whose fixture identities differ', () => {
    const result = successfulReuse();
    result.identity.fixture.actualProject = 'DifferentFixture';
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('rejects a successful full result whose root ledger differs from inspected assemblies', () => {
    const result = successfulReuse();
    result.rootAssemblies = ['AF_Different_Root'];
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('rejects duplicate successful-full verification identities', () => {
    const result = successfulReuse();
    result.verification.importedSources.push(structuredClone(result.verification.importedSources[0]!));
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('rejects cross-category successful-full native asset identity collisions', () => {
    const result = successfulReuse();
    result.verification.nativeMeshes[0]!.assetPath = result.verification.importedSources[0]!.assetPath;
    expect(() => verifyUnrealAdapterResult(result)).toThrowError(expect.objectContaining({ code: 'DUPLICATE_VERIFICATION_IDENTITY' }));
  });

  it('recomputes successful-full aggregate bounds instead of trusting matched disposition', () => {
    const result = successfulReuse();
    result.verification.assemblies[0]!.actualSemanticWorldAggregateBounds.maximumCm.x = 2;
    expect(() => verifyUnrealAdapterResult(result)).toThrowError(expect.objectContaining({ code: 'INVALID_SUCCESS_VERIFICATION' }));
  });

  it('requires exact ordered source/native part identity reconciliation', () => {
    const result = successfulReuse();
    result.verification.assemblies[0]!.nativeParts[0]!.partName = 'different-part';
    expect(() => verifyUnrealAdapterResult(result)).toThrowError(expect.objectContaining({ code: 'INVALID_SUCCESS_VERIFICATION' }));
  });

  it('rejects a successful full result with the wrong required plugin set', () => {
    const result = successfulReuse();
    result.identity.plugins[2] = structuredClone(result.identity.plugins[0]!);
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('requires exact native LOD0, LOD1, and LOD2 levels in successful full results', () => {
    const result = successfulReuse();
    result.verification.nativeMeshes[0]!.lods[1]!.level = 0;
    expect(() => verifyUnrealAdapterResult(result)).toThrow();
  });

  it('represents Interchange package paths with hyphens but rejects object paths', () => {
    const result = successfulReuse();
    result.verifiedAssets = ['/Game/AssetForgeImports/axe/build_deadbeef/Sources/rough-forged-head'];
    expect(validateUnrealAdapterResultJsonSchema(result)).toEqual({ valid: true, issues: [] });
    result.verifiedAssets[0] += '.rough-forged-head';
    expect(validateUnrealAdapterResultJsonSchema(result).valid).toBe(false);
  });

  it('sanitizes local paths from durable evidence', () => {
    expect(sanitizedUnrealEvidence({ path: 'C:\\Samples\\Demo\\fixture\\crash.log' })).not.toContain('Users');
  });
});
