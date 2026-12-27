import JSZip from 'jszip';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type {
  AssetBuildManifestV2,
  AssetBuildRecord,
  AssetCandidate,
  AssetFamilySpec,
  BuildLodManifest,
  BuildLodManifestV2,
  BuildVariantManifestV2,
  LodLevel,
  ProductionAssetState,
  QualityProfile,
  RenderEnvironment,
  ValidationFinding,
  ValidationReport
} from '../types';
import {
  assertCandidateBelongsToFamily,
  assertEnabledTarget,
  assertSafeDeclaredVariantKeys,
  BuildContractError
} from './buildContract';
import { createAssetObject, disposeAssetObject, resolveProductionPivotPolicy } from './geometry';
import type { EvidenceAsset, VisualEvidenceProvider } from './evidence';
import {
  RENDER_ENVIRONMENT_FINGERPRINT_VERSION,
  VISUAL_COMPARISON_ALGORITHM,
  VISUAL_COMPARISON_VERSION,
  VISUAL_INPUT_FINGERPRINT_VERSION,
  assertEvidenceComplete,
  assertEvidenceIntegrity,
  createRenderEnvironmentFingerprint,
  createVisualInputFingerprint
} from './evidence';
import {
  legacyGeneratorCapabilityManifest,
  resolveGeneratorQualityCompatibility,
  resolveLegacyGeneratorQualityCompatibility,
  assertSupportedLegacyGenerator
} from './generators';
import { inspectExportedGlb } from './glbAudit';
import { sha256Hex, stableStringify } from './hash';
import { bindStandardGltfMaterialTextures } from './gltfMaterialBindings';
import type { ProductionMaterialAsset } from './materialPipeline';
import { createId } from './ids';
import { candidateRecipeIdentity, recipeIdentityVersion } from './candidateRecipeIdentity';
import { canonicalJson, canonicalJsonPretty } from '../workspace/contracts';
import {
  assertBuildManifestJsonSchema,
  assertBuildManifestV2JsonSchema,
  assertFamilySpecJsonSchema,
  assertProjectBindingsJsonSchema
} from './jsonSchemaContracts';
import { DETAIL_PROFILE_VERSION, LOD_POLICY_VERSION, resolveLegacyLodPolicy, resolveLodPolicy } from './lodPolicy';
import {
  EVIDENCE_SIGNATURE_ALGORITHM,
  EVIDENCE_SIGNATURE_VERSION,
  PRESENTATION_VERSION,
  RENDER_PROFILE_ID,
  RENDER_PROFILE_VERSION,
  resolveRenderProfile
} from './presentation';
import { assertAssetFamilySpec } from './schema';
import { validateFamily } from './validation';

export interface CompiledLod {
  manifest: BuildLodManifest;
  buffer: ArrayBuffer;
  validation: ValidationReport;
}

export interface CompiledVariant {
  manifest: BuildVariantManifestV2;
  lods: [CompiledLod, CompiledLod, CompiledLod];
  evidence: EvidenceAsset[];
  renderEnvironment: RenderEnvironment;
}

export interface BuildProgressEvent {
  phase: 'lod-rebuild' | 'lod-validation' | 'visual-evidence' | 'variant-complete';
  variantKey: string;
  completedVariants: number;
  totalVariants: number;
}

export const COMPILER_VERSION = '0.3.0';

function asV2LodManifest(manifest: BuildLodManifest): BuildLodManifestV2 {
  const metrics = { ...manifest.metrics } as Partial<BuildLodManifest['metrics']>;
  delete metrics.tangentCoverage;
  delete metrics.nonFiniteUvs;
  delete metrics.nonFiniteTangents;
  delete metrics.invalidTangentHandedness;
  const rootMetadata = { ...manifest.identity.rootMetadata };
  delete rootMetadata.productionSelection;
  const identity: BuildLodManifestV2['identity'] = {
    ...manifest.identity,
    colliders: manifest.identity.colliders.map(({ name, type, dimensions, policy, position, rotation, scale }) => ({
      name,
      type,
      dimensions,
      policy,
      position,
      rotation,
      scale
    })),
    rootMetadata: {
      ...rootMetadata,
      pivotPolicy: 'bounds-center',
      generatorStage: manifest.identity.rootMetadata.generatorStage as BuildLodManifestV2['identity']['rootMetadata']['generatorStage'],
      supportedQualityCeiling: manifest.identity.rootMetadata.supportedQualityCeiling as BuildLodManifestV2['identity']['rootMetadata']['supportedQualityCeiling'],
      resolvedDetailProfile: manifest.identity.rootMetadata.resolvedDetailProfile as BuildLodManifestV2['identity']['rootMetadata']['resolvedDetailProfile']
    }
  };
  return { ...manifest, metrics: metrics as BuildLodManifestV2['metrics'], identity };
}

export async function exportGlb(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  variantKey: string,
  lodLevel: LodLevel,
  buildId: string,
  targetProfile: string,
  quality: QualityProfile,
  policy: ReturnType<typeof resolveLodPolicy>,
  assetState?: ProductionAssetState,
  productionSelection?: import('../types').ProductionSelection,
  productionMaterials?: ProductionMaterialAsset[]
): Promise<CompiledLod> {
  const detailProfile = policy.levels[lodLevel]!.detailProfile;
  const object = createAssetObject(spec, candidate, variantKey, lodLevel, detailProfile, assetState, productionSelection);
  try {
    const exporter = new GLTFExporter();
    const output = await exporter.parseAsync(object, {
      binary: true,
      onlyVisible: true,
      trs: false,
      includeCustomExtensions: true
    });
    const rawBuffer = output instanceof ArrayBuffer ? output : new TextEncoder().encode(JSON.stringify(output)).buffer;
    const buffer = productionMaterials ? bindStandardGltfMaterialTextures(rawBuffer, productionMaterials) : rawBuffer;
    const checksum = await sha256Hex(new Uint8Array(buffer));
    const audit = await inspectExportedGlb(buffer);
    const expectedRootMetadata = {
      familyId: spec.family.familyId,
      familySlug: spec.family.familySlug,
      candidateId: candidate.id,
      variantKey,
      ...(productionSelection ? { productionSelection } : {}),
      lodLevel,
      pivotPolicy: (candidate.grammar ? detailProfile.generatorStage === 'realtime-production' : !!assetState) ? resolveProductionPivotPolicy(spec.family.classification.archetype) : 'bounds-center',
      units: 'meters',
      metersPerUnit: 1,
      upAxis: '+Y',
      forwardAxis: '+Z',
      generatorVersion: detailProfile.generatorVersion,
      generatorStage: detailProfile.generatorStage,
      supportedQualityCeiling: detailProfile.supportedQualityCeiling,
      resolvedDetailProfile: detailProfile
    } as const;
    if (stableStringify(audit.identity.rootMetadata) !== stableStringify(expectedRootMetadata)) {
      throw new BuildContractError('BUILD_IDENTITY_MISMATCH', `Exported GLB root identity differs for ${variantKey}/lod${lodLevel}.`);
    }
    const validation = validateFamily(spec, candidate, audit.metrics, buildId, { profile: targetProfile, quality });
    const manifest: BuildLodManifest = {
      level: lodLevel,
      path: `models/${variantKey}/${assetState ? `${assetState}/` : ''}lod${lodLevel}.glb`,
      checksum,
      metrics: audit.metrics,
      reductionRatio: 1,
      transitionGuidance: {
        minimum: policy.levels[lodLevel]!.transitionScreenCoverage.minimum,
        maximum: policy.levels[lodLevel]!.transitionScreenCoverage.maximum
      },
      identity: audit.identity,
      validationStatus: validation.errors > 0 ? 'blocked' : validation.warnings > 0 ? 'warning' : 'passed'
    };
    return { manifest, buffer, validation };
  } finally {
    disposeAssetObject(object);
  }
}

export function crossLodFindings(lods: [CompiledLod, CompiledLod, CompiledLod], requiredSockets: string[], policy: ReturnType<typeof resolveLodPolicy>): string[] {
  const findings: string[] = [];
  if (new Set(lods.map((lod) => lod.manifest.checksum)).size !== lods.length) findings.push('ERROR: LOD GLB hashes must be unique; a lower LOD reuses another level.');
  for (let level = 1; level <= 2; level += 1) {
    const previous = lods[level - 1]!.manifest.metrics;
    const current = lods[level]!.manifest.metrics;
    if (current.vertexCount >= previous.vertexCount) findings.push(`ERROR: LOD${level} vertex count ${current.vertexCount} is not lower than LOD${level - 1} ${previous.vertexCount}.`);
    if (current.triangleCount >= previous.triangleCount) findings.push(`ERROR: LOD${level} triangle count ${current.triangleCount} is not lower than LOD${level - 1} ${previous.triangleCount}.`);
    const baseTriangles = lods[0].manifest.metrics.triangleCount;
    const ratio = current.triangleCount / baseTriangles;
    const budget = policy.levels[level]!;
    if (ratio < budget.minimumTriangleRatio || ratio > budget.maximumTriangleRatio) {
      findings.push(`ERROR: LOD${level} triangle ratio ${ratio.toFixed(3)} is outside policy range ${budget.minimumTriangleRatio}-${budget.maximumTriangleRatio}.`);
    }
  }
  const baseIdentity = lods[0].manifest.identity;
  const invariantRootMetadata = (metadata: BuildLodManifest['identity']['rootMetadata']) => ({
    familyId: metadata.familyId,
    familySlug: metadata.familySlug,
    candidateId: metadata.candidateId,
    variantKey: metadata.variantKey,
    pivotPolicy: metadata.pivotPolicy,
    units: metadata.units,
    metersPerUnit: metadata.metersPerUnit,
    upAxis: metadata.upAxis,
    forwardAxis: metadata.forwardAxis,
    generatorVersion: metadata.generatorVersion,
    generatorStage: metadata.generatorStage,
    supportedQualityCeiling: metadata.supportedQualityCeiling
  });
  for (const lod of lods) {
    const missing = requiredSockets.filter((socketName) => !lod.manifest.metrics.socketNames.includes(socketName));
    if (missing.length > 0) findings.push(`ERROR: LOD${lod.manifest.level} is missing invariant sockets: ${missing.join(', ')}.`);
    if (lod.manifest.metrics.colliderCount < 1) findings.push(`ERROR: LOD${lod.manifest.level} is missing collider metadata.`);
    if (lod.manifest.metrics.invalidIndexCount > 0) findings.push(`ERROR: LOD${lod.manifest.level} contains ${lod.manifest.metrics.invalidIndexCount} invalid or out-of-range indices.`);
    if (lod.manifest.metrics.incompleteIndexTriangleRemainder > 0) findings.push(`ERROR: LOD${lod.manifest.level} has ${lod.manifest.metrics.incompleteIndexTriangleRemainder} trailing index values that do not form a triangle.`);
    if (lod.manifest.identity.units !== 'meters' || lod.manifest.identity.upAxis !== '+Y' || lod.manifest.identity.forwardAxis !== '+Z') findings.push(`ERROR: LOD${lod.manifest.level} units or axes differ from the portable contract.`);
    const pivotDrift = Math.hypot(
      lod.manifest.identity.pivot.x - baseIdentity.pivot.x,
      lod.manifest.identity.pivot.y - baseIdentity.pivot.y,
      lod.manifest.identity.pivot.z - baseIdentity.pivot.z
    );
    if (pivotDrift > 0.000001) findings.push(`ERROR: LOD${lod.manifest.level} root pivot drift ${pivotDrift.toFixed(6)} exceeds tolerance.`);
    if (stableStringify(lod.manifest.identity.semanticMaterialSlots) !== stableStringify(baseIdentity.semanticMaterialSlots)) findings.push(`ERROR: LOD${lod.manifest.level} semantic material-slot declaration differs from LOD0.`);
    if (stableStringify(lod.manifest.identity.sockets) !== stableStringify(baseIdentity.sockets)) findings.push(`ERROR: LOD${lod.manifest.level} socket set or exact world transforms differ from LOD0.`);
    if (stableStringify(lod.manifest.identity.colliders) !== stableStringify(baseIdentity.colliders)) findings.push(`ERROR: LOD${lod.manifest.level} canonical collider definition differs from LOD0.`);
    if (stableStringify(invariantRootMetadata(lod.manifest.identity.rootMetadata)) !== stableStringify(invariantRootMetadata(baseIdentity.rootMetadata))) findings.push(`ERROR: LOD${lod.manifest.level} invariant root identity differs from LOD0.`);
    const baseBounds = lods[0].manifest.metrics.bounds;
    for (const axis of ['width', 'height', 'depth'] as const) {
      const drift = Math.abs(lod.manifest.metrics.bounds[axis] - baseBounds[axis]) / baseBounds[axis];
      if (drift > 0.12) findings.push(`ERROR: LOD${lod.manifest.level} ${axis} bound drift ${drift.toFixed(3)} exceeds 0.12.`);
    }
  }
  if (findings.length === 0) findings.push('PASS: LOD0, LOD1, and LOD2 decrease monotonically and preserve bounds, sockets, and collider invariants.');
  return findings;
}

function aggregateLodValidation(
  spec: AssetFamilySpec,
  buildId: string,
  variantKey: string,
  lods: [CompiledLod, CompiledLod, CompiledLod],
  crossFindings: string[],
  createdAt: string
): ValidationReport {
  const base = aggregateVariantValidations(spec, buildId, ['lod0', 'lod1', 'lod2'], lods.map((lod) => lod.validation), createdAt);
  const crossEntries: ValidationFinding[] = crossFindings.map((detail, index) => ({
    id: `${variantKey}:cross-lod:${index}`,
    category: detail.startsWith('ERROR:') ? 'geometry' : 'performance',
    severity: detail.startsWith('ERROR:') ? 'error' : 'pass',
    title: detail.startsWith('ERROR:') ? 'LOD chain invariant failed' : 'LOD chain invariants passed',
    detail: `[${variantKey}] ${detail}`,
    repairable: detail.startsWith('ERROR:')
  }));
  const findings = [...base.findings, ...crossEntries];
  return {
    ...base,
    id: `validation_${buildId}_${variantKey}`,
    findings,
    passed: findings.filter((entry) => entry.severity === 'pass').length,
    warnings: findings.filter((entry) => entry.severity === 'warning').length,
    errors: findings.filter((entry) => entry.severity === 'error').length
  };
}

export function aggregateVariantValidations(
  spec: AssetFamilySpec,
  buildId: string,
  variantKeys: string[],
  reports: ValidationReport[],
  createdAt: string
): ValidationReport {
  if (variantKeys.length === 0 || variantKeys.length !== reports.length) {
    throw new BuildContractError('BUILD_IDENTITY_MISMATCH', 'Every requested variant must have exactly one validation report.');
  }
  const findings: ValidationFinding[] = reports.flatMap((report, reportIndex) =>
    report.findings.map((entry, findingIndex) => ({
      ...entry,
      id: `${variantKeys[reportIndex]}:${findingIndex}:${entry.id}`,
      detail: `[${variantKeys[reportIndex]}] ${entry.detail}`
    }))
  );
  return {
    id: `validation_${buildId}`,
    familyId: spec.family.familyId,
    buildId,
    profile: spec.validationProfile,
    findings,
    passed: findings.filter((entry) => entry.severity === 'pass').length,
    warnings: findings.filter((entry) => entry.severity === 'warning').length,
    errors: findings.filter((entry) => entry.severity === 'error').length,
    createdAt
  };
}

export async function recipeChecksumFor(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  variantKeys: string[],
  targetProfile: string,
  quality: QualityProfile
): Promise<string> {
  const capability = assertSupportedLegacyGenerator(spec.family.classification.archetype);
  const resolvedLodPolicy = resolveLegacyLodPolicy(capability.archetype, targetProfile, quality);
  const resolvedRenderProfile = resolveRenderProfile(capability.archetype);
  const identity = {
    recipeIdentityVersion: recipeIdentityVersion(candidate),
    spec,
    candidate: candidateRecipeIdentity(spec, candidate),
    variantKeys,
    targetProfile,
    quality,
    compilerVersion: COMPILER_VERSION,
    generatorVersion: legacyGeneratorCapabilityManifest.generatorVersion,
    generatorStage: capability.stage,
    supportedQualityCeiling: capability.supportedQualityCeiling,
    lodPolicyVersion: LOD_POLICY_VERSION,
    detailProfileVersion: DETAIL_PROFILE_VERSION,
    resolvedLodPolicy,
    renderProfileId: RENDER_PROFILE_ID,
    renderProfileVersion: RENDER_PROFILE_VERSION,
    presentationVersion: PRESENTATION_VERSION,
    resolvedRenderProfile,
    evidenceSignatureAlgorithm: EVIDENCE_SIGNATURE_ALGORITHM,
    evidenceSignatureVersion: EVIDENCE_SIGNATURE_VERSION,
    visualInputFingerprintVersion: VISUAL_INPUT_FINGERPRINT_VERSION,
    renderEnvironmentFingerprintVersion: RENDER_ENVIRONMENT_FINGERPRINT_VERSION,
    visualComparisonAlgorithm: VISUAL_COMPARISON_ALGORITHM,
    visualComparisonVersion: VISUAL_COMPARISON_VERSION
  };
  return sha256Hex(candidate.grammar ? canonicalJson(JSON.parse(JSON.stringify(identity))) : stableStringify(identity));
}

function applyGeneratorQualityGate(
  report: ValidationReport,
  variantKey: string,
  compatibility: ReturnType<typeof resolveGeneratorQualityCompatibility>
): ValidationReport {
  const gate: ValidationFinding = {
    id: `${variantKey}:generator-stage-quality`,
    category: 'engine',
    severity: compatibility.supported ? 'pass' : 'error',
    title: compatibility.supported ? 'Generator stage supports the quality declaration' : 'Quality declaration exceeds generator stage',
    detail: `[${variantKey}] ${compatibility.explanation}`,
    repairable: !compatibility.supported
  };
  const findings = [...report.findings, gate];
  return {
    ...report,
    findings,
    passed: findings.filter((entry) => entry.severity === 'pass').length,
    warnings: findings.filter((entry) => entry.severity === 'warning').length,
    errors: findings.filter((entry) => entry.severity === 'error').length
  };
}

async function compileBuildInternal(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  variantKeys: string[],
  targetProfile: string,
  quality: QualityProfile,
  evidenceProvider: VisualEvidenceProvider,
  onProgress?: (event: BuildProgressEvent) => void,
  signal?: AbortSignal
): Promise<{ record: AssetBuildRecord; variants: CompiledVariant[] }> {
  assertAssetFamilySpec(spec);
  assertFamilySpecJsonSchema(spec);
  assertProjectBindingsJsonSchema(spec.projectBindings);
  assertCandidateBelongsToFamily(spec, candidate);
  assertEnabledTarget(spec, targetProfile);
  assertSafeDeclaredVariantKeys(spec, variantKeys);

  const capability = assertSupportedLegacyGenerator(spec.family.classification.archetype);
  const qualityCompatibility = resolveLegacyGeneratorQualityCompatibility(capability.archetype, quality);
  const renderProfile = resolveRenderProfile(capability.archetype);

  const normalizedVariantKeys = [...variantKeys];
  const recipeChecksum = await recipeChecksumFor(spec, candidate, normalizedVariantKeys, targetProfile, quality);
  const buildId = candidate.grammar ? `build_${recipeChecksum.slice(0, 20)}` : createId('build');
  const createdAt = new Date().toISOString();
  let renderEnvironment: RenderEnvironment | undefined;
  const variants: CompiledVariant[] = [];
  const variantValidations: ValidationReport[] = [];
  for (const [variantIndex, variantKey] of normalizedVariantKeys.entries()) {
    const policy = resolveLegacyLodPolicy(spec.family.classification.archetype, targetProfile, quality);
    onProgress?.({ phase: 'lod-rebuild', variantKey, completedVariants: variantIndex, totalVariants: normalizedVariantKeys.length });
    const lods = await Promise.all(([0, 1, 2] as LodLevel[]).map((level) => exportGlb(spec, candidate, variantKey, level, buildId, targetProfile, quality, policy))) as [CompiledLod, CompiledLod, CompiledLod];
    const baseTriangles = lods[0].manifest.metrics.triangleCount;
    for (const lod of lods) lod.manifest.reductionRatio = Number((lod.manifest.metrics.triangleCount / baseTriangles).toFixed(6));
    onProgress?.({ phase: 'lod-validation', variantKey, completedVariants: variantIndex, totalVariants: normalizedVariantKeys.length });
    const findings = crossLodFindings(lods, spec.family.familyDna.requiredSockets, policy);
    onProgress?.({ phase: 'visual-evidence', variantKey, completedVariants: variantIndex, totalVariants: normalizedVariantKeys.length });
    const evidenceRequest = { spec, candidate, variantKey, lodLevels: [0, 1, 2] as const, lodPolicy: policy, renderProfile, signal };
    const evidenceResult = await evidenceProvider.render(evidenceRequest);
    assertEvidenceComplete(evidenceResult.assets, { variantKey, renderProfile });
    if (renderEnvironment && stableStringify(renderEnvironment) !== stableStringify(evidenceResult.environment)) {
      throw new BuildContractError('BUILD_IDENTITY_MISMATCH', 'Visual evidence render environment changed within one build.');
    }
    renderEnvironment = evidenceResult.environment;
    const crossBlocked = findings.some((finding) => finding.startsWith('ERROR:'));
    const manifest: BuildVariantManifestV2 = {
      id: candidate.grammar ? `variant_${recipeChecksum.slice(0, 20)}_${variantIndex}` : createId('variant'),
      variantKey,
      lodPolicy: policy,
      lods: lods.map((lod) => asV2LodManifest(lod.manifest)) as [BuildLodManifestV2, BuildLodManifestV2, BuildLodManifestV2],
      evidence: evidenceResult.assets.map((asset) => asset.manifest),
      crossLodValidation: {
        status: crossBlocked || lods.some((lod) => lod.manifest.validationStatus === 'blocked') ? 'blocked' : lods.some((lod) => lod.manifest.validationStatus === 'warning') ? 'warning' : 'passed',
        findings
      }
    };
    variants.push({ manifest, lods, evidence: evidenceResult.assets, renderEnvironment: evidenceResult.environment });
    variantValidations.push(applyGeneratorQualityGate(
      aggregateLodValidation(spec, buildId, variantKey, lods, findings, createdAt),
      variantKey,
      qualityCompatibility
    ));
    onProgress?.({ phase: 'variant-complete', variantKey, completedVariants: variantIndex + 1, totalVariants: normalizedVariantKeys.length });
  }
  if (!renderEnvironment) throw new BuildContractError('BUILD_IDENTITY_MISMATCH', 'A v2 build requires canonical visual evidence.');
  const renderEnvironmentFingerprint = await createRenderEnvironmentFingerprint(renderEnvironment);
  const validation = aggregateVariantValidations(spec, buildId, normalizedVariantKeys, variantValidations, createdAt);
  const manifest: AssetBuildManifestV2 = {
    schemaVersion: '2.0',
    buildId,
    familyId: spec.family.familyId,
    familySlug: spec.family.familySlug,
    candidateId: candidate.id,
    candidateSeed: candidate.seed,
    recipeChecksum,
    targetProfile,
    quality,
    compilerVersion: COMPILER_VERSION,
    generatorVersion: legacyGeneratorCapabilityManifest.generatorVersion,
    generatorStage: capability.stage,
    supportedQualityCeiling: capability.supportedQualityCeiling,
    lodPolicyVersion: LOD_POLICY_VERSION,
    renderProfileId: RENDER_PROFILE_ID,
    renderProfileVersion: RENDER_PROFILE_VERSION,
    presentationVersion: PRESENTATION_VERSION,
    evidenceSignatureAlgorithm: EVIDENCE_SIGNATURE_ALGORITHM,
    evidenceSignatureVersion: EVIDENCE_SIGNATURE_VERSION,
    visualInputFingerprintVersion: VISUAL_INPUT_FINGERPRINT_VERSION,
    renderEnvironmentFingerprintVersion: RENDER_ENVIRONMENT_FINGERPRINT_VERSION,
    visualComparisonAlgorithm: VISUAL_COMPARISON_ALGORITHM,
    visualComparisonVersion: VISUAL_COMPARISON_VERSION,
    resolvedRenderProfile: renderProfile,
    renderEnvironment,
    renderEnvironmentFingerprint,
    variants: variants.map((entry) => entry.manifest),
    variantValidation: normalizedVariantKeys.map((variantKey, index) => {
      const report = variantValidations[index]!;
      return {
        variantKey,
        status: report.errors > 0 ? 'blocked' : report.warnings > 0 ? 'warning' : 'passed',
        passed: report.passed,
        warnings: report.warnings,
        errors: report.errors
      };
    }),
    provenanceStatus: 'incomplete',
    approvalStatus: validation.errors > 0 ? 'blocked' : 'eligible-for-review',
    generatedAt: createdAt
  };
  assertBuildManifestV2JsonSchema(manifest);
  const status = validation.errors > 0 ? 'failed' : validation.warnings > 0 ? 'warning' : 'passed';
  const record: AssetBuildRecord = {
    id: buildId,
    familyId: spec.family.familyId,
    candidateId: candidate.id,
    targetProfile,
    quality,
    variantKeys: normalizedVariantKeys,
    status,
    manifest,
    validation,
    variantValidations,
    createdAt
  };
  return { record, variants };
}

export async function compileBuild(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  variantKeys: string[],
  targetProfile: string,
  quality: QualityProfile,
  evidenceProvider: VisualEvidenceProvider,
  onProgress?: (event: BuildProgressEvent) => void,
  signal?: AbortSignal
): Promise<{ record: AssetBuildRecord; variants: CompiledVariant[] }> {
  evidenceProvider.beginReferenceTransaction?.();
  try {
    const result = await compileBuildInternal(spec, candidate, variantKeys, targetProfile, quality, evidenceProvider, onProgress, signal);
    await assertPackageIdentity(spec, candidate, result.record, result.variants);
    evidenceProvider.commitReferenceTransaction?.();
    return result;
  } catch (error) {
    evidenceProvider.rollbackReferenceTransaction?.();
    throw error;
  }
}

function identityMismatch(message: string): never {
  throw new BuildContractError('BUILD_IDENTITY_MISMATCH', message);
}

export async function assertPackageIdentity(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  record: AssetBuildRecord,
  variants: CompiledVariant[]
): Promise<void> {
  assertAssetFamilySpec(spec);
  assertFamilySpecJsonSchema(spec);
  assertProjectBindingsJsonSchema(spec.projectBindings);
  assertBuildManifestJsonSchema(record.manifest);
  assertCandidateBelongsToFamily(spec, candidate);
  assertEnabledTarget(spec, record.targetProfile);
  assertSafeDeclaredVariantKeys(spec, record.variantKeys);
  if (record.manifest.schemaVersion === '1.0') {
    throw new BuildContractError('LEGACY_REBUILD_REQUIRED', 'AssetBuildManifest v1.0 is historical evidence and must be rebuilt before v2 packaging.');
  }
  const manifest = record.manifest;
  assertBuildManifestV2JsonSchema(manifest);

  const capability = assertSupportedLegacyGenerator(spec.family.classification.archetype);
  const expectedRenderProfile = resolveRenderProfile(capability.archetype);
  const qualityCompatibility = resolveLegacyGeneratorQualityCompatibility(capability.archetype, record.quality);
  if (manifest.compilerVersion !== COMPILER_VERSION) identityMismatch('Compiler version differs from the current compiler.');
  if (manifest.generatorVersion !== legacyGeneratorCapabilityManifest.generatorVersion) identityMismatch('Generator version differs from the historical v2 capability manifest.');
  if (manifest.generatorStage !== capability.stage || manifest.supportedQualityCeiling !== capability.supportedQualityCeiling) identityMismatch('Generator stage or supported quality ceiling differs from the current capability manifest.');
  if (manifest.lodPolicyVersion !== LOD_POLICY_VERSION) identityMismatch('LOD policy version differs from the current compiler.');
  if (manifest.renderProfileId !== RENDER_PROFILE_ID || manifest.renderProfileVersion !== RENDER_PROFILE_VERSION) identityMismatch('Render profile identity differs from the current compiler.');
  if (manifest.presentationVersion !== PRESENTATION_VERSION) identityMismatch('Presentation version differs from the current compiler.');
  if (manifest.evidenceSignatureAlgorithm !== EVIDENCE_SIGNATURE_ALGORITHM || manifest.evidenceSignatureVersion !== EVIDENCE_SIGNATURE_VERSION) identityMismatch('Evidence signature identity differs from the current compiler.');
  if (manifest.visualInputFingerprintVersion !== VISUAL_INPUT_FINGERPRINT_VERSION
    || manifest.renderEnvironmentFingerprintVersion !== RENDER_ENVIRONMENT_FINGERPRINT_VERSION
    || manifest.visualComparisonAlgorithm !== VISUAL_COMPARISON_ALGORITHM
    || manifest.visualComparisonVersion !== VISUAL_COMPARISON_VERSION) identityMismatch('Visual fingerprint or comparison identity differs from the current compiler.');
  if (stableStringify(manifest.resolvedRenderProfile) !== stableStringify(expectedRenderProfile)) identityMismatch('Resolved render profile differs from the current compiler.');
  const expectedEnvironmentFingerprint = await createRenderEnvironmentFingerprint(manifest.renderEnvironment);
  if (stableStringify(manifest.renderEnvironmentFingerprint) !== stableStringify(expectedEnvironmentFingerprint)) identityMismatch('Render environment fingerprint does not match the recorded environment.');

  if (record.id !== manifest.buildId) identityMismatch('Build record and manifest build IDs differ.');
  if (record.familyId !== spec.family.familyId || manifest.familyId !== spec.family.familyId) identityMismatch('Build family identity does not match the source family.');
  if (manifest.familySlug !== spec.family.familySlug) identityMismatch('Build family slug does not match the source family.');
  if (record.candidateId !== candidate.id || manifest.candidateId !== candidate.id || manifest.candidateSeed !== candidate.seed) identityMismatch('Build candidate identity does not match the selected candidate.');
  if (record.targetProfile !== manifest.targetProfile || record.quality !== manifest.quality) identityMismatch('Build target or quality differs from the manifest.');
  if (record.createdAt !== manifest.generatedAt) identityMismatch('Build and manifest timestamps differ.');
  if (record.validation.buildId !== record.id || record.validation.familyId !== spec.family.familyId) identityMismatch('Aggregate validation identity does not match the build.');
  if (record.variantKeys.length !== variants.length || variants.length !== manifest.variants.length) identityMismatch('Build, manifest, and compiled variant counts differ.');
  if (record.variantValidations.length !== variants.length || manifest.variantValidation.length !== variants.length) identityMismatch('Per-variant validation evidence is incomplete.');

  const expectedRecipeChecksum = await recipeChecksumFor(spec, candidate, record.variantKeys, record.targetProfile, record.quality);
  if (manifest.recipeChecksum !== expectedRecipeChecksum) identityMismatch('Recipe checksum does not match the source, candidate, variants, and target.');
  if (candidate.grammar && record.id !== `build_${expectedRecipeChecksum.slice(0, 20)}`) identityMismatch('Grammar build ID differs from its semantic recipe identity.');

  const packagedPaths = new Set<string>();

  for (const [index, variant] of variants.entries()) {
    const key = record.variantKeys[index]!;
    const manifestVariant = manifest.variants[index];
    const validation = record.variantValidations[index];
    const validationSummary = manifest.variantValidation[index];
    if (!manifestVariant || !validation || !validationSummary) identityMismatch(`Variant ${key} is missing build evidence.`);
    if (variant.manifest.variantKey !== key || manifestVariant.variantKey !== key || validationSummary.variantKey !== key) identityMismatch(`Variant identity mismatch at index ${index}.`);
    if (stableStringify(variant.manifest) !== stableStringify(manifestVariant)) identityMismatch(`Compiled and recorded variant manifests differ for ${key}.`);
    const expectedPolicy = resolveLegacyLodPolicy(capability.archetype, record.targetProfile, record.quality);
    if (stableStringify(manifestVariant.lodPolicy) !== stableStringify(expectedPolicy)) identityMismatch(`Resolved LOD policy differs from the current compiler for ${key}.`);
    if (stableStringify(variant.renderEnvironment) !== stableStringify(manifest.renderEnvironment)) identityMismatch(`Visual evidence environment differs for ${key}.`);
    const evidenceRequest = { spec, candidate, variantKey: key, lodLevels: [0, 1, 2] as const, lodPolicy: expectedPolicy, renderProfile: manifest.resolvedRenderProfile };
    const visualInputFingerprint = await createVisualInputFingerprint(evidenceRequest);
    if (variant.lods.length !== 3 || manifestVariant.lods.length !== 3) identityMismatch(`Variant ${key} requires exactly three LODs.`);
    const auditedLods: [CompiledLod, CompiledLod, CompiledLod] = [] as unknown as [CompiledLod, CompiledLod, CompiledLod];
    for (const [lodIndex, lod] of variant.lods.entries()) {
      const manifestLod = manifestVariant.lods[lodIndex];
      if (!manifestLod || lod.manifest.level !== lodIndex || manifestLod.level !== lodIndex) identityMismatch(`LOD ordering differs for ${key}.`);
      if (lod.manifest.path !== `models/${key}/lod${lodIndex}.glb` || manifestLod.path !== lod.manifest.path) identityMismatch(`LOD path mismatch for ${key}/lod${lodIndex}.`);
      if (packagedPaths.has(manifestLod.path)) identityMismatch(`Duplicate package path ${manifestLod.path}.`);
      packagedPaths.add(manifestLod.path);
      if (await sha256Hex(new Uint8Array(lod.buffer)) !== manifestLod.checksum) identityMismatch(`Compiled GLB checksum mismatch for ${key}/lod${lodIndex}.`);
      try {
        const audit = await inspectExportedGlb(lod.buffer);
        const auditedV2 = asV2LodManifest({ ...lod.manifest, metrics: audit.metrics, identity: audit.identity });
        if (stableStringify(auditedV2.identity) !== stableStringify(manifestLod.identity)) identityMismatch(`Packaged GLB identity differs from the manifest for ${key}/lod${lodIndex}.`);
        if (stableStringify(auditedV2.metrics) !== stableStringify(manifestLod.metrics)) identityMismatch(`Packaged GLB metrics differ from the manifest for ${key}/lod${lodIndex}.`);
        const expectedRootMetadata = {
          familyId: spec.family.familyId,
          familySlug: spec.family.familySlug,
          candidateId: candidate.id,
          variantKey: key,
          lodLevel: lodIndex,
          pivotPolicy: 'bounds-center',
          units: 'meters',
          metersPerUnit: 1,
          upAxis: '+Y',
          forwardAxis: '+Z',
          generatorVersion: legacyGeneratorCapabilityManifest.generatorVersion,
          generatorStage: capability.stage,
          supportedQualityCeiling: capability.supportedQualityCeiling,
          resolvedDetailProfile: expectedPolicy.levels[lodIndex]!.detailProfile
        };
        if (stableStringify(audit.identity.rootMetadata) !== stableStringify(expectedRootMetadata)) identityMismatch(`Packaged GLB root metadata differs from the build source for ${key}/lod${lodIndex}.`);
        if (audit.metrics.invalidIndexCount > 0 || audit.metrics.incompleteIndexTriangleRemainder > 0 || audit.metrics.nonFinitePositions > 0) identityMismatch(`Packaged GLB geometry is malformed for ${key}/lod${lodIndex}.`);
        auditedLods[lodIndex] = { ...lod, manifest: { ...lod.manifest, metrics: audit.metrics, identity: audit.identity } };
      } catch (error) {
        identityMismatch(error instanceof Error ? error.message : `Exported GLB identity mismatch for ${key}/lod${lodIndex}.`);
      }
    }
    const baseTriangles = auditedLods[0].manifest.metrics.triangleCount;
    for (const auditedLod of auditedLods) {
      const actualRatio = Number((auditedLod.manifest.metrics.triangleCount / baseTriangles).toFixed(6));
      if (auditedLod.manifest.reductionRatio !== actualRatio) identityMismatch(`Stored reduction ratio does not match packaged GLB geometry for ${key}/lod${auditedLod.manifest.level}.`);
      const policyLevel = expectedPolicy.levels[auditedLod.manifest.level]!;
      if (actualRatio < policyLevel.minimumTriangleRatio || actualRatio > policyLevel.maximumTriangleRatio) identityMismatch(`Packaged GLB complexity ratio ${actualRatio} is outside stored policy ${policyLevel.minimumTriangleRatio}-${policyLevel.maximumTriangleRatio} for ${key}/lod${auditedLod.manifest.level}.`);
    }
    const actualCrossFindings = crossLodFindings(auditedLods, spec.family.familyDna.requiredSockets, expectedPolicy);
    const actualCrossBlocked = actualCrossFindings.some((finding) => finding.startsWith('ERROR:'));
    const actualCrossStatus = actualCrossBlocked || auditedLods.some((lod) => lod.manifest.validationStatus === 'blocked')
      ? 'blocked'
      : auditedLods.some((lod) => lod.manifest.validationStatus === 'warning') ? 'warning' : 'passed';
    if (stableStringify(manifestVariant.crossLodValidation.findings) !== stableStringify(actualCrossFindings)
      || manifestVariant.crossLodValidation.status !== actualCrossStatus) identityMismatch(`Cross-LOD validation does not match packaged GLB geometry for ${key}.`);
    if (new Set(manifestVariant.lods.map((lod) => lod.checksum)).size !== 3) identityMismatch(`LOD GLB hashes are not unique for ${key}.`);
    assertEvidenceComplete(variant.evidence, { variantKey: key, renderProfile: manifest.resolvedRenderProfile });
    await assertEvidenceIntegrity(variant.evidence, { variantKey: key, renderProfile: manifest.resolvedRenderProfile, environment: manifest.renderEnvironment, visualInputFingerprint });
    if (variant.evidence.length !== manifestVariant.evidence.length) identityMismatch(`Visual evidence count differs for ${key}.`);
    for (const [evidenceIndex, evidence] of variant.evidence.entries()) {
      const manifestEvidence = manifestVariant.evidence[evidenceIndex];
      if (!manifestEvidence || stableStringify(evidence.manifest) !== stableStringify(manifestEvidence)) identityMismatch(`Visual evidence manifest differs for ${key} at index ${evidenceIndex}.`);
      if (packagedPaths.has(evidence.manifest.path)) identityMismatch(`Duplicate package path ${evidence.manifest.path}.`);
      packagedPaths.add(evidence.manifest.path);
      if (await sha256Hex(evidence.bytes) !== manifestEvidence.checksum) identityMismatch(`Visual evidence checksum mismatch for ${evidence.manifest.path}.`);
    }
    if (validation.familyId !== spec.family.familyId || validation.buildId !== record.id) identityMismatch(`Variant validation identity mismatch for ${key}.`);
    if (validationSummary.errors !== validation.errors || validationSummary.warnings !== validation.warnings || validationSummary.passed !== validation.passed) identityMismatch(`Variant validation summary mismatch for ${key}.`);
    const expectedVariantStatus = validation.errors > 0 ? 'blocked' : validation.warnings > 0 ? 'warning' : 'passed';
    if (validationSummary.status !== expectedVariantStatus) identityMismatch(`Variant validation status mismatch for ${key}.`);
  }

  const validationTotals = record.variantValidations.reduce(
    (totals, report) => ({
      passed: totals.passed + report.passed,
      warnings: totals.warnings + report.warnings,
      errors: totals.errors + report.errors
    }),
    { passed: 0, warnings: 0, errors: 0 }
  );
  if (validationTotals.passed !== record.validation.passed || validationTotals.warnings !== record.validation.warnings || validationTotals.errors !== record.validation.errors) {
    identityMismatch('Aggregate validation totals do not match the per-variant reports.');
  }
  const blocked = record.validation.errors > 0 || record.variantValidations.some((report) => report.errors > 0);
  if (!qualityCompatibility.supported && !blocked) identityMismatch('A quality declaration above the generator ceiling must block the build.');
  if (blocked && (record.status !== 'failed' || manifest.approvalStatus !== 'blocked')) identityMismatch('A failed variant must block the complete build.');
  if (!blocked && manifest.approvalStatus !== 'eligible-for-review') identityMismatch('A non-blocked build must be labeled eligible-for-review.');
  if (!blocked) {
    const expectedStatus = record.validation.warnings > 0 ? 'warning' : 'passed';
    if (record.status !== expectedStatus) identityMismatch('Build status does not match aggregate validation.');
  }
}


function validationMarkdown(record: AssetBuildRecord): string {
  const rows = record.validation.findings.map((finding) => `| ${finding.severity.toUpperCase()} | ${finding.category} | ${finding.title} | ${finding.detail.replaceAll('|', '\\|')} |`);
  return `# Validation report\n\n- Build: \`${record.id}\`\n- Profile: \`${record.validation.profile}\`\n- Passed: ${record.validation.passed}\n- Warnings: ${record.validation.warnings}\n- Errors: ${record.validation.errors}\n\n| Result | Category | Check | Detail |\n|---|---|---|---|\n${rows.join('\n')}\n`;
}

function unityPostprocessor(): string {
  return `// Generated integration helper from app-3d-asset-forge.\n// Place this file under an Editor folder inside a Unity project.\nusing UnityEditor;\n\npublic sealed class AssetForgeModelPostprocessor : AssetPostprocessor\n{\n    private void OnPreprocessModel()\n    {\n        if (!assetPath.Contains("/AssetForgeImports/")) return;\n        var importer = (ModelImporter)assetImporter;\n        importer.globalScale = 1f;\n        importer.useFileScale = true;\n        importer.importBlendShapes = true;\n        importer.importVisibility = true;\n        importer.importCameras = false;\n        importer.importLights = false;\n        importer.importNormals = ModelImporterNormals.Import;\n        importer.importTangents = ModelImporterTangents.CalculateMikk;\n        importer.isReadable = false;\n        importer.meshCompression = ModelImporterMeshCompression.Off;\n        importer.optimizeMeshPolygons = true;\n        importer.optimizeMeshVertices = true;\n        importer.addCollider = false; // Use the package metadata to author deliberate colliders.\n    }\n}\n`;
}

function unityReadme(spec: AssetFamilySpec, record: AssetBuildRecord): string {
  return `# Unity HDRP staging\n\nThis package contains GLB files in meters with Y-up orientation. Unity does not guarantee native GLB import in every editor configuration, so install and approve a maintained glTF importer before importing.\n\nRecommended staging path:\n\n\`Assets/AssetForgeImports/${spec.family.familySlug}/${record.id}/\`\n\n1. Copy the generated models and this Editor postprocessor into a disposable Unity worktree or staging project.\n2. Import each variant's lod0.glb, lod1.glb, and lod2.glb, then deliberately assemble them into a Unity LODGroup using the manifest transition guidance. This package does not claim that native group is accepted.\n3. Rebuild target-native HDRP materials rather than assuming portable PBR maps equal a final HDRP look.\n4. Create deliberate colliders from the socket/collider policy in the source recipe.\n5. Validate scale, pivot, orientation, sockets, material slots, shaders, LOD policy, serialized references, transitions, and runtime instantiation.\n6. Promote into the consumer project only after technical and human art review.\n\nProject bindings in this package are aliases and integration metadata; they do not change Asset Forge canonical identity.\n`;
}

function unrealReadme(spec: AssetFamilySpec, record: AssetBuildRecord): string {
  return `# Unreal staging\n\nRecommended content path:\n\n\`/Game/AssetForgeImports/${spec.family.familySlug}/${record.id}/\`\n\n1. Import each variant's lod0.glb, lod1.glb, and lod2.glb into a disposable content folder.\n2. Confirm meters-to-centimeters conversion, Y-up source orientation, normals, tangents, material slots, pivots, and sockets.\n3. Assemble the three source meshes into an Unreal Static Mesh LOD group using the manifest transition guidance; this advisory package does not claim that native group is accepted.\n4. Rebuild target-native material instances and collision policy.\n5. Run representative in-editor and packaged runtime smoke tests, including LOD transitions.\n6. Promote only after validation and art approval.\n\nThe included JSON profile is advisory metadata, not an automated Unreal Editor mutation.\n`;
}

export async function createForgePackage(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  record: AssetBuildRecord,
  variants: CompiledVariant[]
): Promise<Blob> {
  await assertPackageIdentity(spec, candidate, record, variants);
  if (record.manifest.schemaVersion !== '2.0') throw new BuildContractError('LEGACY_REBUILD_REQUIRED', 'Rebuild this historical v1 record before packaging.');
  const manifest = record.manifest;
  const zip = new JSZip();
  const serializeRecipe = candidate.grammar ? (value: unknown) => canonicalJsonPretty(JSON.parse(JSON.stringify(value))) : (value: unknown) => stableStringify(value, 2);
  zip.file('recipe.json', serializeRecipe({ spec, selectedCandidate: candidate }));
  zip.file('recipe.lock.json', serializeRecipe({
    schemaVersion: spec.schemaVersion,
    ...(candidate.grammar ? { recipeIdentityVersion: recipeIdentityVersion(candidate), candidateContractVersion: candidate.candidateContractVersion, candidateGrammar: candidate.grammar } : {}),
    compiler: 'app-3d-asset-forge-browser-compiler',
    compilerVersion: manifest.compilerVersion,
    generatorVersion: manifest.generatorVersion,
    generatorStage: manifest.generatorStage,
    supportedQualityCeiling: manifest.supportedQualityCeiling,
    lodPolicyVersion: manifest.lodPolicyVersion,
    detailProfileVersion: DETAIL_PROFILE_VERSION,
    renderProfileId: manifest.renderProfileId,
    renderProfileVersion: manifest.renderProfileVersion,
    presentationVersion: manifest.presentationVersion,
    evidenceSignatureAlgorithm: manifest.evidenceSignatureAlgorithm,
    evidenceSignatureVersion: manifest.evidenceSignatureVersion,
    visualInputFingerprintVersion: manifest.visualInputFingerprintVersion,
    renderEnvironmentFingerprintVersion: manifest.renderEnvironmentFingerprintVersion,
    visualComparisonAlgorithm: manifest.visualComparisonAlgorithm,
    visualComparisonVersion: manifest.visualComparisonVersion,
    resolvedRenderProfile: manifest.resolvedRenderProfile,
    renderEnvironment: manifest.renderEnvironment,
    renderEnvironmentFingerprint: manifest.renderEnvironmentFingerprint,
    visualInputFingerprints: Object.fromEntries(manifest.variants.map((variant) => [variant.variantKey, variant.evidence[0]!.currentVisualEvidence.visualInputFingerprint])),
    buildId: record.id,
    familyId: spec.family.familyId,
    familySlug: spec.family.familySlug,
    candidateId: candidate.id,
    candidateSeed: candidate.seed,
    candidateParameters: candidate.parameters,
    variantKeys: record.variantKeys,
    targetProfile: record.targetProfile,
    quality: record.quality,
    resolvedLodPolicies: Object.fromEntries(manifest.variants.map((variant) => [variant.variantKey, variant.lodPolicy])),
    recipeChecksum: manifest.recipeChecksum,
    deterministicClass: 'deterministic',
    generatedAt: record.createdAt
  }));
  zip.file('manifest.json', stableStringify(manifest, 2));
  zip.file('validation.json', stableStringify({ ...record.validation, variantValidations: record.variantValidations }, 2));
  zip.file('validation.md', validationMarkdown(record));
  zip.file('project-bindings.json', stableStringify(spec.projectBindings, 2));
  zip.file('provenance.json', stableStringify({
    origin: 'project-authored-procedural',
    creator: 'local-user',
    application: 'app-3d-asset-forge',
    applicationVersion: '0.1.0',
    creationDate: record.createdAt,
    externalSources: [],
    sourceRights: 'pending-user-review',
    commercialUse: 'pending-user-review',
    redistribution: 'pending-user-review',
    rightsReviewStatus: 'pending-human-review',
    artApprovalStatus: 'pending-human-review',
    deterministicSteps: [
      { step: 'procedural-geometry', classification: 'deterministic', evidence: manifest.recipeChecksum },
      { step: 'glb-serialization', classification: 'deterministic', evidence: manifest.variants.flatMap((variant) => variant.lods.map((lod) => lod.checksum)) },
      {
        step: 'canonical-browser-evidence',
        classification: 'tolerance-deterministic',
        environment: manifest.renderEnvironment,
        environmentFingerprint: manifest.renderEnvironmentFingerprint,
        evidence: manifest.variants.flatMap((variant) => variant.evidence.map((item) => ({
          checksum: item.checksum,
          currentVisualEvidence: item.currentVisualEvidence,
          comparisonStatus: item.comparisonStatus,
          comparison: item.comparison
        })))
      },
      { step: 'target-renderer-evaluation', classification: 'external-reference', status: 'pending-native-engine-validation' },
      { step: 'engine-native-materials-and-runtime', classification: 'external-reference', status: 'pending-native-engine-validation' },
      { step: 'human-art-and-rights-approval', classification: 'snapshot-required', status: 'pending-human-review' }
    ],
    notes: 'No external mesh or texture source is embedded in this procedural prototype build.'
  }, 2));
  zip.file('geometry-audit.json', stableStringify({
    schemaVersion: '1.0',
    buildId: record.id,
    familyId: spec.family.familyId,
    familySlug: spec.family.familySlug,
    candidateId: candidate.id,
    candidateSeed: candidate.seed,
    variants: Object.fromEntries(variants.map((variant) => [variant.manifest.variantKey, {
      lodPolicy: variant.manifest.lodPolicy,
      lods: variant.manifest.lods.map((lod) => ({ level: lod.level, path: lod.path, checksum: lod.checksum, metrics: lod.metrics, reductionRatio: lod.reductionRatio, transitionGuidance: lod.transitionGuidance, identity: lod.identity, validationStatus: lod.validationStatus })),
      crossLodValidation: variant.manifest.crossLodValidation
    }]))
  }, 2));
  for (const variant of variants) {
    for (const lod of variant.lods) zip.file(lod.manifest.path, lod.buffer);
    for (const evidence of variant.evidence) zip.file(evidence.manifest.path, evidence.bytes);
  }
  zip.file('adapters/unity/AssetForgeModelPostprocessor.cs', unityPostprocessor());
  zip.file('adapters/unity/README.md', unityReadme(spec, record));
  zip.file('adapters/unreal/README.md', unrealReadme(spec, record));
  zip.file('adapters/unreal/import-profile.json', stableStringify({
    sourceUnits: 'meters',
    sourceUpAxis: 'Y',
    sourceForwardAxis: '+Z',
    rootPivotPolicy: 'bounds-center',
    recommendedDestination: `/Game/AssetForgeImports/${spec.family.familySlug}/${record.id}/`,
    importMaterials: true,
    importTextures: true,
    generateCollision: false,
    createMissingLods: false,
    sourceLods: [0, 1, 2],
    notes: 'Advisory only. Source LODs are supplied; inspect every Unreal import result before promotion.'
  }, 2));
  zip.file('docs/approval-checklist.md', `# Promotion checklist\n\n- [ ] Source recipe reviewed\n- [ ] Fixed seed and recipe checksum recorded\n- [ ] Geometry validation passed\n- [ ] Target performance budget passed\n- [ ] Native engine import passed\n- [ ] Scale, pivot, orientation, and sockets verified\n- [ ] Materials rebuilt and reviewed in target renderer\n- [ ] Colliders and LODs verified\n- [ ] Provenance reviewed\n- [ ] Human art approval recorded\n- [ ] Consumer-project binding reviewed\n`);
  const disposition = manifest.approvalStatus === 'blocked' ? 'BLOCKED DIAGNOSTIC PACKAGE' : 'ELIGIBLE FOR REVIEW';
  zip.file('README.txt', `Asset Forge Package\n\nDisposition: ${disposition}\nManifest: AssetBuildManifest v2.0\nFamily: ${spec.family.displayName}\nSlug: ${spec.family.familySlug}\nBuild: ${record.id}\nTarget: ${record.targetProfile}\nQuality declaration: ${record.quality}\n\nContents:\n- recipe.json and recipe.lock.json\n- manifest.json\n- validation.json and validation.md\n- provenance.json\n- project-bindings.json\n- models/<variant>/lod0.glb, lod1.glb, and lod2.glb\n- canonical evidence/<variant> PNG review images\n- Unity and Unreal staging guidance\n- promotion checklist\n\nThis package is a staging artifact. A quality declaration is not technical, engine, legal, or human art approval. A blocked diagnostic package must not be promoted or described as an ordinary successful build.\n`);
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}
