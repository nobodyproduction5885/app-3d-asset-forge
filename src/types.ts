export type AssetKind =
  | 'static-prop'
  | 'skeletal-asset'
  | 'wearable'
  | 'modular-structure'
  | 'vehicle'
  | 'effect'
  | 'derived-media';

export type AssetForm =
  | 'handheld'
  | 'placeable'
  | 'modular-kit'
  | 'humanoid'
  | 'creature'
  | 'watercraft'
  | 'mounted-weapon'
  | 'inventory-prop'
  | 'architectural-set'
  | 'effect-system';

export type QualityProfile =
  | 'concept-direction'
  | 'draft'
  | 'prototype-ready'
  | 'game-ready'
  | 'project-ready'
  | 'production-candidate'
  | 'hero-candidate';

export type ScopeLane =
  | 'generate-3d'
  | 'derive-2d'
  | 'generate-animation'
  | 'generate-vfx'
  | 'project-data'
  | 'external-audio'
  | 'terrain-world'
  | 'duplicate-alias'
  | 'deferred'
  | 'unresolved';

export type NormalizedDomain =
  | 'handheld-hard-surface'
  | 'flexible-weapons'
  | 'projectiles-ammunition'
  | 'wearables'
  | 'inventory-world-props'
  | 'camp-workstation-props'
  | 'modular-fortifications'
  | 'settlement-buildings'
  | 'humanoids'
  | 'creatures'
  | 'naval-vehicles'
  | 'ship-assemblies'
  | 'mounted-siege-weapons'
  | 'animation-packs'
  | 'vfx-destruction'
  | 'derived-visual-media'
  | 'ui-system'
  | 'audio'
  | 'terrain-world'
  | 'project-data'
  | 'unclassified';

export interface AssetClassification {
  kind: AssetKind;
  form: AssetForm;
  archetype: string;
  capabilities: string[];
}

export interface FamilyDna {
  parts: string[];
  requiredSockets: string[];
  materialSlots: string[];
  silhouetteRules: string[];
  lockedProperties: string[];
  mutationBudget: number;
}

export interface VariantAxis {
  key: string;
  label: string;
  values: string[];
  selectedValues: string[];
  required: boolean;
}

export interface TargetProfile {
  profile: string;
  quality: QualityProfile;
  enabled: boolean;
}

export interface ProjectAssetBinding {
  projectId: string;
  externalAssetIds: string[];
  displayName?: string;
  gameplayRole?: string;
  gameplayTier?: string;
  rarity?: string;
  faction?: string;
  notes?: string;
}

export interface AssetFamilySpec {
  schemaVersion: '1.0';
  family: {
    familyId: string;
    familySlug: string;
    displayName: string;
    summary: string;
    classification: AssetClassification;
    familyDna: FamilyDna;
    variantAxes: VariantAxis[];
  };
  styleProfile: {
    name: string;
    realism: number;
    ornamentation: number;
    wear: number;
    asymmetry: number;
    groundedConstruction: number;
    notes: string[];
  };
  generation: {
    directionCandidateCount: number;
    representativeVariants: string[];
    seedPolicy: 'fixed-per-candidate';
    baseSeed: number;
  };
  targets: TargetProfile[];
  validationProfile: string;
  projectBindings: ProjectAssetBinding[];
  createdAt: string;
  updatedAt: string;
}

export interface CandidateParameters {
  length: number;
  width: number;
  thickness: number;
  headScale: number;
  handleRadius: number;
  curvature: number;
  bevel: number;
  ornamentation: number;
  wear: number;
  roughness: number;
  silhouetteWeight: number;
  symmetry: number;
  colorBias: number;
}

export interface AssetCandidate {
  /** Absent on historical candidates; those bytes retain the legacy generator path. */
  candidateContractVersion?: '2.0';
  grammar?: import('./core/handheldGrammar').HandheldGrammarBinding;
  grammarMigration?: { fromGrammarVersion: 'legacy-unversioned'; sourceCandidateId: string; policy: 'explicit-thesis-adoption-v1' };
  id: string;
  familyId: string;
  name: string;
  direction: string;
  seed: number;
  parameters: CandidateParameters;
  rating: number;
  reasonTags: string[];
  selected: boolean;
  generationRound: number;
  createdAt: string;
}

export interface RatingEvent {
  id: string;
  familyId: string;
  candidateId: string;
  stars: number;
  reasonTags: string[];
  outcome: 'rated' | 'selected' | 'promoted' | 'rebuilt' | 'published' | 'abandoned' | 'rolled-back' | 'replaced';
  note?: string;
  createdAt: string;
}

export interface GeometryMetrics {
  meshCount: number;
  vertexCount: number;
  triangleCount: number;
  totalIndexCount: number;
  incompleteIndexTriangleRemainder: number;
  invalidIndexCount: number;
  materialCount: number;
  socketCount: number;
  colliderCount: number;
  socketNames: string[];
  colliderNames: string[];
  materialNames: string[];
  meshMaterialBindings: Array<{ meshName: string; materialNames: string[] }>;
  nonFinitePositions: number;
  degenerateTriangles: number;
  uvCoverage: number;
  normalCoverage: number;
  tangentCoverage: number;
  nonFiniteUvs: number;
  nonFiniteTangents: number;
  invalidTangentHandedness: number;
  bounds: { width: number; height: number; depth: number };
}

/** Immutable geometry payload accepted by the historical v2.0 contract. */
export type GeometryMetricsV2 = Omit<GeometryMetrics,
  | 'tangentCoverage'
  | 'nonFiniteUvs'
  | 'nonFiniteTangents'
  | 'invalidTangentHandedness'
>;

/** Current production geometry payload. Kept separate from the v2 shape. */
export type GeometryMetricsV3 = GeometryMetrics;

export type ValidationSeverity = 'pass' | 'warning' | 'error';

export interface ValidationFinding {
  id: string;
  category: 'schema' | 'taxonomy' | 'family' | 'geometry' | 'materials' | 'performance' | 'engine' | 'determinism' | 'provenance' | 'project-binding';
  severity: ValidationSeverity;
  title: string;
  detail: string;
  repairable: boolean;
}

export interface ValidationReport {
  id: string;
  familyId: string;
  buildId?: string;
  profile: string;
  findings: ValidationFinding[];
  passed: number;
  warnings: number;
  errors: number;
  createdAt: string;
}

export type LodLevel = 0 | 1 | 2;

export type GeneratorStage = 'blockout' | 'procedural-baseline' | 'realtime-production';
export type GeneratorStageV2 = Exclude<GeneratorStage, 'realtime-production'>;
export type SupportedQualityCeilingV2 = 'draft' | 'prototype-ready';

export interface ResolvedDetailProfile {
  schemaVersion: '1.0';
  profileVersion: string;
  generatorVersion: string;
  generatorStage: GeneratorStage;
  supportedQualityCeiling: QualityProfile;
  physicalClass: LodPhysicalClass;
  targetProfile: string;
  quality: QualityProfile;
  lodLevel: LodLevel;
  settings: {
    radialSegments: number;
    curveSegments: number;
    bevelSegments: number;
    includeBevel: boolean;
    repeatedDetailCount: number;
    includeSecondaryParts: boolean;
    includeOrnament: boolean;
    includeSupportDetails: boolean;
    surfaceSegments: number;
    structuralSegments: number;
  };
}

export interface ResolvedDetailProfileV2 extends Omit<ResolvedDetailProfile, 'generatorStage' | 'supportedQualityCeiling'> {
  generatorStage: GeneratorStageV2;
  supportedQualityCeiling: SupportedQualityCeilingV2;
}

export type LodPhysicalClass =
  | 'handheld'
  | 'modular-structure'
  | 'inventory-placeable'
  | 'mounted'
  | 'humanoid'
  | 'creature'
  | 'ship';

export type GeometryMetricsV1 = Omit<GeometryMetrics,
  | 'totalIndexCount'
  | 'incompleteIndexTriangleRemainder'
  | 'invalidIndexCount'
  | 'materialNames'
  | 'meshMaterialBindings'
  | 'tangentCoverage'
  | 'nonFiniteUvs'
  | 'nonFiniteTangents'
  | 'invalidTangentHandedness'
>;

export interface BuildVariantManifestV1 {
  id: string;
  variantKey: string;
  fileName: string;
  checksum: string;
  metrics: GeometryMetricsV1;
  format: 'glb';
}

export interface BuildVariantValidationSummary {
  variantKey: string;
  status: 'passed' | 'warning' | 'blocked';
  passed: number;
  warnings: number;
  errors: number;
}

export interface AssetBuildManifestV1 {
  schemaVersion: '1.0';
  buildId: string;
  familyId: string;
  familySlug: string;
  candidateId: string;
  recipeChecksum: string;
  targetProfile: string;
  quality: QualityProfile;
  variants: BuildVariantManifestV1[];
  variantValidation: BuildVariantValidationSummary[];
  provenanceStatus: 'complete' | 'incomplete';
  approvalStatus: 'blocked' | 'eligible-for-review';
  generatedAt: string;
}

export interface LodPolicySnapshot {
  schemaVersion: '1.0';
  policyVersion: string;
  policyId: string;
  physicalClass: LodPhysicalClass;
  targetProfile: string;
  quality: QualityProfile;
  levels: Array<{
    level: LodLevel;
    detailRatio: number;
    minimumTriangleRatio: number;
    maximumTriangleRatio: number;
    transitionScreenCoverage: { minimum: number; maximum: number };
    detailProfile: ResolvedDetailProfile;
  }>;
}

export interface LodPolicySnapshotV2 extends Omit<LodPolicySnapshot, 'levels'> {
  levels: Array<Omit<LodPolicySnapshot['levels'][number], 'detailProfile'> & {
    detailProfile: ResolvedDetailProfileV2;
  }>;
}

export interface TransformSnapshot {
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number; w: number };
  scale: { x: number; y: number; z: number };
}

export interface ColliderIdentitySnapshot extends TransformSnapshot {
  name: string;
  role: string;
  type: string;
  dimensions: { x: number; y: number; z: number };
  policy: string;
  sourceState: 'complete' | 'construction-frame' | 'damaged';
  lodIndependent: boolean;
}

/** Immutable collider identity accepted by the historical v2.0 contract. */
export interface ColliderIdentityV2 extends TransformSnapshot {
  name: string;
  type: string;
  dimensions: { x: number; y: number; z: number };
  policy: string;
}

export type ColliderIdentityV3 = ColliderIdentitySnapshot;

export interface LodIdentitySnapshot {
  pivot: { x: number; y: number; z: number };
  units: 'meters';
  upAxis: '+Y';
  forwardAxis: '+Z';
  semanticMaterialSlots: string[];
  exportedMaterialNames: string[];
  meshMaterialBindings: Array<{ meshName: string; materialNames: string[] }>;
  sockets: Array<{
    name: string;
    transform: TransformSnapshot;
  }>;
  colliders: ColliderIdentitySnapshot[];
  rootMetadata: {
    familyId: string;
    familySlug: string;
    candidateId: string;
    variantKey: string;
    productionSelection?: ProductionSelection;
    lodLevel: LodLevel;
    pivotPolicy: 'bounds-center' | 'handheld-grip-origin-v1' | 'modular-lower-grid-v1' | 'placeable-ground-origin-v1';
    units: 'meters';
    metersPerUnit: 1;
    upAxis: '+Y';
    forwardAxis: '+Z';
    generatorVersion: string;
    generatorStage: GeneratorStage;
    supportedQualityCeiling: QualityProfile;
    resolvedDetailProfile: ResolvedDetailProfile;
  };
}

/** Immutable LOD identity accepted by the historical v2.0 contract. */
export interface LodIdentityV2 extends Omit<LodIdentitySnapshot, 'colliders' | 'rootMetadata'> {
  colliders: ColliderIdentityV2[];
  rootMetadata: Omit<LodIdentitySnapshot['rootMetadata'], 'productionSelection' | 'pivotPolicy' | 'generatorStage' | 'supportedQualityCeiling' | 'resolvedDetailProfile'> & {
    pivotPolicy: 'bounds-center';
    generatorStage: GeneratorStageV2;
    supportedQualityCeiling: SupportedQualityCeilingV2;
    resolvedDetailProfile: ResolvedDetailProfileV2;
  };
}

export type LodIdentityV3 = LodIdentitySnapshot;

export interface BuildLodManifest {
  level: LodLevel;
  path: string;
  checksum: string;
  metrics: GeometryMetrics;
  reductionRatio: number;
  transitionGuidance: { minimum: number; maximum: number };
  identity: LodIdentitySnapshot;
  validationStatus: 'passed' | 'warning' | 'blocked';
}

/** Immutable per-LOD payload accepted by the historical v2.0 contract. */
export interface BuildLodManifestV2 extends Omit<BuildLodManifest, 'metrics' | 'identity'> {
  metrics: GeometryMetricsV2;
  identity: LodIdentityV2;
}

export type EvidenceKind =
  | 'thumbnail'
  | 'front'
  | 'side'
  | 'perspective'
  | 'wireframe'
  | 'lod-comparison'
  | 'turntable';

export interface VisualInputFingerprint {
  algorithm: 'sha256';
  version: '1.0.0';
  value: string;
}

export interface RenderEnvironmentFingerprint {
  algorithm: 'sha256';
  version: '1.0.0';
  value: string;
}

export interface VisualPixelSignature {
  algorithm: 'normalized-rgba-sha256';
  version: string;
  value: string;
  sourceWidth: number;
  sourceHeight: number;
  channels: 'rgba8';
  colorSpace: 'srgb';
  tolerance: number;
}

export interface CurrentVisualEvidence {
  visualInputFingerprint: VisualInputFingerprint;
  environmentFingerprint: RenderEnvironmentFingerprint;
  signature: VisualPixelSignature;
}

export interface VisualEvidenceComparison {
  algorithm: 'normalized-rgba-l1-grid32';
  version: '1.0.0';
  currentVisualInputFingerprint: string;
  referenceVisualInputFingerprint: string;
  currentSignature: string;
  referenceSignature: string;
  currentCompactSignature: string;
  referenceCompactSignature: string;
  currentEnvironmentFingerprint: string;
  referenceEnvironmentFingerprint: string;
  tolerance: number;
  normalizedDifference: number;
  result: 'identical' | 'within-tolerance';
}

export interface BuildEvidenceManifest {
  kind: EvidenceKind;
  path: string;
  checksum: string;
  mediaType: 'image/png';
  width: number;
  height: number;
  lodLevel?: LodLevel;
  lodLevels?: LodLevel[];
  frame?: number;
  deterministicClass: 'tolerance-deterministic';
  perceptualTolerance: number;
  currentVisualEvidence: CurrentVisualEvidence;
  comparisonStatus: 'uncompared-reference' | 'compared';
  comparison?: VisualEvidenceComparison;
  productionSelection?: ProductionSelection;
}

export interface BuildVariantManifestV2 {
  id: string;
  variantKey: string;
  lodPolicy: LodPolicySnapshotV2;
  lods: [BuildLodManifestV2, BuildLodManifestV2, BuildLodManifestV2];
  evidence: BuildEvidenceManifest[];
  crossLodValidation: {
    status: 'passed' | 'warning' | 'blocked';
    findings: string[];
  };
}

export interface RenderEnvironment {
  provider: string;
  providerVersion: string;
  renderer: string;
  rendererVersion: string;
  runtime: string;
  platform: string;
  gpuVendor: string;
  gpuRenderer: string;
  webglVersion: string;
  colorSpace: 'srgb';
  pixelRatio: number;
  width: number;
  height: number;
  renderProfileId: string;
  renderProfileVersion: string;
  presentationVersion: string;
  deterministicClass: 'tolerance-deterministic';
  perceptualTolerance: number;
}

export interface ResolvedRenderProfile {
  schemaVersion: '1.0';
  profileId: string;
  profileVersion: string;
  presentationVersion: string;
  projection: { type: 'perspective'; fieldOfView: number; near: number; far: number };
  cameras: Record<'thumbnail' | 'front' | 'side' | 'perspective' | 'wireframe', {
    position: [number, number, number];
    target: [number, number, number];
  }>;
  framing: {
    paddingMultiplier: number;
    archetypeOrientation: { x: number; y: number; z: number };
  };
  background: string;
  lights: Array<{
    type: 'hemisphere' | 'directional';
    color: string;
    groundColor?: string;
    intensity: number;
    position?: [number, number, number];
  }>;
  toneMapping: 'aces-filmic';
  exposure: number;
  outputColorSpace: 'srgb';
  shadowPolicy: 'disabled';
  dimensions: {
    standard: { width: number; height: number };
    thumbnail: { width: number; height: number };
    lodComparison: { width: number; height: number };
  };
  pixelRatio: number;
  wireframeBehavior: 'material-wireframe';
  turntable: { frameCount: number; anglesRadians: number[] };
  lodComparison: {
    layout: 'horizontal';
    spacingRule: 'adjacent-bounds-plus-padding';
    paddingMultiplier: number;
  };
  perceptualTolerance: number;
}

export interface AssetBuildManifestV2 {
  schemaVersion: '2.0';
  buildId: string;
  familyId: string;
  familySlug: string;
  candidateId: string;
  candidateSeed: number;
  recipeChecksum: string;
  targetProfile: string;
  quality: QualityProfile;
  compilerVersion: string;
  generatorVersion: string;
  generatorStage: GeneratorStageV2;
  supportedQualityCeiling: SupportedQualityCeilingV2;
  lodPolicyVersion: string;
  renderProfileId: string;
  renderProfileVersion: string;
  presentationVersion: string;
  evidenceSignatureAlgorithm: 'normalized-rgba-sha256';
  evidenceSignatureVersion: string;
  visualInputFingerprintVersion: '1.0.0';
  renderEnvironmentFingerprintVersion: '1.0.0';
  visualComparisonAlgorithm: 'normalized-rgba-l1-grid32';
  visualComparisonVersion: '1.0.0';
  resolvedRenderProfile: ResolvedRenderProfile;
  renderEnvironment: RenderEnvironment;
  renderEnvironmentFingerprint: RenderEnvironmentFingerprint;
  variants: BuildVariantManifestV2[];
  variantValidation: BuildVariantValidationSummary[];
  provenanceStatus: 'complete' | 'incomplete';
  approvalStatus: 'blocked' | 'eligible-for-review';
  generatedAt: string;
}

export type ProductionAssetState = 'complete' | 'construction-frame' | 'damaged';
export type ProductionCondition = 'new' | 'used' | 'weathered';
export type AxeConstruction = 'bound-stone' | 'forged-iron' | 'forged-steel';
export type FoundationConfiguration = 'modular-foundation';
export type WallConfiguration = 'straight' | 'supported-wall' | 'corner-assembly';
export type BeaconConfiguration = 'signal-beacon';

export type ProductionSelection =
  | { construction: AxeConstruction; condition: ProductionCondition; assetState: 'complete'; configuration?: never }
  | { configuration: FoundationConfiguration; assetState: ProductionAssetState; construction?: never; condition?: never }
  | { configuration: WallConfiguration; assetState: ProductionAssetState; construction?: never; condition?: never }
  | { configuration: BeaconConfiguration; assetState: 'complete'; construction?: never; condition?: never };

export type TextureChannel = 'base-color' | 'normal' | 'roughness' | 'metallic' | 'ambient-occlusion' | 'metallic-roughness' | 'emissive';
export type TextureColorSpace = 'srgb' | 'linear';

export interface ProductionTextureRecord {
  materialId: string;
  channel: TextureChannel;
  path: string;
  checksum: string;
  width: number;
  height: number;
  bitDepth: 8;
  colorSpace: TextureColorSpace;
  interpretation: string;
  recipeVersion: string;
  seed: number;
  pixelChecksum: string;
}

export interface ProductionMaterialRecord {
  id: string;
  baseMaterialRecipe: string;
  family: string;
  selection: ProductionSelection;
  applicableAssetState: ProductionAssetState;
  seed: number;
  recipeVersion: string;
  textureRecipeVersion: string;
  desiredTexelDensityPixelsPerMeter: number;
  textureResolution: { width: number; height: number };
  oneMeterTilingDeclaration: { worldTileMeters: 1; repeatsPerMeter: 1 };
  texelDensityPolicy: {
    version: 'material-role-density-v1';
    allowedTolerance: number;
    outsidePolicyDisposition: 'warning' | 'block';
  };
  channels: ProductionTextureRecord[];
}

export interface EmbeddedGltfTextureAudit {
  imageIndex: number;
  textureIndex: number;
  samplerIndex: number;
  materialIndex: number;
  materialInstanceId: string;
  semanticChannel: 'base-color' | 'metallic-roughness' | 'normal' | 'ambient-occlusion' | 'emissive';
  mimeType: 'image/png';
  decodedByteLength: number;
  pngChecksum: string;
  decodedPixelChecksum: string;
  width: number;
  height: number;
  sourcePackageTexturePath: string;
  textureCoordinates: 0;
}

export interface PrimitiveTexelDensityMeasurement {
  mesh: string;
  primitive: number;
  materialInstanceId: string;
  textureWidth: number;
  textureHeight: number;
  worldSpaceArea: number;
  uvSpaceArea: number;
  measuredPixelsPerMeter: number;
  policyTarget: number;
  allowedTolerance: number;
  withinPolicy: boolean;
  outsidePolicyDisposition: 'warning' | 'block';
  coordinatesOutsideZeroToOne: number;
  permitsTiling: true;
  permitsOverlap: true;
  permitsPrimitiveBoundarySeams: true;
  zeroAreaUvTriangles: number;
  permitsZeroAreaUvTriangles: false;
}

export interface TexelDensityAudit {
  formula: 'sqrt(uvArea * textureWidth * textureHeight / worldArea)';
  formulaVersion: 'world-uv-area-v1';
  primitives: PrimitiveTexelDensityMeasurement[];
  materials: Array<{
    materialInstanceId: string;
    minimum: number;
    maximum: number;
    mean: number;
    variance: number;
    outOfPolicyPrimitiveCount: number;
  }>;
  family: { minimum: number; maximum: number; mean: number; variance: number; outOfPolicyPrimitiveCount: number };
}

export interface ProductionPolicySnapshot {
  pivotPolicy: LodIdentitySnapshot['rootMetadata']['pivotPolicy'];
  socketPolicyVersion: string;
  colliderPolicyVersion: string;
  uvPolicyVersion: string;
  tangentPolicy: 'three-buffergeometry-compute-tangents-v1';
  targetNativeTangentPolicy: 'regenerate-mikktspace-in-approved-adapter';
  colliderLodIndependent: true;
}

export interface FamilyReviewRecord {
  schemaVersion: '2.0';
  familyId: string;
  buildId: string;
  boardPath: string;
  boardChecksum: string;
  synchronizedPresentation: true;
  identity: { selections: ProductionSelection[]; variantKeys: string[]; selectionKeys: string[] };
  board: FamilyBoardManifest;
  technicalMetrics: {
    dimensionDrift: number;
    gripToHeadProportion: ApplicableFamilyMetric;
    socketDrift: number;
    silhouetteOccupancyMinimum: number;
    silhouetteOccupancyMaximum: number;
    familyMutationBudget: 'passed' | 'blocked';
    constructionReadabilityIndicators: Record<string, {
      requiredPartsPresent: string[];
      missingRequiredParts: string[];
      expectedMaterialRolesPresent: string[];
      constructionNodeNames: string[];
      standardMaterialChannels: string[];
      constructionIdentity: 'bound-stone-binding' | 'forged-eye-socket' | 'structural-assembly' | 'beacon-emissive-core';
    }>;
  };
  dimensions: Record<'familyCoherence' | 'constructionReadability' | 'silhouetteQuality' | 'functionalPlausibility' | 'materialQuality' | 'detailDensity' | 'thumbnailReadability' | 'conditionPlausibility', 'pending-human-review'>;
  automatedTechnicalStatus: 'passed' | 'blocked';
  humanArtApproval: 'pending-human-review';
  nativeEngineAcceptance: 'pending';
  projectAcceptance: 'pending';
}

export type ApplicableFamilyMetric =
  | { status: 'applicable'; formula: 'distance(grip-primary,impact-edge)/total-axe-length'; formulaVersion: 'axe-grip-head-ratio-v1'; values: Record<string, number>; drift: number }
  | { status: 'not-applicable'; reason: 'not-an-axe-family' };

export interface ResolvedFamilyBoardProfile {
  schemaVersion: '1.0';
  profileVersion: '1.0.0';
  projection: { type: 'perspective'; fieldOfView: number; near: number; far: number };
  cameraDirection: [number, number, number];
  worldScale: 1;
  objectOriginRule: 'production-pivot';
  lightingSetup: string;
  lights: ResolvedRenderProfile['lights'];
  background: string;
  exposure: number;
  toneMapping: 'aces-filmic';
  outputColorSpace: 'srgb';
  panel: { width: 320; height: 320; gap: 0 };
  lodLevel: 0;
}

export interface CandidateDirectionBoardSelection {
  candidateId: string;
  directionId: string;
  grammarId: string;
  grammarVersion: string;
  assetState: 'complete';
}

export interface FamilyBoardRenderRequest<Selection = ProductionSelection> {
  familyId: string;
  candidateId: string;
  variants: Array<{
    variantKey: string;
    selection: Selection;
    lod0: ArrayBuffer;
    lod0Path: string;
    lod0Checksum: string;
    materialIds: string[];
    materialRecords: Array<{ id: string; checksum: string }>;
  }>;
  renderProfile: ResolvedFamilyBoardProfile;
}

export interface FamilyBoardManifest<Selection = ProductionSelection, Version extends string = '1.0'> {
  schemaVersion: Version;
  profileVersion: '1.0.0';
  providerClassification: 'production-webgl' | 'deterministic-test-provider';
  inputFingerprint: string;
  finalPngChecksum: string;
  decodedPixelSignature: VisualPixelSignature;
  width: number;
  height: number;
  renderEnvironment: RenderEnvironment;
  renderEnvironmentFingerprint: RenderEnvironmentFingerprint;
  commonCamera: {
    projection: 'perspective';
    fieldOfView: number;
    near: number;
    far: number;
    distance: number;
    position: [number, number, number];
    target: [number, number, number];
  };
  commonWorldScale: 1;
  objectOriginRule: 'production-pivot';
  lightingSetup: string;
  background: string;
  exposure: number;
  toneMapping: 'aces-filmic';
  outputColorSpace: 'srgb';
  lodLevel: 0;
  comparisonEnvelope: { width: number; height: number; depth: number };
  panels: Array<{
    variantKey: string;
    assetState: ProductionAssetState;
    viewport: { x: number; y: 0; width: 320; height: 320 };
    sourceGlbPath: string;
    sourceGlbChecksum: string;
    sourceSelection: Selection;
    sourceMaterialRecords: Array<{ id: string; checksum: string }>;
    silhouettePixels: number;
    panelPixels: number;
    silhouetteOccupancy: number;
  }>;
}

export interface FamilyBoardRenderResult<Selection = ProductionSelection, Version extends string = '1.0'> {
  bytes: Uint8Array;
  environment: RenderEnvironment;
  manifest: FamilyBoardManifest<Selection, Version>;
}

export interface FamilyBoardRenderer {
  readonly providerClassification: FamilyBoardManifest['providerClassification'];
  render(request: FamilyBoardRenderRequest): Promise<FamilyBoardRenderResult>;
  dispose?(): void;
}

export interface ProductionVariantManifest {
  id: string;
  variantKey: string;
  selection: ProductionSelection;
  assetState: ProductionAssetState;
  lodPolicy: LodPolicySnapshot;
  lods: [BuildLodManifestV3, BuildLodManifestV3, BuildLodManifestV3];
  evidence: BuildEvidenceManifest[];
  materialIds: string[];
  crossLodValidation: BuildVariantManifestV2['crossLodValidation'];
}

export type BuildLodManifestV3 = BuildLodManifest & {
  embeddedTextures: EmbeddedGltfTextureAudit[];
  texelDensity: TexelDensityAudit;
};

export interface AssetBuildManifestV3 extends Omit<AssetBuildManifestV2, 'schemaVersion' | 'generatorStage' | 'supportedQualityCeiling' | 'variants' | 'variantValidation'> {
  schemaVersion: '3.0';
  manifestContractVersion: '3.0.0';
  generatorStage: 'realtime-production';
  supportedQualityCeiling: 'game-ready';
  productionPolicy: ProductionPolicySnapshot;
  materials: ProductionMaterialRecord[];
  variants: ProductionVariantManifest[];
  variantValidation: Array<BuildVariantValidationSummary & { assetState: ProductionAssetState }>;
  familyReview: FamilyReviewRecord;
  technicalEligibility: 'passed' | 'blocked';
  humanArtApproval: 'pending-human-review';
  nativeEngineAcceptance: 'pending';
  projectAcceptance: 'pending';
  packageDisposition: 'ordinary-review' | 'blocked-diagnostic';
  requiredFileNameSuffix?: '__blocked-diagnostic.forgepack.zip';
}

export type AssetBuildManifest = AssetBuildManifestV1 | AssetBuildManifestV2 | AssetBuildManifestV3;
export type BuildVariantManifest = BuildVariantManifestV1 | BuildVariantManifestV2;

export interface AssetBuildRecord {
  id: string;
  familyId: string;
  candidateId: string;
  targetProfile: string;
  quality: QualityProfile;
  variantKeys: string[];
  status: 'draft' | 'validating' | 'passed' | 'warning' | 'failed' | 'published';
  manifest: AssetBuildManifest;
  validation: ValidationReport;
  variantValidations: ValidationReport[];
  createdAt: string;
}

export interface FamilyRecord {
  id: string;
  parentFamilyId?: string;
  lineageReason?: string;
  spec: AssetFamilySpec;
  candidates: AssetCandidate[];
  selectedCandidateId?: string;
  buildIds: string[];
  status: 'draft' | 'directions-ready' | 'family-selected' | 'build-ready' | 'validated' | 'published';
  createdAt: string;
  updatedAt: string;
  /** Optional append-only model-assistance review evidence. Historical families omit it. */
  assistance?: import('./core/assistanceHistory').FamilyAssistanceHistory;
}

/** Historical browser/workspace catalog shape. Read-only migration input. */
export interface CatalogSourceRecordV1 {
  id: string;
  sourceProject: string;
  sourceId?: string;
  displayName: string;
  rawCategory?: string;
  tier?: string;
  rawText: string;
  scopeLane: ScopeLane;
  normalizedDomain: NormalizedDomain;
  proposedFamilySlug?: string;
  flags: string[];
  confidence: 'high' | 'medium' | 'low';
  ignored: boolean;
}

export type CatalogFacetKind =
  | 'generate-3d'
  | 'derive-2d'
  | 'generate-animation'
  | 'generate-vfx'
  | 'project-integration'
  | 'project-data'
  | 'external-audio'
  | 'terrain-world';

export type CatalogMappingDisposition =
  | 'proposed'
  | 'accepted'
  | 'rejected'
  | 'deferred'
  | 'unresolved'
  | 'duplicate-alias'
  | 'excluded'
  | 'superseded';

export type CatalogGeneratorCapability =
  | 'supported'
  | 'planning-only'
  | 'requires-template-selection'
  | 'unsupported'
  | 'external-pipeline'
  | 'not-applicable';

export type CatalogPhysicalRelationship =
  | 'canonical-family'
  | 'child-family'
  | 'structural-direction'
  | 'construction-material-variant'
  | 'condition-damage-state'
  | 'assembly-component'
  | 'project-only-alias-binding'
  | 'no-physical-asset'
  | 'unresolved';

export type CatalogSourceRole =
  | 'primary-catalog'
  | 'secondary-hints'
  | 'pipeline-reference'
  | 'naming-reference'
  | 'icon-catalog'
  | 'parser-reference';

export interface ConsumerSourceDocument {
  schemaVersion: '2.0';
  documentId: string;
  path: string;
  role: CatalogSourceRole;
  gitBlobSha: string | null;
  contentSha256: string;
  byteLength: number;
}

export interface ConsumerSourceSnapshot {
  schemaVersion: '2.0';
  snapshotId: string;
  parserVersion: string;
  authority: 'git-object' | 'local-files';
  authorityEvidence: {
    byteVerification: 'git-blob-sha1' | 'sha256-content';
    repositoryAttestation: 'external-unverified' | 'not-applicable';
  };
  repository: string;
  branch: string;
  commitSha: string | null;
  treeSha: string | null;
  documents: ConsumerSourceDocument[];
  manifestSha256: string;
}

export interface CatalogSourceLocation {
  repository: string;
  branch: string;
  commitSha: string | null;
  treeSha: string | null;
  path: string;
  blobSha: string | null;
  byteLength: number;
  section: string;
  subsection: string | null;
  tableHeaderId: string;
  rowOrdinal: number;
  lineStart: number;
  lineEnd: number;
}

/** Current strict source-evidence record. Identity and row-content hashes are intentionally separate. */
export interface CatalogSourceRecord {
  schemaVersion: '2.0';
  id: string;
  snapshotId: string;
  documentId: string;
  sourceKind: 'primary' | 'derived' | 'secondary-hint';
  sourceKey: string | null;
  displayName: string;
  normalizedDomain: NormalizedDomain;
  sourceStatus: string | null;
  tier: string | null;
  location: CatalogSourceLocation;
  rawFields: Record<string, string>;
  normalizedRowHash: string;
  flags: string[];
  confidence: 'high' | 'medium' | 'low';
  presence: 'current' | 'absent';
}

export interface CatalogDemandFacet {
  schemaVersion: '1.0';
  id: string;
  snapshotId: string;
  recordId: string;
  kind: CatalogFacetKind;
  sourceColumn: string;
  sourceValue: string;
  normalizedFacetHash: string;
  flags: string[];
}

export interface CatalogCapabilityState {
  templateEvidence: Array<{ templateId: string; canonicalJson: string; canonicalHash: string }>;
  schemaVersion: '2.0';
  id: string;
  canonicalHash: string;
  snapshotId: string;
  facetId: string;
  state: CatalogGeneratorCapability;
  compatibleTemplateIds: string[];
  reason: string;
  technicalValidity: 'unverified' | 'passed' | 'failed';
  humanApproval: 'pending' | 'approved' | 'rejected';
  engineAcceptance: 'pending' | 'accepted' | 'rejected';
  projectAcceptance: 'pending' | 'accepted' | 'rejected';
}

export interface CatalogProjectBinding {
  key: string;
  value: string;
}

export interface CatalogPhysicalMapping {
  schemaVersion: '2.0';
  id: string;
  canonicalHash: string;
  snapshotId: string;
  recordIds: string[];
  facetIds: string[];
  relationship: CatalogPhysicalRelationship;
  proposedFamilySlug: string | null;
  parentFamilySlug: string | null;
  variantKey: string | null;
  componentKey: string | null;
  projectBindings: CatalogProjectBinding[];
  flags: string[];
  confidence: 'high' | 'medium' | 'low';
  selectedTemplateId: string | null;
  capabilityId: string | null;
  supersedesMappingId: string | null;
}

export interface CatalogMappingDecision {
  schemaVersion: '2.0';
  id: string;
  snapshotId: string;
  mappingId: string;
  mappingCanonicalHash: string;
  recordEvidence: Array<{ recordId: string; normalizedRowHash: string; canonicalHash: string }>;
  facetEvidence: Array<{ facetId: string; normalizedFacetHash: string }>;
  selectedTemplateId: string | null;
  capabilityId: string | null;
  capabilityCanonicalHash: string | null;
  disposition: CatalogMappingDisposition;
  rationale: string;
  sequence: number;
  supersedesDecisionId: string | null;
}

export interface CatalogMappingLedger {
  schemaVersion: '2.0';
  id: string;
  snapshotId: string;
  decisions: CatalogMappingDecision[];
  ledgerHash: string;
}

export interface CatalogSnapshotDiffEntry {
  priorRecordIds: string[];
  currentRecordIds: string[];
  reason: string;
}

export interface CatalogSnapshotDiff {
  schemaVersion: '2.0';
  id: string;
  fromSnapshotId: string;
  toSnapshotId: string;
  fromParserVersion: string;
  toParserVersion: string;
  added: CatalogSnapshotDiffEntry[];
  removed: CatalogSnapshotDiffEntry[];
  changed: CatalogSnapshotDiffEntry[];
  probableRenames: CatalogSnapshotDiffEntry[];
  aliases: CatalogSnapshotDiffEntry[];
  splits: CatalogSnapshotDiffEntry[];
  combined: CatalogSnapshotDiffEntry[];
  unchanged: CatalogSnapshotDiffEntry[];
  diffHash: string;
}

export interface CatalogParseIssue {
  code: string;
  severity: 'warning' | 'error';
  path: string;
  line: number | null;
  message: string;
}

export interface CatalogParseResult {
  schemaVersion: '2.0';
  snapshotId: string;
  parserVersion: string;
  status: 'complete' | 'partial' | 'failed';
  recordCount: number;
  facetCount: number;
  primaryCount: number;
  secondaryCount: number;
  derivedCount: number;
  ignoredTableCount: number;
  issues: CatalogParseIssue[];
  semanticHash: string;
}

export interface CatalogIntakeState {
  schemaVersion: '3.0';
  kind: 'asset-forge-catalog-source';
  snapshots: ConsumerSourceSnapshot[];
  activeSnapshotId: string | null;
  records: CatalogSourceRecord[];
  facets: CatalogDemandFacet[];
  capabilities: CatalogCapabilityState[];
  mappings: CatalogPhysicalMapping[];
  ledgers: CatalogMappingLedger[];
  diffs: CatalogSnapshotDiff[];
  parseResults: CatalogParseResult[];
  legacyRecords: CatalogSourceRecordV1[];
}

export interface RoadmapBenchmark {
  name: string;
  familySlug: string;
  examples: string[];
  proves: string[];
  status: 'available' | 'active' | 'planned' | 'future';
}

export interface RoadmapPhase {
  id: string;
  order: number;
  title: string;
  objective: string;
  capabilities: string[];
  benchmarks: RoadmapBenchmark[];
  exitGate: string[];
}

export interface ProjectSettings {
  workspaceName: string;
  activeProject: string;
  defaultTarget: string;
  defaultQuality: QualityProfile;
  autosave: boolean;
  reduceMotion: boolean;
  aiMode: 'manual-schema' | 'local-template';
}

export interface AppState {
  schemaVersion: 1 | 2;
  collections?: import('./core/collections').CollectionSource[];
  families: FamilyRecord[];
  builds: AssetBuildRecord[];
  ratings: RatingEvent[];
  pairwiseEvents: PairwiseEvent[];
  catalogRecords: CatalogSourceRecordV1[];
  catalogIntake: CatalogIntakeState;
  activeFamilyId?: string;
  settings: ProjectSettings;
  lastSavedAt?: string;
}

export type AppPage = 'collections' | 'library' | 'create' | 'studio' | 'catalog' | 'roadmap' | 'validate' | 'revisions' | 'cache' | 'settings';

export interface Vec2 {
  x: number;
  y: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type EulerRotation = Vec3;

export interface Transform {
  position: Vec3;
  rotation: EulerRotation;
  scale: Vec3;
}

export interface MaterialSpec {
  id: string;
  name: string;
  baseColor: string;
  metallic: number;
  roughness: number;
  emissive?: string;
  emissiveIntensity?: number;
  opacity?: number;
  doubleSided?: boolean;
  tags: string[];
}

export interface MeshData {
  id: string;
  name: string;
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
  materialId: string;
  tags: string[];
}

export interface SocketSpec {
  id: string;
  name: string;
  role: string;
  transform: Transform;
  tags: string[];
}

export interface ColliderSpec {
  id: string;
  name: string;
  type: 'box' | 'sphere' | 'capsule' | 'cylinder' | 'convex-hull';
  transform: Transform;
  size?: Vec3;
  radius?: number;
  height?: number;
  tags: string[];
}

export interface AssetScene {
  id: string;
  name: string;
  meshes: MeshData[];
  materials: MaterialSpec[];
  sockets: SocketSpec[];
  colliders: ColliderSpec[];
  bounds: {
    min: Vec3;
    max: Vec3;
    size: Vec3;
    center: Vec3;
  };
  metadata: {
    generator: string;
    generatorVersion: string;
    familySlug: string;
    variantKey: string;
    candidateId: string;
    lod: number;
    units: 'meters';
    upAxis: 'y';
    deterministic: boolean;
    [key: string]: unknown;
  };
}

export interface GeneratedAsset {
  id: string;
  familyId: string;
  familySlug: string;
  candidateId: string;
  variantKey: string;
  scene: AssetScene;
  lods: AssetScene[];
  metrics: GeometryMetrics;
  recipeChecksum: string;
  generatedAt: string;
}

export interface GeneratorCapability {
  archetype: string;
  templateId: string;
  familySlug: string;
  label: string;
  maturity: 'supported' | 'experimental' | 'planned';
  outputKinds: string[];
  notes: string;
}

export interface PairwiseEvent {
  id: string;
  familyId: string;
  leftCandidateId: string;
  rightCandidateId: string;
  choice: 'left' | 'right' | 'same' | 'skip';
  createdAt: string;
}
