import type {
  AssetBuildManifestV3,
  ColliderIdentityV3,
  ProductionAssetState,
  ProductionMaterialRecord,
  ProductionSelection,
  ProductionVariantManifest,
  TextureChannel,
  TransformSnapshot
} from '../types';
import {
  validateBuildManifestV3JsonSchema,
  validateUnrealAdapterRequestJsonSchema,
  validateUnrealAdapterResultJsonSchema,
  validateUnrealImportPlanJsonSchema
} from './jsonSchemaContracts';
import { sha256Hex, stableStringify } from './hash';
import {
  assertExportedGlbIdentity,
  type ExportedGlbAudit,
  type ExportedGlbMaterialAudit,
  type ExportedGlbPartAudit
} from './glbAudit';

export const UNREAL_IMPORT_PLAN_SCHEMA_VERSION = '1.2.0';
export const UNREAL_ADAPTER_VERSION = '1.2.0';
export const UNREAL_REQUEST_SCHEMA = 'asset-forge.unreal-request/1.2.0';
export const UNREAL_RESULT_SCHEMA = 'asset-forge.unreal-result/1.2.0';
export const UNREAL_ENGINE_PROFILE = '5.3';

export const UNREAL_CONTRACT_PACKAGE_PATHS = {
  manifestV2: 'adapters/unreal/contracts/asset-build-manifest-v2.schema.json',
  manifestV3: 'adapters/unreal/contracts/asset-build-manifest-v3.schema.json',
  plan: 'adapters/unreal/contracts/unreal-import-plan-v1.schema.json',
  request: 'adapters/unreal/contracts/unreal-adapter-request-v1.schema.json',
  result: 'adapters/unreal/contracts/unreal-adapter-result-v1.schema.json'
} as const;

export type UnrealCapability =
  | 'editor-actor-subsystem'
  | 'editor-asset-library'
  | 'gltf-interchange'
  | 'level-editor-subsystem'
  | 'python-script-plugin'
  | 'static-mesh-editor-subsystem';
export type UnrealConflictPolicy = 'fail' | 'verified-reuse' | 'deterministic-replacement';
export type UnrealErrorCategory =
  | 'schema'
  | 'eligibility'
  | 'package'
  | 'path'
  | 'relationship'
  | 'capability'
  | 'execution'
  | 'conflict'
  | 'import'
  | 'material'
  | 'native-state'
  | 'save'
  | 'unexpected';
export interface UnrealVector { x: number; y: number; z: number }
export interface UnrealQuaternion extends UnrealVector { w: number }
export interface UnrealTransform { locationCm: UnrealVector; rotation: UnrealQuaternion; scale: UnrealVector }
export interface UnrealSourceBounds { minimum: UnrealVector; maximum: UnrealVector }
export interface UnrealBounds { minimumCm: UnrealVector; maximumCm: UnrealVector }
export type UnrealBasisMatrix = [number, number, number, number, number, number, number, number, number];
export interface UnrealRootSemanticCorrection {
  matrixLayout: 'row-major';
  matrix: UnrealBasisMatrix;
  rotation: UnrealQuaternion;
  checksum: string;
}
export interface UnrealCoordinateSystem {
  source: {
    units: 'meters'; handedness: 'right-handed'; upAxis: '+Y'; forwardAxis: '+Z'; leftAxis: '+X';
  };
  importedMeshLocal: {
    units: 'centimeters'; handedness: 'left-handed'; upAxis: '+Z'; forwardAxis: '+Y'; leftAxis: '+X';
    matrixLayout: 'row-major'; basisMatrix: UnrealBasisMatrix;
    mapping: '(x,y,z)->(x,z,y)'; evidenceDisposition: 'unreal-5.3-interchange-baked-probe';
  };
  semanticTarget: {
    units: 'centimeters'; handedness: 'left-handed'; upAxis: '+Z'; forwardAxis: '+X'; rightAxis: '+Y'; leftAxis: '-Y';
  };
  importedMeshToSemanticRootCorrection: UnrealRootSemanticCorrection;
  netSourceToTarget: {
    matrixLayout: 'row-major'; basisMatrix: UnrealBasisMatrix; mapping: '(x,y,z)->(z,-x,y)'; checksum: string;
  };
  metersToCentimeters: 100;
}
export interface UnrealSourceNodeTransform { form: 'matrix' | 'trs'; matrix: number[]; transform: TransformSnapshot }
export interface UnrealSourceWorldTransform { matrix: number[]; transform: TransformSnapshot }
export interface UnrealSourceMaterialBinding { materialName: string; materialRecipeId: string }
export type UnrealImportedTextureSemanticChannel = 'base-color' | 'metallic-roughness' | 'normal' | 'ambient-occlusion' | 'emissive';

export interface UnrealImportedSourceInventory {
  meshes: Array<{
    sourceNodeIndex: number;
    sourceMeshIndex: number;
    assetName: string;
    assetClass: 'StaticMesh';
  }>;
  materials: Array<{
    gltfMaterialIndex: number;
    materialName: string;
    materialRecipeId: string;
    assetName: string;
    assetClass: 'Material';
  }>;
  textureCandidateGroups: Array<{
    imageIndex: number;
    textureIndex: number;
    gltfMaterialIndex: number;
    materialInstanceId: string;
    semanticChannel: UnrealImportedTextureSemanticChannel;
    sourcePackageTexturePath: string;
    assetClass: 'Texture2D';
    acceptedAssetNameCandidates: string[];
  }>;
}

export interface UnrealTexturePlan {
  materialInstanceId: string;
  canonicalChannel: TextureChannel;
  nativeChannel: TextureChannel;
  nativeRequired: boolean;
  channelDisposition: 'canonical-package-only' | 'native-import-required';
  packagePath: string;
  checksum: string;
  sourceImportDestination: string;
  importedAssetNameCandidates: string[];
  nativeDestination: string | null;
  expectedTextureSetId: string;
  width: number;
  height: number;
  bitDepth: 8;
  srgb: boolean;
  compression: 'default' | 'normal-map' | 'masks';
  samplerType: 'color' | 'normal' | 'masks';
  greenChannel: 'unchanged' | 'flip-for-directx';
  sourceMaterialProperty: TextureChannel;
  packedChannels?: { red: 'unused'; green: 'roughness'; blue: 'metallic' };
}

export interface UnrealMaterialPlan {
  materialInstanceId: string;
  sourceMaterialName: string;
  textureSetId: string;
  sourceAssetId: string;
  sourceLodLevel: 0;
  sourceImportDestination: string;
  parentDestination: string;
  destination: string;
  bindingStrategy: 'native-package-texture-parent-material-instance';
  channels: UnrealTexturePlan[];
  emissive: { enabled: boolean; outputMultiplier: number; sourceMaterialProperty: 'emissive' };
}

export interface UnrealSocketPlan { name: string; anchorPartName: string; managementTag: 'AssetForgeManagedV1'; transform: UnrealTransform }
export interface UnrealColliderPlan {
  name: string;
  role: string;
  targetPartName: string;
  shape: 'box' | 'capsule' | 'cylinder';
  transform: UnrealTransform;
  dimensionsCm: UnrealVector;
  collisionEnabled: boolean;
  implementation: 'box' | 'capsule' | 'transform-aware-8-box-cylinder' | 'excluded';
}

export interface UnrealPartPlan {
  name: string;
  destination: string;
  actorLabel: string;
  relationship: 'root' | 'child';
  parentActorLabel: string | null;
  transformDisposition: 'baked-into-imported-mesh' | 'actor-local-transform';
  sourceNodeTransform: UnrealSourceNodeTransform;
  sourceWorldTransform: UnrealSourceWorldTransform;
  sourceLocalBounds: UnrealSourceBounds;
  expectedSourceWorldBounds: UnrealSourceBounds;
  expectedImportedMeshBounds: UnrealBounds;
  expectedSemanticWorldBounds: UnrealBounds;
  actorLocalTransform: UnrealTransform;
  transformChecksum: string;
  materialInstanceIds: string[];
  lodSources: Array<{
    level: 0 | 1 | 2;
    sourceLod: 0 | 1 | 2;
    triangleCount: number;
    sourceVertexCount: number;
    sourceGeometryChecksum: string;
    sourceTransformChecksum: string;
    fallback: boolean;
    sourceMeshName: string;
    sourceNodeIndex: number;
    sourceMeshIndex: number;
    sourceParentNodeIndex: number | null;
    sourceParentNodeName: string | null;
    sourceNodeTransform: UnrealSourceNodeTransform;
    sourceWorldTransform: UnrealSourceWorldTransform;
    sourceLocalBounds: UnrealSourceBounds;
    expectedSourceWorldBounds: UnrealSourceBounds;
    expectedImportedMeshBounds: UnrealBounds;
    sourceMaterialBindings: UnrealSourceMaterialBinding[];
  }>;
}

export interface UnrealAssetPlan {
  id: string;
  variantKey: string;
  selection: ProductionSelection;
  assetState: ProductionAssetState;
  placementId: string;
  nativeRepresentation: 'attached-actor-assembly';
  assemblyRoot: {
    rootId: string;
    actorLabel: string;
    actorClass: 'StaticMeshActor';
    levelPath: '/Game/AssetForgeAcceptance';
    rootPartName: string;
    placementTransform: UnrealTransform;
    meshLocalTransformDisposition: 'baked-into-imported-mesh' | 'actor-local-transform';
    rootSemanticCorrection: UnrealRootSemanticCorrection;
    finalSemanticForwardVector: UnrealVector;
    finalSemanticUpVector: UnrealVector;
    finalSemanticLeftVector: UnrealVector;
    childPolicy: 'attach-keep-relative-destroy-children-before-root';
  };
  assemblyValidation: {
    meshLocalTransformDisposition: 'baked-into-imported-mesh' | 'actor-local-transform';
    sourceAggregateBounds: UnrealSourceBounds;
    expectedImportedMeshAggregateBounds: UnrealBounds;
    expectedSemanticWorldAggregateBounds: UnrealBounds;
    parts: Array<{
      partName: string;
      sourceCenterMeters: UnrealVector;
      sourceExtentsMeters: UnrealVector;
      expectedImportedMeshCenterCm: UnrealVector;
      expectedImportedMeshExtentsCm: UnrealVector;
      expectedSemanticWorldCenterCm: UnrealVector;
      expectedSemanticWorldExtentsCm: UnrealVector;
    }>;
    sourceToNativeToleranceCm: number;
  };
  pivotPolicy: 'handheld-grip-origin-v1' | 'modular-lower-grid-v1' | 'placeable-ground-origin-v1';
  materialInstanceIds: string[];
  parts: UnrealPartPlan[];
  lods: Array<{
    level: 0 | 1 | 2;
    packagePath: string;
    checksum: string;
    importDestination: string;
    sourceTriangleCount: number;
    sourceVertexCount: number;
    nativeAssembledTriangleCount: number;
    sourceAssembledVertexCount: number;
    screenSize: number;
    importedSourceInventory: UnrealImportedSourceInventory;
  }>;
  sockets: UnrealSocketPlan[];
  colliders: UnrealColliderPlan[];
}

export interface UnrealImportPlan {
  schemaVersion: typeof UNREAL_IMPORT_PLAN_SCHEMA_VERSION;
  adapterVersion: typeof UNREAL_ADAPTER_VERSION;
  engineProfile: typeof UNREAL_ENGINE_PROFILE;
  source: {
    manifestVersion: '3.0';
    manifestContractVersion: '3.0.0';
    manifestPath: 'manifest.json';
    manifestChecksum: string;
    recipePath: 'recipe.json';
    recipeFileChecksum: string;
    recipeChecksum: string;
    familyId: string;
    familySlug: string;
    candidateId: string;
    candidateSeed: number;
    buildId: string;
    targetProfile: 'unreal-realtime' | 'engine-neutral-glb';
    technicalEligibility: 'passed';
    approvalStatus: 'eligible-for-review';
    packageDisposition: 'ordinary-review';
    visualEvidenceProvider: 'asset-forge-browser-evidence';
    familyBoardProviderClassification: 'production-webgl';
    familyBoardProvider: 'browser-family-board-webgl';
    renderRuntime: string;
  };
  integrity: { algorithm: 'sha256'; planChecksum: string; checksumScope: 'stable-json-with-empty-plan-checksum' };
  destinationRoot: string;
  managedActorPrefix: string;
  conflictPolicy: UnrealConflictPolicy;
  allowedConflictPolicies: ['fail', 'verified-reuse', 'deterministic-replacement'];
  requiredCapabilities: UnrealCapability[];
  coordinateSystem: UnrealCoordinateSystem;
  packageEntries: Array<{ path: string; checksum: string; role: 'manifest' | 'recipe' | 'contract-schema' | 'texture' | 'lod-source' }>;
  materials: UnrealMaterialPlan[];
  assets: UnrealAssetPlan[];
  execution: {
    environment: 'already-running-interactive-editor';
    orderedStages: Array<'validate' | 'lod-sources' | 'native-assets' | 'textures' | 'materials' | 'sockets' | 'collision' | 'placement' | 'save' | 'inspect'>;
    recoverablePartialFailure: true;
    requestSchema: typeof UNREAL_REQUEST_SCHEMA;
    resultSchema: typeof UNREAL_RESULT_SCHEMA;
    unsupportedCommandletDisposition: 'unsupported-execution';
  };
}

export interface UnrealPlanOptions {
  capabilities?: Iterable<UnrealCapability>;
  conflictPolicy?: UnrealConflictPolicy;
  existingAssets?: ReadonlyMap<string, string>;
}

export interface UnrealSourceAttestation {
  verificationScope: 'external';
  externalSourceCommitAttestation: string;
  externalSourceTreeAttestation: string;
}

export interface UnrealAdapterRequest {
  schemaVersion: '1.2.0';
  requestSchema: typeof UNREAL_REQUEST_SCHEMA;
  mode: 'validate' | 'registry' | 'import' | 'placement' | 'save' | 'full';
  packagePath: string;
  packageSha256: string;
  planPath?: string;
  planChecksum: string;
  externalSourceAttestation: UnrealSourceAttestation;
  expectedFixtureProject: string;
  conflictPolicy: UnrealConflictPolicy;
  variantKey?: string;
  assetState?: ProductionAssetState;
}

export interface UnrealAdapterIdentity {
  packageSha256: string | null;
  planChecksum: string | null;
  manifestChecksum: string | null;
  recipeFileChecksum: string | null;
  recipeChecksum: string | null;
  familyId: string | null;
  familySlug: string | null;
  buildId: string | null;
  targetProfile: 'unreal-realtime' | 'engine-neutral-glb' | null;
  conflictPolicy: UnrealConflictPolicy | null;
  destinationRoot: string | null;
  sourceAttestation: UnrealSourceAttestation | null;
  engine: { version: string | null; build: string | null; compatibleBuild: string | null; branch: string | null };
  fixture: { expectedProject: string | null; actualProject: string | null; matched: boolean | null };
  plugins: Array<{ name: 'InterchangeEditor' | 'PythonScriptPlugin' | 'EditorScriptingUtilities'; enabled: boolean; required: true }>;
  mode: 'validate' | 'registry' | 'import' | 'placement' | 'save' | 'full' | null;
}

export interface UnrealVerificationSummary {
  importedSources: Array<{ assetClass: string; assetPath: string; sourcePackagePath: string; sourceChecksum: string; packageFileSha256: string; geometryFingerprint: string | null; metadata: Record<string, string | number> }>;
  nativeMeshes: Array<{ assetPath: string; assetClass: 'StaticMesh'; identityMetadata: string; packageFileSha256: string; lods: Array<{ level: number; triangleCount: number; vertexCount: number; geometryFingerprint: string; screenSize: number; boundsMinCm: UnrealVector; boundsMaxCm: UnrealVector }>; materialSlots: string[]; sockets: Array<{ name: string; managementTag: 'AssetForgeManagedV1'; transform: UnrealTransform }>; collision: Array<{ name: string; type: 'box' | 'capsule' | 'convex' | 'sphere'; centerCm: UnrealVector; rotation: UnrealQuaternion; dimensionsCm: UnrealVector }> }>;
  materials: Array<{ assetPath: string; assetClass: 'MaterialInstanceConstant'; identityMetadata: string; packageFileSha256: string; parentMaterial: string; parentIdentityMetadata: string; parentPackageFileSha256: string; sourceMaterial: string; graphExpressionCount: number | null; textureBindings: Array<{ channel: TextureChannel; assetPath: string; samplerType: 'color' | 'grayscale' | 'alpha' | 'normal' | 'masks' | 'distance-field-font' | 'linear-color' | 'linear-grayscale' | 'data' | 'external' | 'virtual-color' | 'virtual-grayscale' | 'virtual-alpha' | 'virtual-normal' | 'virtual-masks' | 'virtual-linear-color' | 'virtual-linear-grayscale' | 'missing' | 'mixed' | 'unsupported' }>; emissiveConnected: boolean; emissiveOutput: number }>;
  textures: Array<{ assetPath: string; assetClass: 'Texture2D'; identityMetadata: string; packageFileSha256: string; sourceMaterial: string; textureSetId: string; channel: TextureChannel; width: number; height: number; srgb: boolean; compression: 'default' | 'normal-map' | 'masks'; greenChannel: 'unchanged' | 'flip-for-directx'; adjustBrightness: 1 }>;
  assemblies: Array<{
    rootId: string;
    rootActorLabel: string;
    rootActorClass: 'StaticMeshActor';
    level: string;
    rootTransform: UnrealTransform;
    rootMeshPath: string;
    identityTag: string;
    childPolicy: 'attach-keep-relative-destroy-children-before-root';
    meshLocalTransformDisposition: 'baked-into-imported-mesh' | 'actor-local-transform';
    rootSemanticCorrection: UnrealRootSemanticCorrection;
    finalSemanticForwardVector: UnrealVector;
    finalSemanticUpVector: UnrealVector;
    finalSemanticLeftVector: UnrealVector;
    actualSemanticForwardVector: UnrealVector;
    actualSemanticUpVector: UnrealVector;
    actualSemanticLeftVector: UnrealVector;
    sourceAggregateBounds: UnrealSourceBounds;
    expectedImportedMeshAggregateBounds: UnrealBounds;
    actualImportedMeshAggregateBounds: UnrealBounds;
    expectedSemanticWorldAggregateBounds: UnrealBounds;
    actualSemanticWorldAggregateBounds: UnrealBounds;
    sourceParts: UnrealAssetPlan['assemblyValidation']['parts'];
    nativeParts: Array<{
      partName: string;
      meshBounds: UnrealBounds;
      actorLocalTransform: UnrealTransform;
      importedMeshCenterCm: UnrealVector;
      importedMeshExtentsCm: UnrealVector;
      semanticWorldCenterCm: UnrealVector;
      semanticWorldExtentsCm: UnrealVector;
    }>;
    sourceToNativeToleranceCm: number;
    directionalWitnessResult: 'matched' | 'mismatched';
    dispositionResult: 'matched' | 'mismatched';
    children: Array<{ actorLabel: string; parentActorLabel: string; level: string; relativeTransform: UnrealTransform; meshPath: string; identityTag: string }>;
  }>;
  extraManagedAssets: string[];
  extraManagedActors: string[];
  lodFallbacks: Array<{ assetId: string; partName: string; level: 1 | 2; sourceLod: 0 | 1; triangleCount: number; sourceVertexCount: number }>;
}

export interface UnrealAdapterResult {
  schemaVersion: '1.2.0';
  resultSchema: typeof UNREAL_RESULT_SCHEMA;
  adapterVersion: typeof UNREAL_ADAPTER_VERSION;
  identity: UnrealAdapterIdentity;
  timestamps: { startedAt: string; completedAt: string };
  status: 'succeeded' | 'failed';
  disposition: 'no-op' | 'verified-reuse' | 'deterministic-replacement' | 'created' | 'explicit-conflict-failure' | 'partial-failure' | 'unsupported-execution';
  completedStages: string[];
  verifiedAssets: string[];
  createdAssets: string[];
  replacedAssets: string[];
  mutatedAssets: string[];
  newActors: string[];
  rootAssemblies: string[];
  writeOperationCount: number;
  writeOperations: Array<{ sequence: number; kind: 'asset-create' | 'asset-replace' | 'asset-mutation' | 'actor-spawn' | 'actor-destroy' | 'actor-attachment' | 'actor-transform' | 'actor-metadata'; target: string; detail: string }>;
  saveOperationCount: number;
  saveOperations: Array<{ sequence: number; kind: 'source-import-save' | 'texture-finalize-save' | 'material-parent-finalize-save' | 'asset-directory-save' | 'level-save'; target: string }>;
  dirtyPackagesBefore: string[];
  dirtyPackagesAfter: string[];
  rollback: { required: boolean; recoverableAssets: string[]; performed: boolean; operations: Array<{ operation: 'delete-created-asset' | 'restore-replaced-asset' | 'destroy-created-actor' | 'reattach-actor' | 'restore-property'; asset: string; status: 'pending' | 'completed' | 'failed' }> };
  verification: UnrealVerificationSummary;
  errors: Array<{ code: string; category: UnrealErrorCategory; operation: string; message: string; asset?: string }>;
}

export class UnrealPlanError extends Error {
  constructor(readonly code: string, message: string, readonly category: UnrealErrorCategory = 'relationship') {
    super(message);
    this.name = 'UnrealPlanError';
  }
}

const requiredCapabilities: UnrealCapability[] = [
  'editor-actor-subsystem',
  'editor-asset-library',
  'gltf-interchange',
  'level-editor-subsystem',
  'python-script-plugin',
  'static-mesh-editor-subsystem'
];
const orderedStages: UnrealImportPlan['execution']['orderedStages'] = [
  'validate', 'lod-sources', 'native-assets', 'textures', 'materials', 'sockets', 'collision', 'placement', 'save', 'inspect'
];
const identityTransform: UnrealTransform = {
  locationCm: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 }
};

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new UnrealPlanError('INVALID_TRANSFORM', 'Unreal transforms require finite numbers.');
  return Object.is(value, -0) ? 0 : Number(value.toFixed(6));
}

export const SOURCE_TO_IMPORTED_MESH_BASIS: UnrealBasisMatrix = [
  1, 0, 0,
  0, 0, 1,
  0, 1, 0
];
export const IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS: UnrealBasisMatrix = [
  0, 1, 0,
  -1, 0, 0,
  0, 0, 1
];
export const NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS: UnrealBasisMatrix = [
  0, 0, 1,
  -1, 0, 0,
  0, 1, 0
];
export const ROOT_SEMANTIC_ROTATION: UnrealQuaternion = { x: 0, y: 0, z: -0.707107, w: 0.707107 };
const ROOT_SEMANTIC_CORRECTION_CHECKSUM = '439401e9cb1723f2d73636b524397ad305d68ff0ffb0bf957c20966023e3fd36';
const NET_SOURCE_TO_TARGET_CHECKSUM = 'ab910959066e351504cb10759421dae710d6b8032699b27319ce2d958b19b22a';

export const UNREAL_COORDINATE_SYSTEM: UnrealCoordinateSystem = {
  source: {
    units: 'meters', handedness: 'right-handed', upAxis: '+Y', forwardAxis: '+Z', leftAxis: '+X'
  },
  importedMeshLocal: {
    units: 'centimeters', handedness: 'left-handed', upAxis: '+Z', forwardAxis: '+Y', leftAxis: '+X',
    matrixLayout: 'row-major', basisMatrix: SOURCE_TO_IMPORTED_MESH_BASIS,
    mapping: '(x,y,z)->(x,z,y)', evidenceDisposition: 'unreal-5.3-interchange-baked-probe'
  },
  semanticTarget: {
    units: 'centimeters', handedness: 'left-handed', upAxis: '+Z', forwardAxis: '+X', rightAxis: '+Y', leftAxis: '-Y'
  },
  importedMeshToSemanticRootCorrection: {
    matrixLayout: 'row-major',
    matrix: IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS,
    rotation: ROOT_SEMANTIC_ROTATION,
    checksum: ROOT_SEMANTIC_CORRECTION_CHECKSUM
  },
  netSourceToTarget: {
    matrixLayout: 'row-major',
    basisMatrix: NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS,
    mapping: '(x,y,z)->(z,-x,y)',
    checksum: NET_SOURCE_TO_TARGET_CHECKSUM
  },
  metersToCentimeters: 100
};

function applyBasis(matrix: UnrealBasisMatrix, value: UnrealVector, scalar = 1): UnrealVector {
  return {
    x: finite((matrix[0] * value.x + matrix[1] * value.y + matrix[2] * value.z) * scalar),
    y: finite((matrix[3] * value.x + matrix[4] * value.y + matrix[5] * value.z) * scalar),
    z: finite((matrix[6] * value.x + matrix[7] * value.y + matrix[8] * value.z) * scalar)
  };
}

function transposeBasis(matrix: UnrealBasisMatrix): UnrealBasisMatrix {
  return [matrix[0], matrix[3], matrix[6], matrix[1], matrix[4], matrix[7], matrix[2], matrix[5], matrix[8]];
}

function multiplyBasis(left: UnrealBasisMatrix, right: UnrealBasisMatrix): UnrealBasisMatrix {
  const result = new Array<number>(9).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      result[row * 3 + column] = finite(
        left[row * 3]! * right[column]!
        + left[row * 3 + 1]! * right[3 + column]!
        + left[row * 3 + 2]! * right[6 + column]!
      );
    }
  }
  return result as UnrealBasisMatrix;
}

function canonicalQuaternion(value: UnrealQuaternion): UnrealQuaternion {
  const length = Math.hypot(value.x, value.y, value.z, value.w);
  if (!Number.isFinite(length) || length <= 1e-9) throw new UnrealPlanError('INVALID_TRANSFORM', 'Rotation quaternion must be finite and nonzero.');
  const normalized = [value.x / length, value.y / length, value.z / length, value.w / length];
  const firstVectorComponent = normalized.find((component, index) => index < 3 && Math.abs(component) > 1e-12) ?? 0;
  const sign = normalized[3]! < 0 || (Math.abs(normalized[3]!) <= 1e-12 && firstVectorComponent < 0) ? -1 : 1;
  return {
    x: finite(sign * normalized[0]!),
    y: finite(sign * normalized[1]!),
    z: finite(sign * normalized[2]!),
    w: finite(sign * normalized[3]!)
  };
}

function quaternionMatrix(value: UnrealQuaternion): UnrealBasisMatrix {
  const { x, y, z, w } = canonicalQuaternion(value);
  return [
    finite(1 - 2 * (y * y + z * z)), finite(2 * (x * y - z * w)), finite(2 * (x * z + y * w)),
    finite(2 * (x * y + z * w)), finite(1 - 2 * (x * x + z * z)), finite(2 * (y * z - x * w)),
    finite(2 * (x * z - y * w)), finite(2 * (y * z + x * w)), finite(1 - 2 * (x * x + y * y))
  ];
}

function quaternionFromMatrix(matrix: UnrealBasisMatrix): UnrealQuaternion {
  const trace = matrix[0] + matrix[4] + matrix[8];
  let x: number;
  let y: number;
  let z: number;
  let w: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = 0.25 * s;
    x = (matrix[7] - matrix[5]) / s;
    y = (matrix[2] - matrix[6]) / s;
    z = (matrix[3] - matrix[1]) / s;
  } else if (matrix[0] > matrix[4] && matrix[0] > matrix[8]) {
    const s = Math.sqrt(1 + matrix[0] - matrix[4] - matrix[8]) * 2;
    w = (matrix[7] - matrix[5]) / s;
    x = 0.25 * s;
    y = (matrix[1] + matrix[3]) / s;
    z = (matrix[2] + matrix[6]) / s;
  } else if (matrix[4] > matrix[8]) {
    const s = Math.sqrt(1 + matrix[4] - matrix[0] - matrix[8]) * 2;
    w = (matrix[2] - matrix[6]) / s;
    x = (matrix[1] + matrix[3]) / s;
    y = 0.25 * s;
    z = (matrix[5] + matrix[7]) / s;
  } else {
    const s = Math.sqrt(1 + matrix[8] - matrix[0] - matrix[4]) * 2;
    w = (matrix[3] - matrix[1]) / s;
    x = (matrix[2] + matrix[6]) / s;
    y = (matrix[5] + matrix[7]) / s;
    z = 0.25 * s;
  }
  return canonicalQuaternion({ x, y, z, w });
}

function convertRotation(value: UnrealQuaternion, basis: UnrealBasisMatrix): UnrealQuaternion {
  return quaternionFromMatrix(multiplyBasis(multiplyBasis(basis, quaternionMatrix(value)), transposeBasis(basis)));
}

export function sourcePointToImportedMeshLocal(value: UnrealVector): UnrealVector {
  return applyBasis(SOURCE_TO_IMPORTED_MESH_BASIS, value, 100);
}

export function importedMeshLocalToSemanticWorld(value: UnrealVector): UnrealVector {
  return applyBasis(IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS, value);
}

export function sourcePointToUnrealSemantic(value: UnrealVector): UnrealVector {
  return applyBasis(NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS, value, 100);
}

export function sourceRotationToImportedMeshLocal(value: UnrealQuaternion): UnrealQuaternion {
  return convertRotation(value, SOURCE_TO_IMPORTED_MESH_BASIS);
}

export function sourceRotationToUnrealSemantic(value: UnrealQuaternion): UnrealQuaternion {
  return convertRotation(value, NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS);
}

export function sourceTransformToImportedMeshLocal(value: TransformSnapshot): UnrealTransform {
  return {
    locationCm: sourcePointToImportedMeshLocal(value.position),
    rotation: sourceRotationToImportedMeshLocal(value.rotation),
    scale: { x: finite(value.scale.x), y: finite(value.scale.z), z: finite(value.scale.y) }
  };
}

export function sourceTransformToUnrealSemantic(value: TransformSnapshot): UnrealTransform {
  return {
    locationCm: sourcePointToUnrealSemantic(value.position),
    rotation: sourceRotationToUnrealSemantic(value.rotation),
    scale: { x: finite(value.scale.z), y: finite(value.scale.x), z: finite(value.scale.y) }
  };
}

export function sanitizeUnrealName(value: string): string {
  const normalized = value.normalize('NFKD').replace(/[^A-Za-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!normalized || !/^[A-Za-z]/.test(normalized)) throw new UnrealPlanError('UNSAFE_UNREAL_NAME', `Unreal name is empty or reserved after normalization: ${value}`, 'path');
  if (/^(None|Default|Transient|Script|Engine|Game)$/i.test(normalized)) throw new UnrealPlanError('RESERVED_UNREAL_NAME', `Unreal name is reserved: ${value}`, 'path');
  return normalized;
}

export function deriveUnrealImportedMaterialAssetNames(materials: ReadonlyArray<ExportedGlbMaterialAudit>): string[] {
  const used = new Set<string>();
  return materials.map((material) => {
    const base = material.materialName;
    let assetName = base;
    let suffix = 1;
    while (used.has(assetName.toLocaleLowerCase('en-US'))) {
      assetName = `${base}${suffix}`;
      suffix += 1;
    }
    used.add(assetName.toLocaleLowerCase('en-US'));
    return assetName;
  });
}

export function deriveUnrealImportedAssetNameCandidates(
  productionMaterialId: string,
  materialInstanceId: string,
  semanticChannel: TextureChannel,
  sourcePackageTexturePath: string
): string[] {
  const stem = sourcePackageTexturePath.split('/').at(-1)!.replace(/\.[^.]+$/, '');
  const names = [stem, `${productionMaterialId}_${semanticChannel}`, `${materialInstanceId}_${semanticChannel}`];
  return [...new Set([...names, ...names.map(sanitizeUnrealName)])];
}

export function assertSafePackagePath(value: string): void {
  if (!value || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split('/').some((part) => part === '..' || part === '.' || part === '')) {
    throw new UnrealPlanError('UNSAFE_PACKAGE_PATH', `Package path is unsafe: ${value}`, 'path');
  }
}

function assertSafeUnrealDestination(value: string, root: string): void {
  if (!value.startsWith(`${root}/`) || value.includes('\\') || value.includes('..') || !/^\/Game\/[A-Za-z0-9_/]+$/.test(value)) {
    throw new UnrealPlanError('UNSAFE_UNREAL_DESTINATION', `Unreal destination is unsafe: ${value}`, 'path');
  }
}

function variantIdentity(variant: ProductionVariantManifest): string {
  return `${sanitizeUnrealName(variant.variantKey)}_${sanitizeUnrealName(variant.assetState)}`;
}

export function isUnrealExecutableProductionEvidence(manifest: AssetBuildManifestV3): boolean {
  const environment = manifest.renderEnvironment;
  const board = manifest.familyReview.board;
  return !(
    manifest.technicalEligibility !== 'passed'
    || manifest.approvalStatus !== 'eligible-for-review'
    || manifest.packageDisposition !== 'ordinary-review'
    || environment.provider !== 'asset-forge-browser-evidence'
    || board.providerClassification !== 'production-webgl'
    || board.renderEnvironment.provider !== 'browser-family-board-webgl'
    || !/(Chrome|Chromium|Edg|WebView|Tauri)/i.test(environment.runtime)
    || /node|vitest|fixture/i.test(environment.runtime)
  );
}

export function assertProductionEvidence(manifest: AssetBuildManifestV3): void {
  if (manifest.technicalEligibility !== 'passed' || manifest.approvalStatus !== 'eligible-for-review' || manifest.packageDisposition !== 'ordinary-review') {
    throw new UnrealPlanError('INELIGIBLE_PACKAGE', 'Only technically passed ordinary-review packages can produce an executable Unreal plan.', 'eligibility');
  }
  if (!isUnrealExecutableProductionEvidence(manifest)) {
    throw new UnrealPlanError('NON_PRODUCTION_EVIDENCE', 'Executable Unreal plans require the browser/Tauri production WebGL evidence and family-board providers.', 'eligibility');
  }
}

function validateVariant(variant: ProductionVariantManifest): void {
  if (variant.lods.length !== 3 || variant.lods.some((lod, index) => lod.level !== index)) {
    throw new UnrealPlanError('INVALID_LOD_RELATIONSHIP', `Variant ${variant.variantKey}/${variant.assetState} must contain ordered LOD0, LOD1, and LOD2.`);
  }
  if (variant.selection.assetState !== variant.assetState) throw new UnrealPlanError('INVALID_STATE_RELATIONSHIP', `Variant ${variant.variantKey} selection state differs from its manifest state.`);
  if ('construction' in variant.selection && variant.assetState !== 'complete') throw new UnrealPlanError('INVALID_STATE_RELATIONSHIP', 'Axe variants only support the complete state.');
  if ('configuration' in variant.selection && variant.selection.configuration === 'signal-beacon' && variant.assetState !== 'complete') throw new UnrealPlanError('INVALID_STATE_RELATIONSHIP', 'Beacon variants only support the complete state.');
}

interface ProductionRecipeDocument {
  spec: { family: { familyId: string; familySlug: string } };
  selectedCandidate: { id: string; familyId: string; seed: number };
}

function parseProductionRecipe(bytes: Uint8Array, manifest: AssetBuildManifestV3): ProductionRecipeDocument {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new UnrealPlanError('INVALID_RECIPE', 'Packaged recipe.json is not valid JSON.', 'schema');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UnrealPlanError('INVALID_RECIPE', 'Packaged recipe must be an object.', 'schema');
  const recipe = value as Partial<ProductionRecipeDocument>;
  const family = recipe.spec?.family;
  const candidate = recipe.selectedCandidate;
  if (!family || !candidate
    || family.familyId !== manifest.familyId
    || family.familySlug !== manifest.familySlug
    || candidate.id !== manifest.candidateId
    || candidate.familyId !== manifest.familyId
    || candidate.seed !== manifest.candidateSeed) {
    throw new UnrealPlanError('RECIPE_MANIFEST_MISMATCH', 'Recipe family or candidate identity differs from the authoritative manifest.', 'package');
  }
  return recipe as ProductionRecipeDocument;
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function sourceBoundsCenter(bounds: UnrealSourceBounds): UnrealVector {
  return {
    x: finite((bounds.minimum.x + bounds.maximum.x) / 2),
    y: finite((bounds.minimum.y + bounds.maximum.y) / 2),
    z: finite((bounds.minimum.z + bounds.maximum.z) / 2)
  };
}

function sourceBoundsExtents(bounds: UnrealSourceBounds): UnrealVector {
  return {
    x: finite((bounds.maximum.x - bounds.minimum.x) / 2),
    y: finite((bounds.maximum.y - bounds.minimum.y) / 2),
    z: finite((bounds.maximum.z - bounds.minimum.z) / 2)
  };
}

function transformSourceBounds(bounds: UnrealSourceBounds, basis: UnrealBasisMatrix): UnrealBounds {
  const corners = [
    ...[bounds.minimum.x, bounds.maximum.x].flatMap((x) =>
      [bounds.minimum.y, bounds.maximum.y].flatMap((y) =>
        [bounds.minimum.z, bounds.maximum.z].map((z) => applyBasis(basis, { x, y, z }, 100))))
  ];
  return {
    minimumCm: {
      x: finite(Math.min(...corners.map((point) => point.x))),
      y: finite(Math.min(...corners.map((point) => point.y))),
      z: finite(Math.min(...corners.map((point) => point.z)))
    },
    maximumCm: {
      x: finite(Math.max(...corners.map((point) => point.x))),
      y: finite(Math.max(...corners.map((point) => point.y))),
      z: finite(Math.max(...corners.map((point) => point.z)))
    }
  };
}

export function sourceBoundsToImportedMeshLocal(bounds: UnrealSourceBounds): UnrealBounds {
  return transformSourceBounds(bounds, SOURCE_TO_IMPORTED_MESH_BASIS);
}

export function sourceBoundsToUnrealSemantic(bounds: UnrealSourceBounds): UnrealBounds {
  return transformSourceBounds(bounds, NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS);
}

function rotateUnrealVector(value: UnrealVector, rotation: UnrealQuaternion): UnrealVector {
  return applyBasis(quaternionMatrix(rotation), value);
}

function transformUnrealPoint(point: UnrealVector, transform: UnrealTransform): UnrealVector {
  const scaled = {
    x: finite(point.x * transform.scale.x),
    y: finite(point.y * transform.scale.y),
    z: finite(point.z * transform.scale.z)
  };
  const rotated = rotateUnrealVector(scaled, transform.rotation);
  return {
    x: finite(rotated.x + transform.locationCm.x),
    y: finite(rotated.y + transform.locationCm.y),
    z: finite(rotated.z + transform.locationCm.z)
  };
}

export function transformUnrealBounds(bounds: UnrealBounds, transform: UnrealTransform): UnrealBounds {
  const corners = [
    ...[bounds.minimumCm.x, bounds.maximumCm.x].flatMap((x) =>
      [bounds.minimumCm.y, bounds.maximumCm.y].flatMap((y) =>
        [bounds.minimumCm.z, bounds.maximumCm.z].map((z) => transformUnrealPoint({ x, y, z }, transform))))
  ];
  return {
    minimumCm: {
      x: finite(Math.min(...corners.map((point) => point.x))),
      y: finite(Math.min(...corners.map((point) => point.y))),
      z: finite(Math.min(...corners.map((point) => point.z)))
    },
    maximumCm: {
      x: finite(Math.max(...corners.map((point) => point.x))),
      y: finite(Math.max(...corners.map((point) => point.y))),
      z: finite(Math.max(...corners.map((point) => point.z)))
    }
  };
}

export function importedMeshBoundsToSemanticWorld(bounds: UnrealBounds, rootLocationCm: UnrealVector): UnrealBounds {
  const corners = [
    ...[bounds.minimumCm.x, bounds.maximumCm.x].flatMap((x) =>
      [bounds.minimumCm.y, bounds.maximumCm.y].flatMap((y) =>
        [bounds.minimumCm.z, bounds.maximumCm.z].map((z) => {
          const rotated = importedMeshLocalToSemanticWorld({ x, y, z });
          return { x: finite(rotated.x + rootLocationCm.x), y: finite(rotated.y + rootLocationCm.y), z: finite(rotated.z + rootLocationCm.z) };
        })))
  ];
  return {
    minimumCm: {
      x: finite(Math.min(...corners.map((point) => point.x))),
      y: finite(Math.min(...corners.map((point) => point.y))),
      z: finite(Math.min(...corners.map((point) => point.z)))
    },
    maximumCm: {
      x: finite(Math.max(...corners.map((point) => point.x))),
      y: finite(Math.max(...corners.map((point) => point.y))),
      z: finite(Math.max(...corners.map((point) => point.z)))
    }
  };
}

function unrealBoundsCenter(bounds: UnrealBounds): UnrealVector {
  return {
    x: finite((bounds.minimumCm.x + bounds.maximumCm.x) / 2),
    y: finite((bounds.minimumCm.y + bounds.maximumCm.y) / 2),
    z: finite((bounds.minimumCm.z + bounds.maximumCm.z) / 2)
  };
}

function unrealBoundsExtents(bounds: UnrealBounds): UnrealVector {
  return {
    x: finite((bounds.maximumCm.x - bounds.minimumCm.x) / 2),
    y: finite((bounds.maximumCm.y - bounds.minimumCm.y) / 2),
    z: finite((bounds.maximumCm.z - bounds.minimumCm.z) / 2)
  };
}

function aggregateSourceBounds(parts: ReadonlyArray<ExportedGlbPartAudit>): UnrealSourceBounds {
  if (parts.length === 0) throw new UnrealPlanError('MISSING_GLB_PART', 'An assembly cannot be derived without source parts.', 'package');
  return {
    minimum: {
      x: finite(Math.min(...parts.map((part) => part.expectedSourceWorldBounds.minimum.x))),
      y: finite(Math.min(...parts.map((part) => part.expectedSourceWorldBounds.minimum.y))),
      z: finite(Math.min(...parts.map((part) => part.expectedSourceWorldBounds.minimum.z)))
    },
    maximum: {
      x: finite(Math.max(...parts.map((part) => part.expectedSourceWorldBounds.maximum.x))),
      y: finite(Math.max(...parts.map((part) => part.expectedSourceWorldBounds.maximum.y))),
      z: finite(Math.max(...parts.map((part) => part.expectedSourceWorldBounds.maximum.z)))
    }
  };
}

interface AuditedGlbSource {
  audit: ExportedGlbAudit;
  parts: Map<string, ExportedGlbPartAudit>;
}

async function auditGlbParts(
  bytes: Uint8Array,
  lod: ProductionVariantManifest['lods'][number],
  materials: ProductionMaterialRecord[]
): Promise<AuditedGlbSource> {
  let audit;
  try {
    audit = await assertExportedGlbIdentity(exactArrayBuffer(bytes), lod.identity, materials);
  } catch (error) {
    throw new UnrealPlanError('GLB_SOURCE_IDENTITY_MISMATCH', `Canonical GLB audit failed for ${lod.path}: ${error instanceof Error ? error.message : String(error)}`, 'package');
  }
  if (stableStringify(audit.metrics) !== stableStringify(lod.metrics)
    || stableStringify(audit.embeddedTextures) !== stableStringify(lod.embeddedTextures)
    || stableStringify(audit.texelDensity) !== stableStringify(lod.texelDensity)) {
    throw new UnrealPlanError('GLB_SOURCE_IDENTITY_MISMATCH', `Canonical GLB audit differs from the manifest at ${lod.path}.`, 'package');
  }
  const parts = new Map<string, ExportedGlbPartAudit>();
  for (const part of audit.parts) {
    if (parts.has(part.nodeName)) throw new UnrealPlanError('DUPLICATE_GLB_PART', `LOD source contains duplicate part identity: ${part.nodeName}`, 'package');
    parts.set(part.nodeName, part);
  }
  return { audit, parts };
}

function socketTarget(parts: string[], name: string): string {
  const key = name.toLowerCase();
  const preferences = /grip/.test(key)
    ? ['grip', 'haft', 'handle']
    : /impact|edge/.test(key)
      ? ['cutting', 'bevel', 'head', 'stone']
      : /placement|effect/.test(key)
        ? ['base', 'core', 'support']
        : /support/.test(key)
          ? ['brace', 'support', 'frame', 'deck']
          : ['deck', 'brace', 'base', 'frame'];
  return parts.find((part) => preferences.some((token) => part.toLowerCase().includes(token))) ?? parts[0]!;
}

function colliderTarget(parts: string[], collider: ColliderIdentityV3): string {
  const key = `${collider.name} ${collider.role}`.toLowerCase();
  const preferences = /haft|support/.test(key)
    ? ['haft', 'support']
    : /head|impact/.test(key)
      ? ['head', 'stone']
      : /base|foundation/.test(key)
        ? ['base', 'frame', 'platform', 'deck']
        : /post/.test(key)
          ? ['post']
          : [];
  return parts.find((part) => preferences.some((token) => part.toLowerCase().includes(token))) ?? parts[0]!;
}

function colliderTranslation(collider: ColliderIdentityV3, parts: string[]): UnrealColliderPlan {
  const shape = collider.type === 'box' ? 'box' : collider.type === 'capsule' ? 'capsule' : collider.type === 'cylinder' ? 'cylinder' : undefined;
  if (!shape) throw new UnrealPlanError('UNSUPPORTED_COLLIDER', `Unsupported Unreal collider type: ${collider.type}`);
  const collisionEnabled = !/effect|visual|emissive/i.test(collider.role);
  return {
    name: collider.name,
    role: collider.role,
    targetPartName: colliderTarget(parts, collider),
    shape,
    transform: sourceTransformToImportedMeshLocal(collider),
    dimensionsCm: sourcePointToImportedMeshLocal(collider.dimensions),
    collisionEnabled,
    implementation: !collisionEnabled ? 'excluded' : shape === 'cylinder' ? 'transform-aware-8-box-cylinder' : shape
  };
}

function productionMaterialForInstanceId(materials: ReadonlyArray<ProductionMaterialRecord>, materialInstanceId: string): ProductionMaterialRecord {
  const material = materials
    .filter((candidate) => materialInstanceId === candidate.id || materialInstanceId.startsWith(`${candidate.id}-`))
    .sort((left, right) => right.id.length - left.id.length)[0];
  if (!material) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `No declared texture set matches source material ${materialInstanceId}.`, 'material');
  return material;
}

export function deriveUnrealImportedSourceInventory(
  audit: ExportedGlbAudit,
  productionMaterials: ReadonlyArray<ProductionMaterialRecord>
): UnrealImportedSourceInventory {
  const materialAssetNames = deriveUnrealImportedMaterialAssetNames(audit.materials);
  return {
    meshes: audit.parts.map((part) => ({
      sourceNodeIndex: part.nodeIndex,
      sourceMeshIndex: part.meshIndex,
      assetName: part.nodeName,
      assetClass: 'StaticMesh'
    })),
    materials: audit.materials.map((material, index) => ({
      ...material,
      assetName: materialAssetNames[index]!,
      assetClass: 'Material'
    })),
    textureCandidateGroups: audit.embeddedTextures.map((texture) => {
      const productionMaterial = productionMaterialForInstanceId(productionMaterials, texture.materialInstanceId);
      return {
        imageIndex: texture.imageIndex,
        textureIndex: texture.textureIndex,
        gltfMaterialIndex: texture.materialIndex,
        materialInstanceId: texture.materialInstanceId,
        semanticChannel: texture.semanticChannel,
        sourcePackageTexturePath: texture.sourcePackageTexturePath,
        assetClass: 'Texture2D',
        acceptedAssetNameCandidates: deriveUnrealImportedAssetNameCandidates(
          productionMaterial.id,
          texture.materialInstanceId,
          texture.semanticChannel,
          texture.sourcePackageTexturePath
        )
      };
    })
  };
}

function textureTranslation(
  material: ProductionMaterialRecord,
  materialInstanceId: string,
  channel: ProductionMaterialRecord['channels'][number],
  sourceImportDestination: string,
  destinationRoot: string
): UnrealTexturePlan {
  assertSafePackagePath(channel.path);
  const nativeRequired = channel.channel !== 'roughness' && channel.channel !== 'metallic';
  const result: UnrealTexturePlan = {
    materialInstanceId,
    canonicalChannel: channel.channel,
    nativeChannel: channel.channel,
    nativeRequired,
    channelDisposition: nativeRequired ? 'native-import-required' : 'canonical-package-only',
    packagePath: channel.path,
    checksum: channel.checksum,
    sourceImportDestination,
    importedAssetNameCandidates: deriveUnrealImportedAssetNameCandidates(material.id, materialInstanceId, channel.channel, channel.path),
    nativeDestination: nativeRequired
      ? `${destinationRoot}/Textures/T_${sanitizeUnrealName(materialInstanceId)}_${sanitizeUnrealName(channel.channel)}`
      : null,
    expectedTextureSetId: material.id,
    width: channel.width,
    height: channel.height,
    bitDepth: channel.bitDepth,
    srgb: channel.channel === 'base-color' || channel.channel === 'emissive',
    compression: channel.channel === 'normal' ? 'normal-map' : ['metallic', 'roughness', 'ambient-occlusion', 'metallic-roughness'].includes(channel.channel) ? 'masks' : 'default',
    samplerType: channel.channel === 'normal' ? 'normal' : channel.channel === 'base-color' || channel.channel === 'emissive' ? 'color' : 'masks',
    greenChannel: channel.channel === 'normal' ? 'flip-for-directx' : 'unchanged',
    sourceMaterialProperty: channel.channel
  };
  if (channel.channel === 'metallic-roughness') result.packedChannels = { red: 'unused', green: 'roughness', blue: 'metallic' };
  return result;
}

function assertUniqueCaseInsensitive(values: string[], code: string, label: string): void {
  const seen = new Map<string, string>();
  for (const value of values) {
    const folded = value.toLocaleLowerCase('en-US');
    const previous = seen.get(folded);
    if (previous) throw new UnrealPlanError(code, `${label} collides case-insensitively: ${previous} / ${value}`, 'relationship');
    seen.set(folded, value);
  }
}

function vectorWithinTolerance(left: UnrealVector, right: UnrealVector, tolerance: number): boolean {
  return (['x', 'y', 'z'] as const).every((axis) => Math.abs(left[axis] - right[axis]) <= tolerance);
}

function boundsWithinTolerance(left: UnrealBounds, right: UnrealBounds, tolerance: number): boolean {
  return vectorWithinTolerance(left.minimumCm, right.minimumCm, tolerance)
    && vectorWithinTolerance(left.maximumCm, right.maximumCm, tolerance);
}

function verifySuccessfulAssemblySnapshot(assembly: UnrealVerificationSummary['assemblies'][number]): void {
  const tolerance = assembly.sourceToNativeToleranceCm;
  const expectedImportedFromSource = sourceBoundsToImportedMeshLocal(assembly.sourceAggregateBounds);
  const expectedSemanticFromImported = transformUnrealBounds(assembly.expectedImportedMeshAggregateBounds, assembly.rootTransform);
  const derivedForward = rotateUnrealVector({ x: 0, y: 1, z: 0 }, assembly.rootTransform.rotation);
  const derivedUp = rotateUnrealVector({ x: 0, y: 0, z: 1 }, assembly.rootTransform.rotation);
  const derivedLeft = rotateUnrealVector({ x: 1, y: 0, z: 0 }, assembly.rootTransform.rotation);
  const semanticDirectionsMatch = vectorWithinTolerance(assembly.finalSemanticForwardVector, assembly.actualSemanticForwardVector, tolerance)
    && vectorWithinTolerance(assembly.finalSemanticUpVector, assembly.actualSemanticUpVector, tolerance)
    && vectorWithinTolerance(assembly.finalSemanticLeftVector, assembly.actualSemanticLeftVector, tolerance)
    && vectorWithinTolerance(assembly.actualSemanticForwardVector, derivedForward, tolerance)
    && vectorWithinTolerance(assembly.actualSemanticUpVector, derivedUp, tolerance)
    && vectorWithinTolerance(assembly.actualSemanticLeftVector, derivedLeft, tolerance);
  const sourceNames = assembly.sourceParts.map((part) => part.partName);
  const nativeNames = assembly.nativeParts.map((part) => part.partName);
  assertUniqueCaseInsensitive(sourceNames, 'INVALID_SUCCESS_VERIFICATION', 'Assembly source part identity');
  assertUniqueCaseInsensitive(nativeNames, 'INVALID_SUCCESS_VERIFICATION', 'Assembly native part identity');
  if (stableStringify(sourceNames) !== stableStringify(nativeNames)) {
    throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', `Assembly ${assembly.rootId} source/native part identities or ordering differ.`);
  }
  if (assembly.dispositionResult !== 'matched'
    || assembly.directionalWitnessResult !== 'matched'
    || assembly.meshLocalTransformDisposition !== 'baked-into-imported-mesh'
    || stableStringify(assembly.rootSemanticCorrection) !== stableStringify(UNREAL_COORDINATE_SYSTEM.importedMeshToSemanticRootCorrection)
    || !semanticDirectionsMatch
    || !boundsWithinTolerance(expectedImportedFromSource, assembly.expectedImportedMeshAggregateBounds, tolerance)
    || !boundsWithinTolerance(assembly.expectedImportedMeshAggregateBounds, assembly.actualImportedMeshAggregateBounds, tolerance)
    || !boundsWithinTolerance(expectedSemanticFromImported, assembly.expectedSemanticWorldAggregateBounds, tolerance)
    || !boundsWithinTolerance(assembly.expectedSemanticWorldAggregateBounds, assembly.actualSemanticWorldAggregateBounds, tolerance)) {
    throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', `Assembly ${assembly.rootId} aggregate source/native bounds differ.`);
  }
  for (const [index, source] of assembly.sourceParts.entries()) {
    const native = assembly.nativeParts[index]!;
    const actualImportedBounds = transformUnrealBounds(native.meshBounds, native.actorLocalTransform);
    const actualSemanticBounds = transformUnrealBounds(actualImportedBounds, assembly.rootTransform);
    const importedMeshCenter = unrealBoundsCenter(actualImportedBounds);
    const importedMeshExtents = unrealBoundsExtents(actualImportedBounds);
    const semanticWorldCenter = unrealBoundsCenter(actualSemanticBounds);
    const semanticWorldExtents = unrealBoundsExtents(actualSemanticBounds);
    const sourceBounds: UnrealSourceBounds = {
      minimum: {
        x: source.sourceCenterMeters.x - source.sourceExtentsMeters.x,
        y: source.sourceCenterMeters.y - source.sourceExtentsMeters.y,
        z: source.sourceCenterMeters.z - source.sourceExtentsMeters.z
      },
      maximum: {
        x: source.sourceCenterMeters.x + source.sourceExtentsMeters.x,
        y: source.sourceCenterMeters.y + source.sourceExtentsMeters.y,
        z: source.sourceCenterMeters.z + source.sourceExtentsMeters.z
      }
    };
    const expectedImportedBounds = sourceBoundsToImportedMeshLocal(sourceBounds);
    const expectedSemanticBounds = transformUnrealBounds(expectedImportedBounds, assembly.rootTransform);
    if (!vectorWithinTolerance(unrealBoundsCenter(expectedImportedBounds), source.expectedImportedMeshCenterCm, tolerance)
      || !vectorWithinTolerance(unrealBoundsExtents(expectedImportedBounds), source.expectedImportedMeshExtentsCm, tolerance)
      || !vectorWithinTolerance(unrealBoundsCenter(expectedSemanticBounds), source.expectedSemanticWorldCenterCm, tolerance)
      || !vectorWithinTolerance(unrealBoundsExtents(expectedSemanticBounds), source.expectedSemanticWorldExtentsCm, tolerance)
      || !vectorWithinTolerance(source.expectedImportedMeshCenterCm, native.importedMeshCenterCm, tolerance)
      || !vectorWithinTolerance(source.expectedImportedMeshExtentsCm, native.importedMeshExtentsCm, tolerance)
      || !vectorWithinTolerance(source.expectedSemanticWorldCenterCm, native.semanticWorldCenterCm, tolerance)
      || !vectorWithinTolerance(source.expectedSemanticWorldExtentsCm, native.semanticWorldExtentsCm, tolerance)
      || !vectorWithinTolerance(importedMeshCenter, native.importedMeshCenterCm, tolerance)
      || !vectorWithinTolerance(importedMeshExtents, native.importedMeshExtentsCm, tolerance)
      || !vectorWithinTolerance(semanticWorldCenter, native.semanticWorldCenterCm, tolerance)
      || !vectorWithinTolerance(semanticWorldExtents, native.semanticWorldExtentsCm, tolerance)) {
      throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', `Assembly ${assembly.rootId} part ${source.partName} bounds differ.`);
    }
  }
}

function assertPlanRelationships(plan: UnrealImportPlan): void {
  if (stableStringify(plan.requiredCapabilities) !== stableStringify(requiredCapabilities)) throw new UnrealPlanError('UNSUPPORTED_UNREAL_CAPABILITY', 'Import plan capabilities must exactly match adapter v1.2.', 'capability');
  if (stableStringify(plan.allowedConflictPolicies) !== stableStringify(['fail', 'verified-reuse', 'deterministic-replacement'])) throw new UnrealPlanError('INVALID_CONFLICT_POLICY_SET', 'Import plan conflict policies must exactly match adapter v1.2.', 'relationship');
  if (stableStringify(plan.execution.orderedStages) !== stableStringify(orderedStages)) throw new UnrealPlanError('INVALID_STAGE_ORDER', 'Import plan stages must exactly match adapter v1.2.', 'relationship');
  if (stableStringify(plan.coordinateSystem) !== stableStringify(UNREAL_COORDINATE_SYSTEM)) throw new UnrealPlanError('INVALID_COORDINATE_SYSTEM', 'Import plan coordinate bases must exactly match adapter v1.2.', 'relationship');
  const destinations = [
    ...plan.materials.flatMap((material) => [
      material.parentDestination,
      material.destination,
      ...material.channels.flatMap((channel) => channel.nativeDestination ? [channel.nativeDestination] : [])
    ]),
    ...plan.assets.flatMap((asset) => [...asset.parts.map((part) => part.destination), ...asset.lods.map((lod) => lod.importDestination)])
  ];
  const referencedDestinations = plan.materials.map((material) => material.sourceImportDestination);
  for (const destination of [...destinations, ...referencedDestinations]) assertSafeUnrealDestination(destination, plan.destinationRoot);
  assertUniqueCaseInsensitive(destinations, 'DUPLICATE_DESTINATION', 'Unreal destination');
  assertUniqueCaseInsensitive(plan.packageEntries.map((entry) => entry.path), 'DUPLICATE_PACKAGE_ENTRY', 'Package entry');

  const packageEntries = new Map(plan.packageEntries.map((entry) => [entry.path, entry]));
  for (const required of ['manifest.json', 'recipe.json', ...Object.values(UNREAL_CONTRACT_PACKAGE_PATHS)]) {
    if (!packageEntries.has(required)) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', `Required executable contract entry is missing: ${required}`, 'package');
  }
  const materialIds = new Set(plan.materials.map((material) => material.materialInstanceId));
  assertUniqueCaseInsensitive([...materialIds], 'DUPLICATE_MATERIAL_IDENTITY', 'Material identity');
  for (const material of plan.materials) {
    const channels = material.channels.map((channel) => channel.canonicalChannel);
    if (new Set(channels).size !== channels.length) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Material ${material.materialInstanceId} repeats a channel.`, 'material');
    const expectedChannels: TextureChannel[] = ['base-color', 'normal', 'roughness', 'metallic', 'ambient-occlusion', 'metallic-roughness'];
    if (material.emissive.enabled) expectedChannels.push('emissive');
    if (stableStringify([...channels].sort()) !== stableStringify(expectedChannels.sort())) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Material ${material.materialInstanceId} does not contain the exact canonical channel set.`, 'material');
    const emissiveChannel = channels.includes('emissive');
    if (material.emissive.enabled !== emissiveChannel || material.emissive.outputMultiplier !== (emissiveChannel ? 1 : 0)) {
      throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Material ${material.materialInstanceId} emissive state differs from its channel inventory.`, 'material');
    }
    for (const channel of material.channels) {
      const nativeRequired = channel.canonicalChannel !== 'roughness' && channel.canonicalChannel !== 'metallic';
      if (channel.nativeRequired !== nativeRequired || channel.channelDisposition !== (nativeRequired ? 'native-import-required' : 'canonical-package-only')) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Material ${material.materialInstanceId}/${channel.canonicalChannel} has the wrong native disposition.`, 'material');
      if (channel.materialInstanceId !== material.materialInstanceId || (nativeRequired ? !channel.nativeDestination : channel.nativeDestination !== null)) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Material ${material.materialInstanceId}/${channel.canonicalChannel} has the wrong native destination relationship.`, 'material');
      const entry = packageEntries.get(channel.packagePath);
      if (!entry || entry.role !== 'texture' || entry.checksum !== channel.checksum) throw new UnrealPlanError('INVALID_PACKAGE_RELATIONSHIP', `Texture entry differs for ${channel.packagePath}.`, 'package');
      if (channel.expectedTextureSetId !== material.textureSetId || channel.sourceImportDestination !== material.sourceImportDestination) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Texture identity differs for ${material.materialInstanceId}/${channel.canonicalChannel}.`, 'material');
    }
  }
  const placementIds = plan.assets.map((asset) => asset.placementId);
  assertUniqueCaseInsensitive(placementIds, 'DUPLICATE_PLACEMENT_ID', 'Placement identity');
  const actorLabels: string[] = [];
  for (const asset of plan.assets) {
    if (!asset.placementId.startsWith(plan.managedActorPrefix)) throw new UnrealPlanError('INVALID_ACTOR_SCOPE', `Placement identity is outside the managed actor scope: ${asset.placementId}.`);
    if (asset.selection.assetState !== asset.assetState) throw new UnrealPlanError('INVALID_STATE_RELATIONSHIP', `Asset selection differs from ${asset.placementId}.`);
    const expectedVariantKey = 'construction' in asset.selection
      ? `${asset.selection.construction}-${asset.selection.condition}`
      : asset.selection.configuration;
    if (asset.variantKey !== expectedVariantKey) throw new UnrealPlanError('INVALID_VARIANT_RELATIONSHIP', `Asset variant differs from its production selection: ${asset.placementId}.`);
    const rootParts = asset.parts.filter((part) => part.relationship === 'root');
    if (rootParts.length !== 1 || rootParts[0]!.name !== asset.assemblyRoot.rootPartName || rootParts[0]!.actorLabel !== asset.assemblyRoot.actorLabel || rootParts[0]!.parentActorLabel !== null) {
      throw new UnrealPlanError('INVALID_ASSEMBLY_RELATIONSHIP', `Asset ${asset.placementId} must have one exact assembly root.`);
    }
    const partNames = new Set(asset.parts.map((part) => part.name));
    if (asset.assemblyValidation.meshLocalTransformDisposition !== asset.parts[0]!.transformDisposition
      || asset.assemblyRoot.meshLocalTransformDisposition !== asset.assemblyValidation.meshLocalTransformDisposition
      || asset.parts.some((part) => part.transformDisposition !== asset.assemblyValidation.meshLocalTransformDisposition)) {
      throw new UnrealPlanError('INVALID_TRANSFORM_DISPOSITION', `Asset ${asset.placementId} must use one exact static-family transform disposition.`);
    }
    if (stableStringify(asset.assemblyRoot.rootSemanticCorrection) !== stableStringify(UNREAL_COORDINATE_SYSTEM.importedMeshToSemanticRootCorrection)
      || stableStringify(asset.assemblyRoot.placementTransform.rotation) !== stableStringify(ROOT_SEMANTIC_ROTATION)
      || stableStringify(asset.assemblyRoot.placementTransform.scale) !== stableStringify({ x: 1, y: 1, z: 1 })
      || stableStringify(asset.assemblyRoot.finalSemanticForwardVector) !== stableStringify({ x: 1, y: 0, z: 0 })
      || stableStringify(asset.assemblyRoot.finalSemanticUpVector) !== stableStringify({ x: 0, y: 0, z: 1 })
      || stableStringify(asset.assemblyRoot.finalSemanticLeftVector) !== stableStringify({ x: 0, y: -1, z: 0 })) {
      throw new UnrealPlanError('INVALID_SEMANTIC_ROOT_CORRECTION', 'Assembly root must apply the exact semantic correction once.');
    }
    if (stableStringify(asset.assemblyValidation.parts.map((part) => part.partName)) !== stableStringify(asset.parts.map((part) => part.name))) {
      throw new UnrealPlanError('INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP', `Asset ${asset.placementId} assembly-bound part inventory differs.`);
    }
    const expectedImportedAggregateBounds = sourceBoundsToImportedMeshLocal(asset.assemblyValidation.sourceAggregateBounds);
    const expectedSemanticAggregateBounds = importedMeshBoundsToSemanticWorld(expectedImportedAggregateBounds, asset.assemblyRoot.placementTransform.locationCm);
    if (stableStringify(asset.assemblyValidation.expectedImportedMeshAggregateBounds) !== stableStringify(expectedImportedAggregateBounds)
      || stableStringify(asset.assemblyValidation.expectedSemanticWorldAggregateBounds) !== stableStringify(expectedSemanticAggregateBounds)) {
      throw new UnrealPlanError('INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP', 'Assembly aggregate bounds do not match the declared coordinate conversion.');
    }
    assertUniqueCaseInsensitive(asset.parts.map((part) => part.name), 'DUPLICATE_PART_IDENTITY', `Part identity for ${asset.placementId}`);
    assertUniqueCaseInsensitive(asset.sockets.map((socket) => socket.name), 'DUPLICATE_SOCKET_IDENTITY', `Socket identity for ${asset.placementId}`);
    assertUniqueCaseInsensitive(asset.colliders.map((collider) => collider.name), 'DUPLICATE_COLLIDER_IDENTITY', `Collider identity for ${asset.placementId}`);
    const referencedMaterialIds = [...new Set(asset.parts.flatMap((part) => part.materialInstanceIds))].sort();
    if (stableStringify([...asset.materialInstanceIds].sort()) !== stableStringify(referencedMaterialIds)) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Asset material inventory differs from its parts: ${asset.placementId}.`, 'material');
    for (const part of asset.parts) {
      actorLabels.push(part.actorLabel);
      if (part.relationship === 'child' && part.parentActorLabel !== asset.assemblyRoot.actorLabel) throw new UnrealPlanError('INVALID_ASSEMBLY_RELATIONSHIP', `Child ${part.actorLabel} has the wrong parent.`);
      if (part.materialInstanceIds.some((id) => !materialIds.has(id))) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Part ${part.name} references an unknown material.`, 'material');
      if (part.lodSources.map((source) => source.level).join(',') !== '0,1,2' || part.lodSources.some((source) => source.fallback !== (source.sourceLod !== source.level))) {
        throw new UnrealPlanError('INVALID_LOD_RELATIONSHIP', `Part ${part.name} has an invalid LOD source relationship.`);
      }
      const sourceLod0 = part.lodSources[0]!;
      const exactLod0Projection = {
        sourceNodeTransform: sourceLod0.sourceNodeTransform,
        sourceWorldTransform: sourceLod0.sourceWorldTransform,
        sourceLocalBounds: sourceLod0.sourceLocalBounds,
        expectedSourceWorldBounds: sourceLod0.expectedSourceWorldBounds,
        expectedImportedMeshBounds: sourceLod0.expectedImportedMeshBounds,
        transformChecksum: sourceLod0.sourceTransformChecksum
      };
      if (stableStringify({
        sourceNodeTransform: part.sourceNodeTransform,
        sourceWorldTransform: part.sourceWorldTransform,
        sourceLocalBounds: part.sourceLocalBounds,
        expectedSourceWorldBounds: part.expectedSourceWorldBounds,
        expectedImportedMeshBounds: part.expectedImportedMeshBounds,
        transformChecksum: part.transformChecksum
      }) !== stableStringify(exactLod0Projection)) throw new UnrealPlanError('INVALID_TRANSFORM_RELATIONSHIP', `Part ${part.name} does not preserve its exact LOD0 transform provenance.`);
      const expectedImportedPartBounds = sourceBoundsToImportedMeshLocal(part.expectedSourceWorldBounds);
      const expectedSemanticPartBounds = importedMeshBoundsToSemanticWorld(expectedImportedPartBounds, asset.assemblyRoot.placementTransform.locationCm);
      const assemblyPart = asset.assemblyValidation.parts.find((candidate) => candidate.partName === part.name);
      if (stableStringify(part.expectedImportedMeshBounds) !== stableStringify(expectedImportedPartBounds)
        || stableStringify(part.expectedSemanticWorldBounds) !== stableStringify(expectedSemanticPartBounds)
        || !assemblyPart
        || stableStringify(assemblyPart.expectedImportedMeshCenterCm) !== stableStringify(unrealBoundsCenter(expectedImportedPartBounds))
        || stableStringify(assemblyPart.expectedImportedMeshExtentsCm) !== stableStringify(unrealBoundsExtents(expectedImportedPartBounds))
        || stableStringify(assemblyPart.expectedSemanticWorldCenterCm) !== stableStringify(unrealBoundsCenter(expectedSemanticPartBounds))
        || stableStringify(assemblyPart.expectedSemanticWorldExtentsCm) !== stableStringify(unrealBoundsExtents(expectedSemanticPartBounds))) {
        throw new UnrealPlanError('INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP', 'Part bounds do not match the declared imported and semantic coordinate conversions.');
      }
      if (stableStringify([...part.materialInstanceIds].sort()) !== stableStringify(sourceLod0.sourceMaterialBindings.map((binding) => binding.materialName).sort())) {
        throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `Part ${part.name} material bindings differ from its GLB source.`, 'material');
      }
      if (part.transformDisposition === 'baked-into-imported-mesh' && stableStringify(part.actorLocalTransform) !== stableStringify(identityTransform)) {
        throw new UnrealPlanError('DOUBLE_TRANSFORM_RISK', `Baked part ${part.name} must use an identity actor-local transform.`);
      }
      if (part.transformDisposition === 'actor-local-transform' && stableStringify(part.actorLocalTransform) !== stableStringify(sourceTransformToImportedMeshLocal(part.sourceWorldTransform.transform))) {
        throw new UnrealPlanError('MISSING_SOURCE_TRANSFORM', `Actor-local part ${part.name} must apply its converted source-world transform exactly once.`);
      }
    }
    if (asset.lods.map((lod) => lod.level).join(',') !== '0,1,2') throw new UnrealPlanError('INVALID_LOD_RELATIONSHIP', `Asset ${asset.placementId} has invalid LOD ordering.`);
    for (const lod of asset.lods) {
      const entry = packageEntries.get(lod.packagePath);
      if (!entry || entry.role !== 'lod-source' || entry.checksum !== lod.checksum) throw new UnrealPlanError('INVALID_PACKAGE_RELATIONSHIP', `LOD entry differs for ${lod.packagePath}.`, 'package');
      const inventory = lod.importedSourceInventory;
      const expectedMeshes = asset.parts.flatMap((part) => {
        const source = part.lodSources[lod.level]!;
        return source.sourceLod === lod.level ? [{
          sourceNodeIndex: source.sourceNodeIndex,
          sourceMeshIndex: source.sourceMeshIndex,
          assetName: source.sourceMeshName,
          assetClass: 'StaticMesh' as const
        }] : [];
      });
      if (stableStringify(inventory.meshes) !== stableStringify(expectedMeshes)) {
        throw new UnrealPlanError('INVALID_SOURCE_INVENTORY_RELATIONSHIP', `Imported mesh inventory differs from exact LOD${lod.level} sources for ${asset.placementId}.`, 'relationship');
      }
      assertUniqueCaseInsensitive(inventory.meshes.map((mesh) => mesh.assetName), 'DUPLICATE_SOURCE_ASSET_NAME', `Imported LOD${lod.level} mesh asset name`);

      if (inventory.materials.some((material, index) => material.gltfMaterialIndex !== index || !materialIds.has(material.materialName))) {
        throw new UnrealPlanError('INVALID_SOURCE_INVENTORY_RELATIONSHIP', `Imported material inventory has a non-canonical GLTF index or material identity for ${asset.placementId}/LOD${lod.level}.`, 'material');
      }
      const expectedMaterialAssetNames = deriveUnrealImportedMaterialAssetNames(inventory.materials);
      if (stableStringify(inventory.materials.map((material) => material.assetName)) !== stableStringify(expectedMaterialAssetNames)) {
        throw new UnrealPlanError('INVALID_SOURCE_INVENTORY_RELATIONSHIP', `Imported material asset-name suffixes differ for ${asset.placementId}/LOD${lod.level}.`, 'material');
      }
      assertUniqueCaseInsensitive(inventory.materials.map((material) => material.assetName), 'DUPLICATE_SOURCE_ASSET_NAME', `Imported LOD${lod.level} material asset name`);

      const textureIndices = inventory.textureCandidateGroups.map((group) => String(group.textureIndex));
      const imageIndices = inventory.textureCandidateGroups.map((group) => String(group.imageIndex));
      const materialChannelRelationships = inventory.textureCandidateGroups.map((group) => `${group.gltfMaterialIndex}\u0000${group.materialInstanceId}\u0000${group.semanticChannel}`);
      if (new Set(textureIndices).size !== textureIndices.length
        || new Set(imageIndices).size !== imageIndices.length
        || new Set(materialChannelRelationships).size !== materialChannelRelationships.length) {
        throw new UnrealPlanError('INVALID_SOURCE_INVENTORY_RELATIONSHIP', `Imported texture inventory repeats an embedded relationship for ${asset.placementId}/LOD${lod.level}.`, 'material');
      }
      for (const group of inventory.textureCandidateGroups) {
        const sourceMaterial = inventory.materials[group.gltfMaterialIndex];
        const material = plan.materials.find((candidate) => candidate.materialInstanceId === group.materialInstanceId || candidate.textureSetId === group.materialInstanceId);
        const channel = material?.channels.find((candidate) => candidate.canonicalChannel === group.semanticChannel);
        const expectedCandidates = material ? deriveUnrealImportedAssetNameCandidates(
          material.textureSetId,
          group.materialInstanceId,
          group.semanticChannel,
          group.sourcePackageTexturePath
        ) : [];
        if (!sourceMaterial
          || sourceMaterial.gltfMaterialIndex !== group.gltfMaterialIndex
          || sourceMaterial.materialRecipeId !== group.materialInstanceId
          || !channel
          || channel.packagePath !== group.sourcePackageTexturePath
          || stableStringify(expectedCandidates) !== stableStringify(group.acceptedAssetNameCandidates)) {
          throw new UnrealPlanError('INVALID_SOURCE_INVENTORY_RELATIONSHIP', `Imported texture relationship differs for ${asset.placementId}/LOD${lod.level} material ${group.gltfMaterialIndex}/${group.semanticChannel}.`, 'material');
        }
      }
    }
    if (asset.sockets.some((socket) => !partNames.has(socket.anchorPartName)) || asset.colliders.some((collider) => !partNames.has(collider.targetPartName))) {
      throw new UnrealPlanError('INVALID_PART_RELATIONSHIP', `Socket or collider targets an unknown part in ${asset.placementId}.`);
    }
  }
  assertUniqueCaseInsensitive(actorLabels, 'DUPLICATE_ACTOR_LABEL', 'Actor label');
}

async function computedPlanChecksum(plan: UnrealImportPlan): Promise<string> {
  const copy = structuredClone(plan);
  copy.integrity.planChecksum = '';
  return sha256Hex(stableStringify(copy));
}

export async function createUnrealImportPlan(manifest: AssetBuildManifestV3, entries: ReadonlyMap<string, Uint8Array>, options: UnrealPlanOptions = {}): Promise<UnrealImportPlan> {
  const manifestSchema = validateBuildManifestV3JsonSchema(manifest);
  if (!manifestSchema.valid) throw new UnrealPlanError('INVALID_MANIFEST_SCHEMA', `AssetBuildManifest v3 schema validation failed: ${manifestSchema.issues.join('; ')}`, 'schema');
  if (manifest.schemaVersion !== '3.0' || manifest.manifestContractVersion !== '3.0.0') throw new UnrealPlanError('UNSUPPORTED_MANIFEST_VERSION', 'Unreal adapter requires AssetBuildManifest v3.0 / contract 3.0.0.', 'schema');
  assertProductionEvidence(manifest);
  if (!/unreal|engine-neutral/i.test(manifest.targetProfile)) throw new UnrealPlanError('UNSUPPORTED_TARGET_PROFILE', `Unreal adapter rejects target profile ${manifest.targetProfile}.`, 'eligibility');
  const available = new Set(options.capabilities ?? requiredCapabilities);
  const missing = requiredCapabilities.filter((capability) => !available.has(capability));
  if (missing.length || available.size !== requiredCapabilities.length) throw new UnrealPlanError('UNSUPPORTED_UNREAL_CAPABILITY', `Unreal capabilities must exactly match: ${requiredCapabilities.join(', ')}.`, 'capability');

  const manifestBytes = entries.get('manifest.json');
  const recipeBytes = entries.get('recipe.json');
  if (!manifestBytes || !recipeBytes) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', 'manifest.json and recipe.json are required.', 'package');
  const packagedManifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as AssetBuildManifestV3;
  if (stableStringify(packagedManifest) !== stableStringify(manifest)) throw new UnrealPlanError('MANIFEST_IDENTITY_MISMATCH', 'Packaged manifest differs from the plan source manifest.', 'package');
  for (const contractPath of Object.values(UNREAL_CONTRACT_PACKAGE_PATHS)) if (!entries.has(contractPath)) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', `Missing packaged contract schema: ${contractPath}`, 'package');

  const familyName = sanitizeUnrealName(manifest.familySlug);
  const buildName = sanitizeUnrealName(manifest.buildId);
  parseProductionRecipe(recipeBytes, manifest);
  const destinationRoot = `/Game/AssetForgeImports/${familyName}/${buildName}`;
  const assets: UnrealAssetPlan[] = [];
  for (const [assetIndex, variant] of manifest.variants.entries()) {
    validateVariant(variant);
    const identity = variantIdentity(variant);
    const lod0 = variant.lods[0];
    const parsedLods: AuditedGlbSource[] = [];
    const variantMaterials = manifest.materials.filter((material) => variant.materialIds.includes(material.id));
    for (const lod of variant.lods) {
      assertSafePackagePath(lod.path);
      const bytes = entries.get(lod.path);
      if (!bytes) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', `Missing package entry: ${lod.path}`, 'package');
      if (await sha256Hex(bytes) !== lod.checksum) throw new UnrealPlanError('CHECKSUM_MISMATCH', `Checksum mismatch: ${lod.path}`, 'package');
      const parsed = await auditGlbParts(bytes, lod, variantMaterials);
      const triangles = [...parsed.parts.values()].reduce((sum, metric) => sum + metric.triangleCount, 0);
      const vertices = [...parsed.parts.values()].reduce((sum, metric) => sum + metric.vertexCount, 0);
      if (triangles !== lod.metrics.triangleCount || vertices !== lod.metrics.vertexCount) throw new UnrealPlanError('GLB_METRIC_MISMATCH', `GLB inventory differs from manifest at ${lod.path}.`, 'package');
      parsedLods.push(parsed);
    }
    const placementId = `AF_${familyName}_${buildName}_${identity}`;
    const placementTransform: UnrealTransform = {
      locationCm: { x: finite(assetIndex * 300), y: 0, z: 0 },
      rotation: structuredClone(ROOT_SEMANTIC_ROTATION),
      scale: { x: 1, y: 1, z: 1 }
    };
    const rootPartName = lod0.identity.meshMaterialBindings[0]?.meshName;
    if (!rootPartName) throw new UnrealPlanError('MISSING_GLB_PART', `LOD0 has no root part for ${identity}.`, 'relationship');
    for (const binding of lod0.identity.meshMaterialBindings) {
      if (!parsedLods[0]!.parts.has(binding.meshName)) throw new UnrealPlanError('MISSING_GLB_PART', `LOD0 source is missing required part ${binding.meshName}.`, 'package');
    }
    const parts: UnrealPartPlan[] = lod0.identity.meshMaterialBindings.map((binding, partIndex) => ({
      name: binding.meshName,
      destination: `${destinationRoot}/Meshes/SM_${identity}_${sanitizeUnrealName(binding.meshName)}`,
      actorLabel: partIndex === 0 ? placementId : `${placementId}__${sanitizeUnrealName(binding.meshName)}`,
      relationship: partIndex === 0 ? 'root' : 'child',
      parentActorLabel: partIndex === 0 ? null : placementId,
      transformDisposition: 'baked-into-imported-mesh',
      sourceNodeTransform: structuredClone(parsedLods[0]!.parts.get(binding.meshName)!.sourceNodeTransform),
      sourceWorldTransform: structuredClone(parsedLods[0]!.parts.get(binding.meshName)!.sourceWorldTransform),
      sourceLocalBounds: structuredClone(parsedLods[0]!.parts.get(binding.meshName)!.sourceLocalBounds),
      expectedSourceWorldBounds: structuredClone(parsedLods[0]!.parts.get(binding.meshName)!.expectedSourceWorldBounds),
      expectedImportedMeshBounds: sourceBoundsToImportedMeshLocal(parsedLods[0]!.parts.get(binding.meshName)!.expectedSourceWorldBounds),
      expectedSemanticWorldBounds: importedMeshBoundsToSemanticWorld(
        sourceBoundsToImportedMeshLocal(parsedLods[0]!.parts.get(binding.meshName)!.expectedSourceWorldBounds),
        placementTransform.locationCm
      ),
      actorLocalTransform: structuredClone(identityTransform),
      transformChecksum: parsedLods[0]!.parts.get(binding.meshName)!.transformChecksum,
      materialInstanceIds: [...binding.materialNames],
      lodSources: ([0, 1, 2] as const).map((level) => {
        let sourceLod: 0 | 1 | 2 = level;
        while (sourceLod > 0 && !parsedLods[sourceLod]!.parts.has(binding.meshName)) sourceLod = (sourceLod - 1) as 0 | 1;
        const metric = parsedLods[sourceLod]!.parts.get(binding.meshName);
        if (!metric) throw new UnrealPlanError('MISSING_GLB_PART', `LOD0 source is missing required part ${binding.meshName}.`, 'package');
        return {
          level,
          sourceLod,
          triangleCount: metric.triangleCount,
          sourceVertexCount: metric.vertexCount,
          sourceGeometryChecksum: metric.geometryChecksum,
          sourceTransformChecksum: metric.transformChecksum,
          fallback: sourceLod !== level,
          sourceMeshName: metric.nodeName,
          sourceNodeIndex: metric.nodeIndex,
          sourceMeshIndex: metric.meshIndex,
          sourceParentNodeIndex: metric.parentNodeIndex,
          sourceParentNodeName: metric.parentNodeName,
          sourceNodeTransform: structuredClone(metric.sourceNodeTransform),
          sourceWorldTransform: structuredClone(metric.sourceWorldTransform),
          sourceLocalBounds: structuredClone(metric.sourceLocalBounds),
          expectedSourceWorldBounds: structuredClone(metric.expectedSourceWorldBounds),
          expectedImportedMeshBounds: sourceBoundsToImportedMeshLocal(metric.expectedSourceWorldBounds),
          sourceMaterialBindings: structuredClone(metric.materialBindings)
        };
      })
    }));
    const sourceParts = lod0.identity.meshMaterialBindings.map((binding) => parsedLods[0]!.parts.get(binding.meshName)!);
    const sourceAggregateBounds = aggregateSourceBounds(sourceParts);
    const materialInstanceIds = [...new Set(parts.flatMap((part) => part.materialInstanceIds))].sort();
    assets.push({
      id: variant.id,
      variantKey: variant.variantKey,
      selection: structuredClone(variant.selection),
      assetState: variant.assetState,
      placementId,
      nativeRepresentation: 'attached-actor-assembly',
      assemblyRoot: {
        rootId: `${placementId}_Root`,
        actorLabel: placementId,
        actorClass: 'StaticMeshActor',
        levelPath: '/Game/AssetForgeAcceptance',
        rootPartName,
        placementTransform,
        meshLocalTransformDisposition: 'baked-into-imported-mesh',
        rootSemanticCorrection: structuredClone(UNREAL_COORDINATE_SYSTEM.importedMeshToSemanticRootCorrection),
        finalSemanticForwardVector: { x: 1, y: 0, z: 0 },
        finalSemanticUpVector: { x: 0, y: 0, z: 1 },
        finalSemanticLeftVector: { x: 0, y: -1, z: 0 },
        childPolicy: 'attach-keep-relative-destroy-children-before-root'
      },
      assemblyValidation: {
        meshLocalTransformDisposition: 'baked-into-imported-mesh',
        sourceAggregateBounds,
        expectedImportedMeshAggregateBounds: sourceBoundsToImportedMeshLocal(sourceAggregateBounds),
        expectedSemanticWorldAggregateBounds: importedMeshBoundsToSemanticWorld(sourceBoundsToImportedMeshLocal(sourceAggregateBounds), placementTransform.locationCm),
        parts: sourceParts.map((part) => {
          const sourceCenterMeters = sourceBoundsCenter(part.expectedSourceWorldBounds);
          const sourceExtentsMeters = sourceBoundsExtents(part.expectedSourceWorldBounds);
          const expectedImportedBounds = sourceBoundsToImportedMeshLocal(part.expectedSourceWorldBounds);
          const expectedSemanticBounds = importedMeshBoundsToSemanticWorld(expectedImportedBounds, placementTransform.locationCm);
          return {
            partName: part.nodeName,
            sourceCenterMeters,
            sourceExtentsMeters,
            expectedImportedMeshCenterCm: unrealBoundsCenter(expectedImportedBounds),
            expectedImportedMeshExtentsCm: unrealBoundsExtents(expectedImportedBounds),
            expectedSemanticWorldCenterCm: unrealBoundsCenter(expectedSemanticBounds),
            expectedSemanticWorldExtentsCm: unrealBoundsExtents(expectedSemanticBounds)
          };
        }),
        sourceToNativeToleranceCm: 0.1
      },
      pivotPolicy: (() => {
        const policy = lod0.identity.rootMetadata.pivotPolicy;
        if (policy === 'bounds-center') throw new UnrealPlanError('INVALID_PIVOT_POLICY', `Production asset ${identity} uses the diagnostic-only bounds-center pivot.`, 'relationship');
        return policy;
      })(),
      materialInstanceIds,
      parts,
      lods: variant.lods.map((lod, level) => ({
        level: lod.level,
        packagePath: lod.path,
        checksum: lod.checksum,
        importDestination: `${destinationRoot}/Sources/${identity}/LOD${lod.level}`,
        sourceTriangleCount: lod.metrics.triangleCount,
        sourceVertexCount: lod.metrics.vertexCount,
        nativeAssembledTriangleCount: parts.reduce((sum, part) => sum + part.lodSources[level]!.triangleCount, 0),
        sourceAssembledVertexCount: parts.reduce((sum, part) => sum + part.lodSources[level]!.sourceVertexCount, 0),
        screenSize: Number(lod.transitionGuidance.maximum.toFixed(6)),
        importedSourceInventory: deriveUnrealImportedSourceInventory(parsedLods[level]!.audit, variantMaterials)
      })),
      sockets: lod0.identity.sockets.map((socket) => ({ name: socket.name, anchorPartName: socketTarget(parts.map((part) => part.name), socket.name), managementTag: 'AssetForgeManagedV1', transform: sourceTransformToImportedMeshLocal(socket.transform) })),
      colliders: lod0.identity.colliders.map((collider) => colliderTranslation(collider, parts.map((part) => part.name)))
    });
  }

  const sourceMaterialNames = [...new Set(assets.flatMap((asset) => asset.parts.flatMap((part) => part.materialInstanceIds)))].sort();
  const materials: UnrealMaterialPlan[] = sourceMaterialNames.map((sourceMaterialName) => {
    const material = productionMaterialForInstanceId(manifest.materials, sourceMaterialName);
    const sourceAsset = assets.find((asset) => asset.parts.some((part) => part.materialInstanceIds.includes(sourceMaterialName)));
    if (!sourceAsset) throw new UnrealPlanError('INVALID_MATERIAL_RELATIONSHIP', `No source asset uses material ${sourceMaterialName}.`, 'material');
    const sourceImportDestination = sourceAsset.lods[0]!.importDestination;
    const emissive = material.channels.some((channel) => channel.channel === 'emissive');
    return {
      materialInstanceId: sourceMaterialName,
      sourceMaterialName,
      textureSetId: material.id,
      sourceAssetId: sourceAsset.id,
      sourceLodLevel: 0,
      sourceImportDestination,
      parentDestination: `${destinationRoot}/Materials/M_${sanitizeUnrealName(sourceMaterialName)}`,
      destination: `${destinationRoot}/Materials/MI_${sanitizeUnrealName(sourceMaterialName)}`,
      bindingStrategy: 'native-package-texture-parent-material-instance',
      channels: material.channels.map((channel) => textureTranslation(material, sourceMaterialName, channel, sourceImportDestination, destinationRoot)),
      emissive: { enabled: emissive, outputMultiplier: emissive ? 1 : 0, sourceMaterialProperty: 'emissive' }
    };
  });

  const entryByPath = new Map<string, UnrealImportPlan['packageEntries'][number]>();
  const addPackageEntry = async (path: string, role: UnrealImportPlan['packageEntries'][number]['role'], expectedChecksum?: string) => {
    assertSafePackagePath(path);
    const bytes = entries.get(path);
    if (!bytes) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', `Missing package entry: ${path}`, 'package');
    const checksum = await sha256Hex(bytes);
    if (expectedChecksum && checksum !== expectedChecksum) throw new UnrealPlanError('CHECKSUM_MISMATCH', `Checksum mismatch: ${path}`, 'package');
    const previous = entryByPath.get(path);
    if (previous) {
      if (previous.checksum !== checksum || previous.role !== role) throw new UnrealPlanError('DUPLICATE_PACKAGE_IDENTITY', `Conflicting duplicate package identity: ${path}`, 'package');
      return;
    }
    entryByPath.set(path, { path, checksum, role });
  };
  await addPackageEntry('manifest.json', 'manifest');
  await addPackageEntry('recipe.json', 'recipe');
  for (const path of Object.values(UNREAL_CONTRACT_PACKAGE_PATHS)) await addPackageEntry(path, 'contract-schema');
  for (const material of materials) for (const channel of material.channels) await addPackageEntry(channel.packagePath, 'texture', channel.checksum);
  for (const asset of assets) for (const lod of asset.lods) await addPackageEntry(lod.packagePath, 'lod-source', lod.checksum);

  const destinations = [
    ...materials.flatMap((material) => [
      material.parentDestination,
      material.destination,
      ...material.channels.flatMap((channel) => channel.nativeDestination ? [channel.nativeDestination] : [])
    ]),
    ...assets.flatMap((asset) => [...asset.parts.map((part) => part.destination), ...asset.lods.map((lod) => lod.importDestination)])
  ];
  for (const destination of destinations) assertSafeUnrealDestination(destination, destinationRoot);
  assertUniqueCaseInsensitive(destinations, 'DUPLICATE_DESTINATION', 'Unreal destination');
  const conflictPolicy = options.conflictPolicy ?? 'verified-reuse';
  const destinationByFolded = new Map(destinations.map((destination) => [destination.toLocaleLowerCase('en-US'), destination]));
  for (const [destination, checksum] of options.existingAssets ?? []) {
    const planned = destinationByFolded.get(destination.toLocaleLowerCase('en-US'));
    if (!planned) continue;
    const expected = assets.flatMap((asset) => asset.lods).find((lod) => lod.importDestination === planned)?.checksum;
    if (conflictPolicy === 'fail' || (conflictPolicy === 'verified-reuse' && expected !== checksum)) throw new UnrealPlanError('PREEXISTING_ASSET_CONFLICT', `Conflicting pre-existing Unreal asset: ${destination}`, 'conflict');
  }

  const plan: UnrealImportPlan = {
    schemaVersion: UNREAL_IMPORT_PLAN_SCHEMA_VERSION,
    adapterVersion: UNREAL_ADAPTER_VERSION,
    engineProfile: UNREAL_ENGINE_PROFILE,
    source: {
      manifestVersion: manifest.schemaVersion,
      manifestContractVersion: manifest.manifestContractVersion,
      manifestPath: 'manifest.json',
      manifestChecksum: await sha256Hex(manifestBytes),
      recipePath: 'recipe.json',
      recipeFileChecksum: await sha256Hex(recipeBytes),
      recipeChecksum: manifest.recipeChecksum,
      familyId: manifest.familyId,
      familySlug: manifest.familySlug,
      candidateId: manifest.candidateId,
      candidateSeed: manifest.candidateSeed,
      buildId: manifest.buildId,
      targetProfile: manifest.targetProfile as 'unreal-realtime' | 'engine-neutral-glb',
      technicalEligibility: 'passed',
      approvalStatus: 'eligible-for-review',
      packageDisposition: 'ordinary-review',
      visualEvidenceProvider: 'asset-forge-browser-evidence',
      familyBoardProviderClassification: 'production-webgl',
      familyBoardProvider: 'browser-family-board-webgl',
      renderRuntime: manifest.renderEnvironment.runtime
    },
    integrity: { algorithm: 'sha256', planChecksum: '0'.repeat(64), checksumScope: 'stable-json-with-empty-plan-checksum' },
    destinationRoot,
    managedActorPrefix: `AF_${familyName}_${buildName}_`,
    conflictPolicy,
    allowedConflictPolicies: ['fail', 'verified-reuse', 'deterministic-replacement'],
    requiredCapabilities: [...requiredCapabilities],
    coordinateSystem: structuredClone(UNREAL_COORDINATE_SYSTEM),
    packageEntries: [...entryByPath.values()].sort((left, right) => left.path.localeCompare(right.path)),
    materials,
    assets,
    execution: {
      environment: 'already-running-interactive-editor',
      orderedStages: [...orderedStages],
      recoverablePartialFailure: true,
      requestSchema: UNREAL_REQUEST_SCHEMA,
      resultSchema: UNREAL_RESULT_SCHEMA,
      unsupportedCommandletDisposition: 'unsupported-execution'
    }
  };
  plan.integrity.planChecksum = await computedPlanChecksum(plan);
  await verifyUnrealPlanIntegrity(plan);
  return plan;
}

export async function verifyUnrealPlanIntegrity(value: unknown): Promise<UnrealImportPlan> {
  const schema = validateUnrealImportPlanJsonSchema(value);
  if (!schema.valid) throw new UnrealPlanError('INVALID_PLAN_SCHEMA', `Unreal import plan schema validation failed: ${schema.issues.join('; ')}`, 'schema');
  const plan = value as UnrealImportPlan;
  assertPlanRelationships(plan);
  if (await computedPlanChecksum(plan) !== plan.integrity.planChecksum) throw new UnrealPlanError('PLAN_CHECKSUM_MISMATCH', 'Unreal import plan checksum does not match its deterministic payload.', 'package');
  return plan;
}

export async function verifyUnrealPlanSourceParity(value: unknown, entries: ReadonlyMap<string, Uint8Array>): Promise<UnrealImportPlan> {
  const plan = await verifyUnrealPlanIntegrity(value);
  const manifestBytes = entries.get(plan.source.manifestPath);
  const recipeBytes = entries.get(plan.source.recipePath);
  if (!manifestBytes || !recipeBytes) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', 'Plan derivation requires authoritative manifest.json and recipe.json bytes.', 'package');
  let manifest: AssetBuildManifestV3;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as AssetBuildManifestV3;
  } catch {
    throw new UnrealPlanError('INVALID_MANIFEST_SCHEMA', 'Packaged manifest.json is not valid JSON.', 'schema');
  }
  const expected = await createUnrealImportPlan(manifest, entries, { conflictPolicy: plan.conflictPolicy });
  if (stableStringify(expected) !== stableStringify(plan)) {
    throw new UnrealPlanError('PLAN_SOURCE_MISMATCH', 'Executable plan differs from the canonical plan derived from manifest, recipe, material, and GLB bytes.', 'package');
  }
  return plan;
}

export async function verifyUnrealPlanPackageEntries(plan: UnrealImportPlan, entries: ReadonlyMap<string, Uint8Array>): Promise<void> {
  await verifyUnrealPlanIntegrity(plan);
  const provided = new Map<string, Uint8Array>();
  for (const [path, bytes] of entries) {
    assertSafePackagePath(path);
    const folded = path.toLocaleLowerCase('en-US');
    if ([...provided.keys()].some((candidate) => candidate.toLocaleLowerCase('en-US') === folded)) throw new UnrealPlanError('DUPLICATE_PACKAGE_ENTRY', `Duplicate case-insensitive package entry: ${path}`, 'package');
    provided.set(path, bytes);
  }
  for (const item of plan.packageEntries) {
    const bytes = provided.get(item.path);
    if (!bytes) throw new UnrealPlanError('MISSING_PACKAGE_ENTRY', `Missing package entry: ${item.path}`, 'package');
    if (await sha256Hex(bytes) !== item.checksum) throw new UnrealPlanError('CHECKSUM_MISMATCH', `Checksum mismatch: ${item.path}`, 'package');
  }
  await verifyUnrealPlanSourceParity(plan, provided);
}

export async function verifyExternalUnrealPlan(packagedBytes: Uint8Array, externalBytes: Uint8Array): Promise<UnrealImportPlan> {
  if (packagedBytes.byteLength !== externalBytes.byteLength || packagedBytes.some((byte, index) => externalBytes[index] !== byte)) throw new UnrealPlanError('EXTERNAL_PLAN_MISMATCH', 'External plan bytes differ from the packaged import plan.', 'package');
  const plan = JSON.parse(new TextDecoder().decode(packagedBytes)) as unknown;
  await verifyUnrealPlanIntegrity(plan);
  return plan as UnrealImportPlan;
}

export async function verifyUnrealAdapterRequestPlanBinding(
  value: unknown,
  packagedPlanBytes: Uint8Array,
  externalPlanBytes?: Uint8Array
): Promise<{ request: UnrealAdapterRequest; plan: UnrealImportPlan }> {
  const schema = validateUnrealAdapterRequestJsonSchema(value);
  if (!schema.valid) throw new UnrealPlanError('INVALID_REQUEST_SCHEMA', `Unreal adapter request schema validation failed: ${schema.issues.join('; ')}`, 'schema');
  const request = value as UnrealAdapterRequest;
  if (request.planPath) {
    if (!externalPlanBytes) throw new UnrealPlanError('MISSING_EXTERNAL_PLAN', 'Request supplies planPath but no external plan bytes were provided.', 'package');
    await verifyExternalUnrealPlan(packagedPlanBytes, externalPlanBytes);
  } else if (externalPlanBytes) {
    throw new UnrealPlanError('UNEXPECTED_EXTERNAL_PLAN', 'External plan bytes are not accepted when planPath is omitted.', 'package');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(packagedPlanBytes));
  } catch {
    throw new UnrealPlanError('INVALID_PLAN_JSON', 'Packaged import plan is not valid JSON.', 'schema');
  }
  const plan = await verifyUnrealPlanIntegrity(parsed);
  if (request.planChecksum !== plan.integrity.planChecksum) throw new UnrealPlanError('PLAN_CHECKSUM_MISMATCH', 'Request plan checksum differs from the packaged plan.', 'package');
  return { request, plan };
}

export function assertUnrealExecutionEnvironment(commandLine: string): void {
  if (/unrealeditor-cmd|-run=pythonscript|-commandlet|-unattended/i.test(commandLine)) throw new UnrealPlanError('UNSUPPORTED_EXECUTION_ENVIRONMENT', 'The adapter requires an already-running interactive Unreal Editor.', 'execution');
}

export function verifyUnrealReuseSnapshot(expected: UnrealVerificationSummary, actual: UnrealVerificationSummary): 'verified-reuse' {
  if (stableStringify(expected) !== stableStringify(actual)) throw new UnrealPlanError('PREEXISTING_ASSET_CONFLICT', 'Existing Unreal desired state differs from the exact native snapshot.', 'conflict');
  return 'verified-reuse';
}

function emptyVerification(): UnrealVerificationSummary {
  return { importedSources: [], nativeMeshes: [], materials: [], textures: [], assemblies: [], extraManagedAssets: [], extraManagedActors: [], lodFallbacks: [] };
}

function emptyIdentity(identity: Partial<UnrealAdapterIdentity>): UnrealAdapterIdentity {
  return {
    packageSha256: null,
    planChecksum: null,
    manifestChecksum: null,
    recipeFileChecksum: null,
    recipeChecksum: null,
    familyId: null,
    familySlug: null,
    buildId: null,
    targetProfile: null,
    conflictPolicy: null,
    destinationRoot: null,
    sourceAttestation: null,
    engine: { version: null, build: null, compatibleBuild: null, branch: null },
    fixture: { expectedProject: null, actualProject: null, matched: null },
    plugins: [],
    mode: null,
    ...identity
  };
}

export function createUnrealFailureResult(operation: string, error: unknown, completedStages: string[] = [], recoverableAssets: string[] = [], identity: Partial<UnrealAdapterIdentity> = {}): UnrealAdapterResult {
  const known = error instanceof UnrealPlanError;
  const now = new Date().toISOString();
  const code = known ? error.code : 'UNEXPECTED_ADAPTER_ERROR';
  const result: UnrealAdapterResult = {
    schemaVersion: '1.2.0',
    resultSchema: UNREAL_RESULT_SCHEMA,
    adapterVersion: UNREAL_ADAPTER_VERSION,
    identity: emptyIdentity(identity),
    timestamps: { startedAt: now, completedAt: now },
    status: 'failed',
    disposition: code === 'UNSUPPORTED_EXECUTION_ENVIRONMENT' ? 'unsupported-execution' : completedStages.length ? 'partial-failure' : /CONFLICT/.test(code) ? 'explicit-conflict-failure' : 'partial-failure',
    completedStages: [...completedStages],
    verifiedAssets: [],
    createdAssets: [],
    replacedAssets: [],
    mutatedAssets: [],
    newActors: [],
    rootAssemblies: [],
    writeOperationCount: 0,
    writeOperations: [],
    saveOperationCount: 0,
    saveOperations: [],
    dirtyPackagesBefore: [],
    dirtyPackagesAfter: [],
    rollback: {
      required: recoverableAssets.length > 0,
      recoverableAssets: [...recoverableAssets],
      performed: false,
      operations: recoverableAssets.map((asset) => ({ operation: 'restore-property' as const, asset, status: 'pending' as const }))
    },
    verification: emptyVerification(),
    errors: [{ code, category: known ? error.category : 'unexpected', operation, message: error instanceof Error ? error.message : String(error) }]
  };
  return verifyUnrealAdapterResult(result);
}

export function verifyUnrealAdapterResult(value: unknown): UnrealAdapterResult {
  const schema = validateUnrealAdapterResultJsonSchema(value);
  if (!schema.valid) throw new UnrealPlanError('INVALID_RESULT_SCHEMA', `Unreal adapter result schema validation failed: ${schema.issues.join('; ')}`, 'schema');
  const result = value as UnrealAdapterResult;
  if (result.writeOperationCount !== result.writeOperations.length) throw new UnrealPlanError('INVALID_WRITE_OPERATION_COUNT', 'Write count differs from the ordered operation ledger.');
  if (result.writeOperations.some((operation, index) => operation.sequence !== index + 1)) throw new UnrealPlanError('INVALID_WRITE_OPERATION_SEQUENCE', 'Write operation sequence is not contiguous.');
  if (result.saveOperationCount !== result.saveOperations.length) throw new UnrealPlanError('INVALID_SAVE_OPERATION_COUNT', 'Save count differs from the ordered operation ledger.');
  if (result.saveOperations.some((operation, index) => operation.sequence !== index + 1)) throw new UnrealPlanError('INVALID_SAVE_OPERATION_SEQUENCE', 'Save operation sequence is not contiguous.');
  const startedAt = Date.parse(result.timestamps.startedAt);
  const completedAt = Date.parse(result.timestamps.completedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) throw new UnrealPlanError('INVALID_TIMESTAMP_ORDER', 'Result completion timestamp must not precede its start timestamp.');
  if (result.status === 'succeeded' && result.identity.mode === 'full' && stableStringify(result.completedStages) !== stableStringify(orderedStages)) throw new UnrealPlanError('INVALID_STAGE_ORDER', 'Successful full execution must record the exact ordered stage set.');
  if (result.disposition === 'verified-reuse') {
    if (result.status !== 'succeeded' || result.identity.mode !== 'full' || result.identity.conflictPolicy !== 'verified-reuse') {
      throw new UnrealPlanError('INVALID_REUSE_RESULT', 'Verified reuse requires succeeded full execution under the verified-reuse conflict policy.');
    }
    if (result.verification.extraManagedAssets.length > 0 || result.verification.extraManagedActors.length > 0) throw new UnrealPlanError('INVALID_REUSE_RESULT', 'Verified reuse cannot contain extra managed state.');
  }
  if (result.status === 'succeeded' && result.identity.mode === 'full') {
    const identity = result.identity;
    const requiredIdentity = [
      identity.packageSha256,
      identity.planChecksum,
      identity.manifestChecksum,
      identity.recipeFileChecksum,
      identity.recipeChecksum,
      identity.familyId,
      identity.familySlug,
      identity.buildId,
      identity.targetProfile,
      identity.conflictPolicy,
      identity.destinationRoot,
      identity.sourceAttestation,
      identity.engine.version,
      identity.engine.build,
      identity.engine.branch,
      identity.fixture.expectedProject,
      identity.fixture.actualProject
    ];
    if (requiredIdentity.some((item) => item === null)) throw new UnrealPlanError('INVALID_SUCCESS_IDENTITY', 'Successful full execution requires complete package, source, engine, and fixture identity.');
    if (identity.fixture.matched !== true || identity.fixture.expectedProject !== identity.fixture.actualProject) throw new UnrealPlanError('INVALID_FIXTURE_IDENTITY', 'Successful full execution requires an exact fixture-project match.');
    const expectedPlugins: UnrealAdapterIdentity['plugins'] = [
      { name: 'InterchangeEditor', enabled: true, required: true },
      { name: 'PythonScriptPlugin', enabled: true, required: true },
      { name: 'EditorScriptingUtilities', enabled: true, required: true }
    ];
    if (stableStringify(identity.plugins) !== stableStringify(expectedPlugins)) throw new UnrealPlanError('INVALID_PLUGIN_IDENTITY', 'Successful full execution requires the exact enabled built-in plugin inventory.');
    const verification = result.verification;
    if ([verification.importedSources, verification.nativeMeshes, verification.materials, verification.textures, verification.assemblies].some((items) => items.length === 0)) {
      throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', 'Successful full execution requires non-empty source, mesh, material, texture, and assembly snapshots.');
    }
    if (verification.extraManagedAssets.length > 0 || verification.extraManagedActors.length > 0) throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', 'Successful full execution cannot contain extra managed state.');
    if (verification.nativeMeshes.some((mesh) => stableStringify(mesh.lods.map((lod) => lod.level)) !== stableStringify([0, 1, 2]))) throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', 'Successful full execution requires exact inspected native LOD0, LOD1, and LOD2 ordering per mesh.');
    if (verification.materials.some((material) => material.graphExpressionCount === null || ![4, 5].includes(material.graphExpressionCount) || material.textureBindings.length !== material.graphExpressionCount)) {
      throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', 'Successful full execution requires a complete four- or five-channel native material graph.');
    }
    if (verification.textures.some((texture) => texture.width < 1 || texture.height < 1)) throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', 'Successful full execution requires resolved native texture dimensions.');
    if (verification.assemblies.some((assembly) => assembly.rootActorClass !== 'StaticMeshActor')) throw new UnrealPlanError('INVALID_SUCCESS_VERIFICATION', 'Successful full execution requires the planned StaticMeshActor assembly root class.');
    for (const assembly of verification.assemblies) verifySuccessfulAssemblySnapshot(assembly);
    const inspectedRoots = verification.assemblies.map((assembly) => assembly.rootActorLabel).sort((left, right) => left.localeCompare(right));
    const reportedRoots = [...result.rootAssemblies].sort((left, right) => left.localeCompare(right));
    if (inspectedRoots.length === 0 || stableStringify(inspectedRoots) !== stableStringify(reportedRoots)) throw new UnrealPlanError('INVALID_ROOT_ASSEMBLY_RELATIONSHIP', 'Reported root assemblies must exactly match inspected logical roots.');
    const verificationIdentities: Array<[string, string[]]> = [
      ['native asset', [
        ...verification.importedSources.map((item) => item.assetPath),
        ...verification.nativeMeshes.map((item) => item.assetPath),
        ...verification.materials.map((item) => item.assetPath),
        ...verification.textures.map((item) => item.assetPath)
      ]],
      ['assembly root ID', verification.assemblies.map((item) => item.rootId)],
      ['assembly actor', verification.assemblies.flatMap((item) => [item.rootActorLabel, ...item.children.map((child) => child.actorLabel)])]
    ];
    for (const [label, identities] of verificationIdentities) assertUniqueCaseInsensitive(identities, 'DUPLICATE_VERIFICATION_IDENTITY', `Verification ${label}`);
  }
  if (result.status === 'failed' && result.writeOperationCount > 0 && !result.rollback.required) throw new UnrealPlanError('INVALID_ROLLBACK_RELATIONSHIP', 'A failed execution with writes requires an explicit rollback record.');
  return result;
}

export function sanitizedUnrealEvidence(value: unknown): string {
  return stableStringify(value, 2)
    .replace(/[A-Za-z]:[\\/](?:[^\s"']+[\\/])*[^\s"']*/g, '<local-path>')
    .replace(/\\\\[^\\\s]+\\[^\s"']+/g, '<network-path>');
}
