import JSZip from 'jszip';
import { assertAcceptedProductionCandidate } from './candidateRecipeIdentity';
import buildManifestV2Schema from '../../schemas/asset-build-manifest-v2.schema.json';
import buildManifestV3Schema from '../../schemas/asset-build-manifest-v3.schema.json';
import unrealPlanSchema from '../../schemas/unreal-import-plan-v1.schema.json';
import unrealRequestSchema from '../../schemas/unreal-adapter-request-v1.schema.json';
import unrealResultSchema from '../../schemas/unreal-adapter-result-v1.schema.json';
import type {
  AssetBuildManifestV3,
  AssetBuildRecord,
  AssetCandidate,
  AssetFamilySpec,
  BuildLodManifestV3,
  FamilyBoardManifest,
  FamilyBoardRenderRequest,
  FamilyBoardRenderer,
  FamilyReviewRecord,
  ProductionSelection,
  ProductionVariantManifest,
  RenderEnvironment,
  ValidationFinding,
  ValidationReport
} from '../types';
import { assertCandidateBelongsToFamily, assertEnabledTarget, BuildContractError } from './buildContract';
import { assertEvidenceComplete, createRenderEnvironmentFingerprint, decodePngRgbaPortable, type EvidenceAsset, type VisualEvidenceProvider } from './evidence';
import { COMPILER_VERSION, crossLodFindings, exportGlb, type CompiledLod } from './exporter';
import { generatorCapabilityManifest, assertSupportedGenerator } from './generators';
import { assertExportedGlbIdentity, inspectExportedGlb, type ExportedGlbAudit } from './glbAudit';
import { sha256Hex, stableStringify } from './hash';
import { assertBuildManifestV3JsonSchema, assertFamilySpecJsonSchema, assertProjectBindingsJsonSchema } from './jsonSchemaContracts';
import { LOD_POLICY_VERSION, resolveLodPolicy } from './lodPolicy';
import {
  assertProductionMaterialIntegrity,
  buildProductionMaterials,
  materialInputsForAsset,
  materialIdsForAsset,
  type ProductionMaterialAsset
} from './materialPipeline';
import { normalizeProductionSelections, productionOutputPath, productionSelectionKey, productionVariantKey } from './productionSelection';
import { assertFamilyBoardResult, resolveFamilyBoardProfile } from './familyBoard';
import {
  EVIDENCE_SIGNATURE_ALGORITHM,
  EVIDENCE_SIGNATURE_VERSION,
  PRESENTATION_VERSION,
  RENDER_PROFILE_ID,
  RENDER_PROFILE_VERSION,
  resolveRenderProfile
} from './presentation';
import { resolveProductionPivotPolicy } from './geometry';
import {
  createUnrealImportPlan,
  isUnrealExecutableProductionEvidence,
  UNREAL_CONTRACT_PACKAGE_PATHS,
  verifyUnrealPlanPackageEntries,
  type UnrealImportPlan
} from './unrealImportPlan';
import {
  RENDER_ENVIRONMENT_FINGERPRINT_VERSION,
  VISUAL_COMPARISON_ALGORITHM,
  VISUAL_COMPARISON_VERSION,
  VISUAL_INPUT_FINGERPRINT_VERSION
} from './evidence';

export const PRODUCTION_MANIFEST_VERSION = '3.0.0';
export const PRODUCTION_UV_POLICY_VERSION = 'semantic-projection-v1';
export const PRODUCTION_SOCKET_POLICY_VERSION = 'class-specific-sockets-v1';
export const PRODUCTION_COLLIDER_POLICY_VERSION = 'class-specific-compound-v1';

export interface ProductionBuildRequest {
  selection: ProductionSelection;
}

export interface CompiledProductionVariant {
  manifest: ProductionVariantManifest;
  lods: [CompiledLod, CompiledLod, CompiledLod];
  evidence: EvidenceAsset[];
  renderEnvironment: RenderEnvironment;
}

export interface ProductionBuildResult {
  record: AssetBuildRecord & { manifest: AssetBuildManifestV3 };
  variants: CompiledProductionVariant[];
  materials: ProductionMaterialAsset[];
  familyBoard: Uint8Array;
}

function canonicalProductionEvidence(assets: EvidenceAsset[]): EvidenceAsset[] {
  return assets.map((asset) => {
    const manifest = structuredClone(asset.manifest);
    manifest.comparisonStatus = 'uncompared-reference';
    delete manifest.comparison;
    return { manifest, bytes: asset.bytes };
  });
}

function stateKey(request: ProductionBuildRequest | ProductionVariantManifest): string {
  return productionSelectionKey(request.selection);
}

function assertRequests(spec: AssetFamilySpec, requests: ProductionBuildRequest[]) {
  return normalizeProductionSelections(spec, requests.map((request) => request.selection));
}

async function boardRequest(familyId: string, candidateId: string, variants: CompiledProductionVariant[], materials: ProductionMaterialAsset[], renderProfile: ReturnType<typeof resolveRenderProfile>): Promise<FamilyBoardRenderRequest> {
  const materialChecksums = new Map(await Promise.all(materials.map(async (material) => [material.record.id, await sha256Hex(stableStringify(material.record))] as const)));
  return {
    familyId,
    candidateId,
    variants: variants.map((variant) => ({
      variantKey: variant.manifest.variantKey,
      selection: structuredClone(variant.manifest.selection),
      lod0: variant.lods[0].buffer,
      lod0Path: variant.lods[0].manifest.path,
      lod0Checksum: variant.lods[0].manifest.checksum,
      materialIds: [...variant.manifest.materialIds],
      materialRecords: variant.manifest.materialIds.map((id) => ({ id, checksum: materialChecksums.get(id)! }))
    })),
    renderProfile: resolveFamilyBoardProfile(renderProfile)
  };
}

function expectedConstruction(variant: CompiledProductionVariant, audit: ExportedGlbAudit) {
  const selection = variant.manifest.selection;
  const nodeNames = audit.nodeNames;
  const match = (name: string) => nodeNames.some((node) => node === name || node.startsWith(name));
  let required: string[];
  let constructionIdentity: FamilyReviewRecord['technicalMetrics']['constructionReadabilityIndicators'][string]['constructionIdentity'];
  if ('construction' in selection) {
    if (selection.construction === 'bound-stone') { required = ['knapped-stone-head', 'haft-seating-notch', 'physical-binding-']; constructionIdentity = 'bound-stone-binding'; }
    else { required = [selection.construction === 'forged-steel' ? 'refined-forged-head' : 'rough-forged-head', 'forged-eye-socket', 'haft-wedge']; constructionIdentity = 'forged-eye-socket'; }
  } else if (selection.configuration === 'signal-beacon') { required = ['base', 'support', 'signal-core']; constructionIdentity = 'beacon-emissive-core'; }
  else if (selection.configuration === 'modular-foundation') { required = ['frame-north', 'frame-south', 'frame-east', 'frame-west']; constructionIdentity = 'structural-assembly'; }
  else { required = ['post-left', 'post-right']; constructionIdentity = 'structural-assembly'; }
  return {
    requiredPartsPresent: required.filter(match),
    missingRequiredParts: required.filter((name) => !match(name)),
    expectedMaterialRolesPresent: [...variant.manifest.materialIds],
    constructionNodeNames: nodeNames.filter((name) => required.some((part) => name === part || name.startsWith(part))),
    standardMaterialChannels: [...new Set(audit.embeddedTextures.map((texture) => texture.semanticChannel))].sort(),
    constructionIdentity
  };
}

async function calculateFamilyMetrics(variants: CompiledProductionVariant[], board: FamilyBoardManifest, mutationBudget: number, archetype: string, materialRecords: AssetBuildManifestV3['materials']): Promise<FamilyReviewRecord['technicalMetrics']> {
  const bounds = variants.map((variant) => variant.lods[0].manifest.metrics.bounds);
  const dimensions = bounds.map((entry) => Math.hypot(entry.width, entry.height, entry.depth));
  const dimensionDrift = dimensions.length > 1 ? Math.max(...dimensions) / Math.min(...dimensions) - 1 : 0;
  const baseSockets = variants[0]!.lods[0].manifest.identity.sockets;
  let socketDrift = 0;
  for (const variant of variants) for (const socket of variant.lods[0].manifest.identity.sockets) {
    const base = baseSockets.find((entry) => entry.name === socket.name);
    if (base) socketDrift = Math.max(socketDrift, Math.hypot(socket.transform.position.x - base.transform.position.x, socket.transform.position.y - base.transform.position.y, socket.transform.position.z - base.transform.position.z));
  }
  const gripValues: Record<string, number> = {};
  if (archetype === 'axe') for (const variant of variants) {
    const sockets = variant.lods[0].manifest.identity.sockets;
    const grip = sockets.find((socket) => socket.name === 'grip-primary');
    const impact = sockets.find((socket) => socket.name === 'impact-edge');
    if (!grip || !impact) throw new Error(`Axe ${stateKey(variant.manifest)} lacks grip-primary or impact-edge geometry identity.`);
    const distance = Math.hypot(impact.transform.position.x - grip.transform.position.x, impact.transform.position.y - grip.transform.position.y, impact.transform.position.z - grip.transform.position.z);
    gripValues[productionSelectionKey(variant.manifest.selection)] = Number((distance / variant.lods[0].manifest.metrics.bounds.height).toFixed(6));
  }
  const gripRange = Object.values(gripValues);
  const occupancies = board.panels.map((panel) => panel.silhouetteOccupancy);
  const audits = await Promise.all(variants.map((variant) => inspectExportedGlb(variant.lods[0].buffer, materialRecords.filter((record) => variant.manifest.materialIds.includes(record.id)))));
  const constructionReadabilityIndicators = Object.fromEntries(variants.map((variant, index) => [productionSelectionKey(variant.manifest.selection), expectedConstruction(variant, audits[index]!) ]));
  const constructionBlocked = Object.values(constructionReadabilityIndicators).some((indicator) => indicator.missingRequiredParts.length > 0);
  return {
    dimensionDrift: Number(dimensionDrift.toFixed(6)),
    gripToHeadProportion: archetype === 'axe'
      ? { status: 'applicable', formula: 'distance(grip-primary,impact-edge)/total-axe-length', formulaVersion: 'axe-grip-head-ratio-v1', values: gripValues, drift: Number((Math.max(...gripRange) - Math.min(...gripRange)).toFixed(6)) }
      : { status: 'not-applicable', reason: 'not-an-axe-family' },
    socketDrift: Number(socketDrift.toFixed(6)),
    silhouetteOccupancyMinimum: Number(Math.min(...occupancies).toFixed(6)),
    silhouetteOccupancyMaximum: Number(Math.max(...occupancies).toFixed(6)),
    familyMutationBudget: dimensionDrift <= mutationBudget && socketDrift <= 0.001 && !constructionBlocked ? 'passed' : 'blocked',
    constructionReadabilityIndicators
  };
}

function aggregateValidation(
  spec: AssetFamilySpec,
  buildId: string,
  variants: CompiledProductionVariant[],
  generatedAt: string
): { report: ValidationReport; variantReports: ValidationReport[] } {
  const variantReports = variants.map((variant) => {
    const rawFindings = variant.lods.flatMap((lod) => lod.validation.findings).concat(
      variant.manifest.crossLodValidation.findings.map((detail, index): ValidationFinding => ({
        id: `${variant.manifest.variantKey}:${variant.manifest.assetState}:cross-lod:${index}`,
        category: 'geometry',
        severity: detail.startsWith('ERROR:') ? 'error' : detail.startsWith('WARNING:') ? 'warning' : 'pass',
        title: detail.startsWith('ERROR:') ? 'Production LOD invariant failed' : detail.startsWith('WARNING:') ? 'Production density policy warning' : 'Production LOD invariant passed',
        detail,
        repairable: detail.startsWith('ERROR:')
      }))
    );
    const findings = rawFindings.map((finding, index) => ({ ...finding, id: `${variant.manifest.id}:finding:${index}` }));
    return {
      id: `${buildId}:${variant.manifest.variantKey}:${variant.manifest.assetState}`,
      familyId: spec.family.familyId,
      buildId,
      profile: spec.validationProfile,
      findings,
      passed: findings.filter((finding) => finding.severity === 'pass').length,
      warnings: findings.filter((finding) => finding.severity === 'warning').length,
      errors: findings.filter((finding) => finding.severity === 'error').length,
      createdAt: generatedAt
    } satisfies ValidationReport;
  });
  const findings = variantReports.flatMap((report) => report.findings);
  return {
    report: {
      id: `${buildId}:validation`,
      familyId: spec.family.familyId,
      buildId,
      profile: spec.validationProfile,
      findings,
      passed: findings.filter((finding) => finding.severity === 'pass').length,
      warnings: findings.filter((finding) => finding.severity === 'warning').length,
      errors: findings.filter((finding) => finding.severity === 'error').length,
      createdAt: generatedAt
    },
    variantReports
  };
}

function pendingReviewDimensions(): FamilyReviewRecord['dimensions'] {
  return {
    familyCoherence: 'pending-human-review',
    constructionReadability: 'pending-human-review',
    silhouetteQuality: 'pending-human-review',
    functionalPlausibility: 'pending-human-review',
    materialQuality: 'pending-human-review',
    detailDensity: 'pending-human-review',
    thumbnailReadability: 'pending-human-review',
    conditionPlausibility: 'pending-human-review'
  };
}

function densityPolicyFindings(lods: [CompiledLod, CompiledLod, CompiledLod]): string[] {
  return lods.flatMap((lod) => ((lod.manifest as BuildLodManifestV3).texelDensity?.primitives ?? [])
    .filter((entry) => !entry.withinPolicy)
    .map((measurement) => `${measurement.outsidePolicyDisposition === 'block' ? 'ERROR' : 'WARNING'}: LOD${lod.manifest.level} ${measurement.mesh}/${measurement.primitive} measured ${measurement.measuredPixelsPerMeter}px/m outside ${measurement.policyTarget}px/m ±${measurement.allowedTolerance}; disposition=${measurement.outsidePolicyDisposition}.`));
}

export async function compileProductionBuild(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  requests: ProductionBuildRequest[],
  targetProfile: string,
  evidenceProvider: VisualEvidenceProvider,
  familyBoardRenderer: FamilyBoardRenderer
): Promise<ProductionBuildResult> {
  assertAcceptedProductionCandidate(spec, candidate);
  assertFamilySpecJsonSchema(spec);
  assertProjectBindingsJsonSchema(spec.projectBindings);
  assertCandidateBelongsToFamily(spec, candidate);
  assertEnabledTarget(spec, targetProfile);
  const selections = assertRequests(spec, requests);
  const capability = assertSupportedGenerator(spec.family.classification.archetype);
  if (capability.stage !== 'realtime-production' || capability.supportedQualityCeiling !== 'game-ready') throw new BuildContractError('BUILD_IDENTITY_MISMATCH', `${capability.archetype} is not a proven realtime-production capability.`);
  const renderProfile = resolveRenderProfile(capability.archetype);
  const policy = resolveLodPolicy(capability.archetype, targetProfile, 'game-ready');
  const materialInputs = selections.flatMap(({ selection }) => materialInputsForAsset(capability.archetype, selection));
  const materials = await buildProductionMaterials(materialInputs, candidate.seed);
  await assertProductionMaterialIntegrity(materials);
  evidenceProvider.beginReferenceTransaction?.();
  try {
    let renderEnvironment: RenderEnvironment | undefined;
    const compiled: CompiledProductionVariant[] = [];
    for (const request of selections) {
      const variantMaterialsIds = materialIdsForAsset(capability.archetype, request.selection);
      const variantMaterials = materials.filter((material) => variantMaterialsIds.includes(material.record.id));
      const lods = await Promise.all(([0, 1, 2] as const).map((level) => exportGlb(spec, candidate, request.variantKey, level, 'production-pending', targetProfile, 'game-ready', policy, request.selection.assetState, request.selection, variantMaterials))) as [CompiledLod, CompiledLod, CompiledLod];
      for (const lod of lods) {
        const audit = await inspectExportedGlb(lod.buffer, variantMaterials.map((material) => material.record));
        Object.assign(lod.manifest, { embeddedTextures: audit.embeddedTextures, texelDensity: audit.texelDensity });
      }
      const baseTriangles = lods[0].manifest.metrics.triangleCount;
      for (const lod of lods) lod.manifest.reductionRatio = Number((lod.manifest.metrics.triangleCount / baseTriangles).toFixed(6));
      const findings = crossLodFindings(lods, spec.family.familyDna.requiredSockets, policy);
      findings.push(...densityPolicyFindings(lods));
      const evidenceRequest = { spec, candidate, variantKey: request.variantKey, assetState: request.selection.assetState, productionSelection: request.selection, lodLevels: [0, 1, 2] as const, lodPolicy: policy, renderProfile };
      const evidence = await evidenceProvider.render(evidenceRequest);
      const packageEvidence = canonicalProductionEvidence(evidence.assets);
      assertEvidenceComplete(packageEvidence, { variantKey: request.variantKey, assetState: request.selection.assetState, renderProfile });
      if (renderEnvironment && stableStringify(renderEnvironment) !== stableStringify(evidence.environment)) throw new Error('Render environment changed within the synchronized production family board.');
      renderEnvironment = evidence.environment;
      compiled.push({
        lods,
        evidence: packageEvidence,
        renderEnvironment: evidence.environment,
        manifest: {
          id: `variant_${await sha256Hex(request.selectionKey).then((value) => value.slice(0, 16))}`,
          variantKey: request.variantKey,
          selection: structuredClone(request.selection),
          assetState: request.selection.assetState,
          lodPolicy: policy,
          lods: lods.map((lod) => lod.manifest) as [BuildLodManifestV3, BuildLodManifestV3, BuildLodManifestV3],
          evidence: packageEvidence.map((asset) => asset.manifest),
          materialIds: variantMaterialsIds,
          crossLodValidation: {
            status: findings.some((finding) => finding.startsWith('ERROR:')) || lods.some((lod) => lod.manifest.validationStatus === 'blocked') ? 'blocked' : findings.some((finding) => finding.startsWith('WARNING:')) || lods.some((lod) => lod.manifest.validationStatus === 'warning') ? 'warning' : 'passed',
            findings
          }
        }
      });
    }
    if (!renderEnvironment) throw new Error('Production build has no synchronized render environment.');
    const familyBoardRequest = await boardRequest(spec.family.familyId, candidate.id, compiled, materials, renderProfile);
    const familyBoardResult = await familyBoardRenderer.render(familyBoardRequest);
    if (familyBoardResult.manifest.providerClassification !== familyBoardRenderer.providerClassification) throw new Error('Family-board provider classification differs from the injected renderer.');
    await assertFamilyBoardResult(familyBoardRequest, familyBoardResult);
    const familyBoard = familyBoardResult.bytes;
    const familyMetrics = await calculateFamilyMetrics(compiled, familyBoardResult.manifest, spec.family.familyDna.mutationBudget, capability.archetype, materials.map((material) => material.record));
    const recipeChecksum = await sha256Hex(stableStringify({
      manifestContractVersion: PRODUCTION_MANIFEST_VERSION,
      spec,
      candidate: { id: candidate.id, familyId: candidate.familyId, seed: candidate.seed, parameters: candidate.parameters },
      requests: selections,
      targetProfile,
      compilerVersion: COMPILER_VERSION,
      generatorVersion: generatorCapabilityManifest.generatorVersion,
      policy,
      materialRecords: materials.map((material) => material.record),
      renderProfile,
      familyBoard: familyBoardResult.manifest,
      familyMetrics,
      historicalContractVersions: ['1.0', '2.0', '3.0']
    }));
    const buildId = `build_${recipeChecksum.slice(0, 20)}`;
    const generatedAt = spec.updatedAt;
    for (const variant of compiled) {
      for (const lod of variant.lods) lod.validation.buildId = buildId;
    }
    const { report, variantReports } = aggregateValidation(spec, buildId, compiled, generatedAt);
    const blocked = report.errors > 0 || compiled.some((variant) => variant.manifest.crossLodValidation.status === 'blocked') || familyMetrics.familyMutationBudget === 'blocked';
    const renderEnvironmentFingerprint = await createRenderEnvironmentFingerprint(renderEnvironment);
    const familyReview: FamilyReviewRecord = {
      schemaVersion: '2.0',
      familyId: spec.family.familyId,
      buildId,
      boardPath: 'evidence/family-board.png',
      boardChecksum: await sha256Hex(familyBoard),
      synchronizedPresentation: true,
      identity: {
        selections: compiled.map((variant) => structuredClone(variant.manifest.selection)),
        variantKeys: compiled.map((variant) => variant.manifest.variantKey),
        selectionKeys: compiled.map((variant) => productionSelectionKey(variant.manifest.selection))
      },
      board: familyBoardResult.manifest,
      technicalMetrics: familyMetrics,
      dimensions: pendingReviewDimensions(),
      automatedTechnicalStatus: blocked ? 'blocked' : 'passed',
      humanArtApproval: 'pending-human-review',
      nativeEngineAcceptance: 'pending',
      projectAcceptance: 'pending'
    };
    const manifest: AssetBuildManifestV3 = {
      schemaVersion: '3.0',
      manifestContractVersion: PRODUCTION_MANIFEST_VERSION,
      buildId,
      familyId: spec.family.familyId,
      familySlug: spec.family.familySlug,
      candidateId: candidate.id,
      candidateSeed: candidate.seed,
      recipeChecksum,
      targetProfile,
      quality: 'game-ready',
      compilerVersion: COMPILER_VERSION,
      generatorVersion: generatorCapabilityManifest.generatorVersion,
      generatorStage: 'realtime-production',
      supportedQualityCeiling: 'game-ready',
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
      productionPolicy: {
        pivotPolicy: resolveProductionPivotPolicy(capability.archetype),
        socketPolicyVersion: PRODUCTION_SOCKET_POLICY_VERSION,
        colliderPolicyVersion: PRODUCTION_COLLIDER_POLICY_VERSION,
        uvPolicyVersion: PRODUCTION_UV_POLICY_VERSION,
        tangentPolicy: 'three-buffergeometry-compute-tangents-v1',
        targetNativeTangentPolicy: 'regenerate-mikktspace-in-approved-adapter',
        colliderLodIndependent: true
      },
      materials: materials.map((material) => material.record),
      variants: compiled.map((variant) => variant.manifest),
      variantValidation: compiled.map((variant, index) => ({
        variantKey: variant.manifest.variantKey,
        assetState: variant.manifest.assetState,
        status: variantReports[index]!.errors > 0 ? 'blocked' : variantReports[index]!.warnings > 0 ? 'warning' : 'passed',
        passed: variantReports[index]!.passed,
        warnings: variantReports[index]!.warnings,
        errors: variantReports[index]!.errors
      })),
      familyReview,
      technicalEligibility: blocked ? 'blocked' : 'passed',
      humanArtApproval: 'pending-human-review',
      nativeEngineAcceptance: 'pending',
      projectAcceptance: 'pending',
      packageDisposition: blocked ? 'blocked-diagnostic' : 'ordinary-review',
      ...(blocked ? { requiredFileNameSuffix: '__blocked-diagnostic.forgepack.zip' as const } : {}),
      provenanceStatus: 'complete',
      approvalStatus: blocked ? 'blocked' : 'eligible-for-review',
      generatedAt
    };
    assertBuildManifestV3JsonSchema(manifest);
    const record: ProductionBuildResult['record'] = {
      id: buildId,
      familyId: spec.family.familyId,
      candidateId: candidate.id,
      targetProfile,
      quality: 'game-ready',
      variantKeys: selections.map((request) => request.variantKey),
      status: blocked ? 'failed' : report.warnings > 0 ? 'warning' : 'passed',
      manifest,
      validation: report,
      variantValidations: variantReports,
      createdAt: generatedAt
    };
    const result = { record, variants: compiled, materials, familyBoard };
    await assertProductionBuildIntegrity(spec, candidate, result);
    evidenceProvider.commitReferenceTransaction?.();
    return result;
  } catch (error) {
    evidenceProvider.rollbackReferenceTransaction?.();
    throw error;
  }
}

function colliderInvariant(lod: CompiledLod): unknown {
  return lod.manifest.identity.colliders.map((collider) => {
    const invariant = { ...collider } as Partial<typeof collider>;
    delete invariant.sourceState;
    return invariant;
  });
}

export async function assertProductionBuildIntegrity(spec: AssetFamilySpec, candidate: AssetCandidate, result: ProductionBuildResult): Promise<void> {
  assertAcceptedProductionCandidate(spec, candidate);
  const { manifest } = result.record;
  assertBuildManifestV3JsonSchema(manifest);
  if (manifest.familyId !== spec.family.familyId || manifest.familySlug !== spec.family.familySlug || manifest.candidateId !== candidate.id || manifest.candidateSeed !== candidate.seed) throw new Error('Production source identity differs from the manifest.');
  const capability = assertSupportedGenerator(spec.family.classification.archetype);
  const expectedPolicy = resolveLodPolicy(capability.archetype, manifest.targetProfile, 'game-ready');
  const expectedRenderProfile = resolveRenderProfile(capability.archetype);
  const expectedProductionPolicy: AssetBuildManifestV3['productionPolicy'] = {
    pivotPolicy: resolveProductionPivotPolicy(capability.archetype),
    socketPolicyVersion: PRODUCTION_SOCKET_POLICY_VERSION,
    colliderPolicyVersion: PRODUCTION_COLLIDER_POLICY_VERSION,
    uvPolicyVersion: PRODUCTION_UV_POLICY_VERSION,
    tangentPolicy: 'three-buffergeometry-compute-tangents-v1',
    targetNativeTangentPolicy: 'regenerate-mikktspace-in-approved-adapter',
    colliderLodIndependent: true
  };
  if (capability.stage !== 'realtime-production' || capability.supportedQualityCeiling !== 'game-ready'
    || manifest.generatorStage !== capability.stage || manifest.supportedQualityCeiling !== capability.supportedQualityCeiling
    || manifest.generatorVersion !== generatorCapabilityManifest.generatorVersion || manifest.compilerVersion !== COMPILER_VERSION
    || manifest.manifestContractVersion !== PRODUCTION_MANIFEST_VERSION || manifest.quality !== 'game-ready'
    || stableStringify(manifest.productionPolicy) !== stableStringify(expectedProductionPolicy)
    || stableStringify(manifest.resolvedRenderProfile) !== stableStringify(expectedRenderProfile)) {
    throw new Error('Production stage, ceiling, compiler, or resolved policy differs from the current implementation.');
  }
  await assertProductionMaterialIntegrity(result.materials);
  if (stableStringify(manifest.materials) !== stableStringify(result.materials.map((material) => material.record))) throw new Error('Material recipes differ from the manifest.');
  const expectedBoardRequest = await boardRequest(spec.family.familyId, candidate.id, result.variants, result.materials, expectedRenderProfile);
  await assertFamilyBoardResult(expectedBoardRequest, { bytes: result.familyBoard, environment: manifest.familyReview.board.renderEnvironment, manifest: manifest.familyReview.board });
  if (await sha256Hex(result.familyBoard) !== manifest.familyReview.boardChecksum || manifest.familyReview.boardChecksum !== manifest.familyReview.board.finalPngChecksum) throw new Error('Family-board bytes changed after manifest creation.');
  if (manifest.familyReview.familyId !== manifest.familyId || manifest.familyReview.buildId !== manifest.buildId) throw new Error('Family-review identity differs from the build.');
  const recomputedMetrics = await calculateFamilyMetrics(result.variants, manifest.familyReview.board, spec.family.familyDna.mutationBudget, capability.archetype, manifest.materials);
  if (stableStringify(manifest.familyReview.technicalMetrics) !== stableStringify(recomputedMetrics)) throw new Error('Family-review identity differs from final synchronized geometry metrics.');
  const requests = result.variants.map((variant) => ({ selection: structuredClone(variant.manifest.selection), variantKey: variant.manifest.variantKey, selectionKey: productionSelectionKey(variant.manifest.selection) }));
  const normalizedSelections = normalizeProductionSelections(spec, result.variants.map((variant) => variant.manifest.selection));
  if (stableStringify(requests) !== stableStringify(normalizedSelections) || stableStringify(result.record.variantKeys) !== stableStringify(normalizedSelections.map((entry) => entry.variantKey))) throw new Error('Typed production selection or exact variant ordering differs from the source contract.');
  const expectedRecipeChecksum = await sha256Hex(stableStringify({
    manifestContractVersion: PRODUCTION_MANIFEST_VERSION,
    spec,
    candidate: { id: candidate.id, familyId: candidate.familyId, seed: candidate.seed, parameters: candidate.parameters },
    requests,
    targetProfile: manifest.targetProfile,
    compilerVersion: COMPILER_VERSION,
    generatorVersion: generatorCapabilityManifest.generatorVersion,
    policy: expectedPolicy,
    materialRecords: result.materials.map((material) => material.record),
    renderProfile: expectedRenderProfile,
    familyBoard: manifest.familyReview.board,
    familyMetrics: recomputedMetrics,
    historicalContractVersions: ['1.0', '2.0', '3.0']
  }));
  if (manifest.recipeChecksum !== expectedRecipeChecksum || manifest.buildId !== `build_${expectedRecipeChecksum.slice(0, 20)}` || result.record.id !== manifest.buildId) throw new Error('Production recipe or build identity differs from current source inputs.');
  const texturePaths = new Set(result.materials.flatMap((material) => material.textures.map((texture) => texture.record.path)));
  const declaredMaterialIds = new Set(result.materials.map((material) => material.record.id));
  const usedMaterialIds = new Set<string>();
  const packagePaths = new Set<string>();
  const stateInvariantIdentities = new Map<string, string>();
  for (const [index, variant] of result.variants.entries()) {
    const recorded = manifest.variants[index];
    if (!recorded || stableStringify(recorded) !== stableStringify(variant.manifest)) throw new Error(`Production variant identity differs at index ${index}.`);
    if (variant.manifest.assetState !== variant.manifest.selection.assetState || variant.manifest.variantKey !== productionVariantKey(variant.manifest.selection)) throw new Error(`Production selection identity differs at index ${index}.`);
    if (stableStringify(variant.manifest.lodPolicy) !== stableStringify(expectedPolicy)) throw new Error(`Resolved LOD policy differs for ${stateKey(variant.manifest)}.`);
    const recomputedCrossFindings = [...crossLodFindings(variant.lods, spec.family.familyDna.requiredSockets, expectedPolicy), ...densityPolicyFindings(variant.lods)];
    const recomputedCrossStatus = recomputedCrossFindings.some((finding) => finding.startsWith('ERROR:')) || variant.lods.some((lod) => lod.validation.errors > 0)
      ? 'blocked'
      : recomputedCrossFindings.some((finding) => finding.startsWith('WARNING:')) || variant.lods.some((lod) => lod.validation.warnings > 0) ? 'warning' : 'passed';
    if (stableStringify(variant.manifest.crossLodValidation.findings) !== stableStringify(recomputedCrossFindings) || variant.manifest.crossLodValidation.status !== recomputedCrossStatus) throw new Error(`Cross-LOD status differs from recomputed final geometry for ${stateKey(variant.manifest)}.`);
    for (const lod of variant.lods) {
      const recomputedLodStatus = lod.validation.errors > 0 ? 'blocked' : lod.validation.warnings > 0 ? 'warning' : 'passed';
      if (lod.manifest.validationStatus !== recomputedLodStatus) throw new Error(`LOD validation status differs from recomputed findings for ${lod.manifest.path}.`);
      const expectedPath = productionOutputPath(variant.manifest.selection, lod.manifest.level);
      if (lod.manifest.path !== expectedPath || packagePaths.has(expectedPath)) throw new Error(`Invalid or duplicate GLB path ${lod.manifest.path}.`);
      packagePaths.add(expectedPath);
      if (await sha256Hex(new Uint8Array(lod.buffer)) !== lod.manifest.checksum) throw new Error(`GLB bytes changed at ${expectedPath}.`);
      const audit = await assertExportedGlbIdentity(lod.buffer, lod.manifest.identity, result.materials.filter((material) => variant.manifest.materialIds.includes(material.record.id)).map((material) => material.record));
      if (audit.assetState !== variant.manifest.assetState) throw new Error(`Asset state differs in final GLB ${expectedPath}.`);
      if (stableStringify(audit.identity.rootMetadata.productionSelection) !== stableStringify(variant.manifest.selection)) throw new Error(`Typed selection differs in final GLB ${expectedPath}.`);
      if (stableStringify(audit.metrics) !== stableStringify(lod.manifest.metrics)) throw new Error(`Final GLB metrics differ at ${expectedPath}.`);
      const v3Manifest = lod.manifest as BuildLodManifestV3;
      if (stableStringify(audit.embeddedTextures) !== stableStringify(v3Manifest.embeddedTextures) || stableStringify(audit.texelDensity) !== stableStringify(v3Manifest.texelDensity)) throw new Error(`Embedded texture or texel-density audit differs at ${expectedPath}.`);
      const tangentUvTolerance = Math.max(1, Math.ceil(audit.metrics.triangleCount * 0.2));
      if (audit.metrics.tangentCoverage !== 1 || audit.metrics.nonFiniteTangents !== 0 || audit.metrics.invalidTangentHandedness !== 0 || audit.tangentAudit.nonNormalized !== 0 || audit.tangentAudit.nonOrthogonal !== 0 || audit.tangentAudit.uvInconsistent > tangentUvTolerance) throw new Error(`Tangent audit failed at ${expectedPath}: coverage=${audit.metrics.tangentCoverage}, nonFinite=${audit.metrics.nonFiniteTangents}, handedness=${audit.metrics.invalidTangentHandedness}, normalized=${audit.tangentAudit.nonNormalized}, orthogonal=${audit.tangentAudit.nonOrthogonal}, uv=${audit.tangentAudit.uvInconsistent}/${tangentUvTolerance}.`);
      if (audit.metrics.uvCoverage !== 1 || audit.metrics.nonFiniteUvs !== 0 || audit.uvAudit.zeroAreaTriangles !== 0 || audit.uvAudit.calculatedTexelDensity <= 0) throw new Error(`UV audit failed at ${expectedPath}: ${stableStringify(audit.uvAudit)}.`);
      for (const binding of audit.materialTextureBindings) {
        if (!variant.manifest.materialIds.includes(binding.materialRecipeId)) throw new Error(`Foreign material ${binding.materialRecipeId} is bound in ${expectedPath}.`);
        usedMaterialIds.add(binding.materialRecipeId);
        for (const path of Object.values(binding.textureBindings)) if (!texturePaths.has(path)) throw new Error(`GLB material binding references missing texture ${path}.`);
      }
      if (audit.standardMaterialBindings.length !== audit.materialTextureBindings.length) throw new Error(`Standard glTF material binding inventory differs at ${expectedPath}.`);
      for (const binding of audit.standardMaterialBindings) {
        if (!variant.manifest.materialIds.includes(binding.materialRecipeId)) throw new Error(`Foreign standard material ${binding.materialRecipeId} is bound in ${expectedPath}.`);
        for (const path of Object.values(binding.texturePaths)) if (!texturePaths.has(path)) throw new Error(`Standard glTF material binding references missing texture ${path}.`);
      }
    }
    assertEvidenceComplete(variant.evidence, { variantKey: variant.manifest.variantKey, assetState: variant.manifest.assetState, renderProfile: expectedRenderProfile });
    if (variant.evidence.length !== variant.manifest.evidence.length) throw new Error(`Evidence inventory differs for ${stateKey(variant.manifest)}.`);
    for (const [evidenceIndex, evidence] of variant.evidence.entries()) {
      if (stableStringify(evidence.manifest) !== stableStringify(variant.manifest.evidence[evidenceIndex])
        || await sha256Hex(evidence.bytes) !== evidence.manifest.checksum) throw new Error(`Evidence bytes or identity differ at ${evidence.manifest.path}.`);
    }
    const invariantKey = variant.manifest.variantKey;
    const invariantIdentity = stableStringify({
      pivot: variant.lods[0].manifest.identity.pivot,
      sockets: variant.lods[0].manifest.identity.sockets,
      colliders: colliderInvariant(variant.lods[0]),
      footprint: { width: variant.lods[0].manifest.metrics.bounds.width, depth: variant.lods[0].manifest.metrics.bounds.depth }
    });
    const previous = stateInvariantIdentities.get(invariantKey);
    if (previous && previous !== invariantIdentity) throw new Error(`Pivot, socket, collider, or footprint identity drifted across states for ${invariantKey}.`);
    stateInvariantIdentities.set(invariantKey, invariantIdentity);
  }
  if (stableStringify([...usedMaterialIds].sort()) !== stableStringify([...declaredMaterialIds].sort())) throw new Error('Declared and used production material inventories differ.');
  const recomputed = aggregateValidation(spec, manifest.buildId, result.variants, manifest.generatedAt);
  if (stableStringify(recomputed.report) !== stableStringify(result.record.validation) || stableStringify(recomputed.variantReports) !== stableStringify(result.record.variantValidations)) throw new Error('Production validation reports differ from recomputed LOD and cross-LOD results.');
  const expectedVariantValidation = result.variants.map((variant, index) => ({
    variantKey: variant.manifest.variantKey,
    assetState: variant.manifest.assetState,
    status: recomputed.variantReports[index]!.errors > 0 ? 'blocked' : recomputed.variantReports[index]!.warnings > 0 ? 'warning' : 'passed',
    passed: recomputed.variantReports[index]!.passed,
    warnings: recomputed.variantReports[index]!.warnings,
    errors: recomputed.variantReports[index]!.errors
  }));
  if (stableStringify(manifest.variantValidation) !== stableStringify(expectedVariantValidation)) throw new Error('Manifest variantValidation differs from recomputed validation.');
  const blocked = recomputed.report.errors > 0 || result.variants.some((variant) => variant.manifest.crossLodValidation.status === 'blocked') || recomputedMetrics.familyMutationBudget === 'blocked';
  const expectedStatus = blocked ? 'failed' : recomputed.report.warnings > 0 ? 'warning' : 'passed';
  if (result.record.status !== expectedStatus || manifest.technicalEligibility !== (blocked ? 'blocked' : 'passed') || manifest.familyReview.automatedTechnicalStatus !== (blocked ? 'blocked' : 'passed') || manifest.approvalStatus !== (blocked ? 'blocked' : 'eligible-for-review') || manifest.packageDisposition !== (blocked ? 'blocked-diagnostic' : 'ordinary-review')) throw new Error('Production status fields differ from recomputed technical eligibility.');
  if (blocked ? manifest.requiredFileNameSuffix !== '__blocked-diagnostic.forgepack.zip' : manifest.requiredFileNameSuffix !== undefined) throw new Error('Package disposition filename contract differs from recomputed eligibility.');
}

function validationMarkdown(record: ProductionBuildResult['record']): string {
  return `# Production validation\n\n- Build: ${record.id}\n- Manifest: AssetBuildManifest v3.0\n- Technical: ${record.manifest.technicalEligibility}\n- Human art approval: ${record.manifest.humanArtApproval}\n- Native engine acceptance: ${record.manifest.nativeEngineAcceptance}\n- Project acceptance: ${record.manifest.projectAcceptance}\n- Findings: ${record.validation.passed} pass, ${record.validation.warnings} warning, ${record.validation.errors} error\n`;
}

async function buildProductionZip(spec: AssetFamilySpec, candidate: AssetCandidate, result: ProductionBuildResult, diagnostic = false): Promise<JSZip> {
  const zip = new JSZip();
  const fixedDate = new Date('1980-01-01T00:00:00.000Z');
  const add = (path: string, data: string | Uint8Array | ArrayBuffer) => zip.file(path, data, { date: fixedDate, createFolders: false });
  const { record } = result;
  const recipeText = stableStringify({ spec, selectedCandidate: candidate }, 2);
  const manifestText = stableStringify(record.manifest, 2);
  const unrealContractTexts = new Map<string, string>([
    [UNREAL_CONTRACT_PACKAGE_PATHS.manifestV2, stableStringify(buildManifestV2Schema, 2)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.manifestV3, stableStringify(buildManifestV3Schema, 2)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.plan, stableStringify(unrealPlanSchema, 2)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.request, stableStringify(unrealRequestSchema, 2)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.result, stableStringify(unrealResultSchema, 2)]
  ]);
  if (diagnostic) add('BLOCKED-DIAGNOSTIC-README.md', '# BLOCKED DIAGNOSTIC PACKAGE\n\nThis archive failed automated technical eligibility. It is not eligible for review, promotion, native-engine acceptance, or project acceptance. Inspect manifest.json and validation.json before rebuilding.\n');
  add('recipe.json', recipeText);
  add('recipe.lock.json', stableStringify({
    schemaVersion: '3.0',
    compilerVersion: record.manifest.compilerVersion,
    generatorVersion: record.manifest.generatorVersion,
    generatorStage: record.manifest.generatorStage,
    productionPolicy: record.manifest.productionPolicy,
    historicalContractVersions: ['1.0', '2.0', '3.0'],
    recipeChecksum: record.manifest.recipeChecksum,
    targetProfile: record.targetProfile,
    quality: record.quality,
    variants: record.manifest.variants.map(({ variantKey, selection, assetState, lodPolicy }) => ({ variantKey, selection, assetState, lodPolicy })),
    familyBoard: record.manifest.familyReview.board,
    familyMetrics: record.manifest.familyReview.technicalMetrics,
    materialRecords: record.manifest.materials,
    finalByteAudits: record.manifest.variants.map((variant) => ({ variantKey: variant.variantKey, assetState: variant.assetState, lods: variant.lods.map((lod) => ({ level: lod.level, embeddedTextures: lod.embeddedTextures, texelDensity: lod.texelDensity })) })),
    packageDisposition: record.manifest.packageDisposition
  }, 2));
  add('manifest.json', manifestText);
  add('validation.json', stableStringify({ ...record.validation, variantValidations: record.variantValidations }, 2));
  add('validation.md', validationMarkdown(record));
  add('family-review.json', stableStringify(record.manifest.familyReview, 2));
  add('project-bindings.json', stableStringify(spec.projectBindings, 2));
  add('provenance.json', stableStringify({
    origin: 'project-authored-procedural',
    application: 'app-3d-asset-forge',
    compilerVersion: record.manifest.compilerVersion,
    recipeChecksum: record.manifest.recipeChecksum,
    externalSources: [],
    networkDependency: false,
    humanArtApproval: 'pending-human-review',
    nativeEngineAcceptance: 'pending',
    projectAcceptance: 'pending'
  }, 2));
  add('geometry-audit.json', stableStringify(record.manifest.variants.map((variant) => ({ variantKey: variant.variantKey, assetState: variant.assetState, lods: variant.lods })), 2));
  add(record.manifest.familyReview.boardPath, result.familyBoard);
  for (const material of result.materials) {
    add(`materials/${material.record.id}/material.json`, stableStringify(material.record, 2));
    for (const texture of material.textures) add(texture.record.path, texture.bytes);
  }
  for (const variant of result.variants) {
    for (const lod of variant.lods) add(lod.manifest.path, lod.buffer);
    for (const evidence of variant.evidence) add(evidence.manifest.path, evidence.bytes);
  }
  add('adapters/unity/material-packing.json', stableStringify({ advisory: true, baseColor: 'sRGB RGBA', normal: 'OpenGL source; convert convention during approved import', maskMap: { red: 'metallic', green: 'ambient-occlusion', blue: 'detail-mask-unused', alpha: 'smoothness = 1 - roughness' } }, 2));
  add('adapters/unreal/material-packing.json', stableStringify({ advisory: true, baseColor: 'sRGB RGBA', ambientOcclusion: 'separate linear texture', normal: 'OpenGL source; flip green for Unreal DirectX convention', metallicRoughness: { red: 'unused', green: 'roughness', blue: 'metallic' } }, 2));
  const requiresUnrealPlan = requiresExecutableUnrealImportPlan(record.manifest);
  if (/unreal|engine-neutral/i.test(record.targetProfile)) for (const [path, text] of unrealContractTexts) add(path, text);
  if (!diagnostic && /unreal|engine-neutral/i.test(record.targetProfile)) {
    if (requiresUnrealPlan) {
      const planEntries = new Map<string, Uint8Array>();
      const encode = (text: string) => new TextEncoder().encode(text);
      planEntries.set('manifest.json', encode(manifestText));
      planEntries.set('recipe.json', encode(recipeText));
      for (const [path, text] of unrealContractTexts) planEntries.set(path, encode(text));
      for (const material of result.materials) for (const texture of material.textures) planEntries.set(texture.record.path, texture.bytes);
      for (const variant of result.variants) for (const lod of variant.lods) planEntries.set(lod.manifest.path, new Uint8Array(lod.buffer));
      add('adapters/unreal/import-plan.json', stableStringify(await createUnrealImportPlan(record.manifest, planEntries), 2));
    } else {
      add('adapters/unreal/TEST-ONLY.json', stableStringify({
        executable: false,
        reason: 'non-production-evidence-provider',
        visualEvidenceProvider: record.manifest.renderEnvironment.provider,
        renderRuntime: record.manifest.renderEnvironment.runtime,
        familyBoardProviderClassification: record.manifest.familyReview.board.providerClassification,
        familyBoardProvider: record.manifest.familyReview.board.renderEnvironment.provider
      }, 2));
    }
  } else if (diagnostic && /unreal|engine-neutral/i.test(record.targetProfile)) {
    add('adapters/unreal/BLOCKED.json', stableStringify({ executable: false, reason: 'technical-eligibility-blocked', packageDisposition: record.manifest.packageDisposition }, 2));
  }
  add('docs/approval-checklist.md', diagnostic
    ? '# Blocked diagnostic checklist\n\n- [ ] Automated technical eligibility\n- [ ] Human family-coherence and art approval\n- [ ] Native Unity acceptance (#2)\n- [ ] Native Unreal acceptance (#3)\n- [ ] Consumer-project acceptance\n'
    : '# Approval checklist\n\n- [x] Generic technical production eligibility evaluated\n- [ ] Human family-coherence and art approval\n- [ ] Native Unity acceptance (#2)\n- [ ] Native Unreal acceptance (#3)\n- [ ] Consumer-project acceptance\n');
  return zip;
}

async function verifyProductionArchive(actualBytes: ArrayBuffer, expected: JSZip): Promise<void> {
  const reopened = await JSZip.loadAsync(actualBytes);
  const actualPaths = Object.values(reopened.files).filter((file) => !file.dir).map((file) => file.name).sort();
  const expectedPaths = Object.values(expected.files).filter((file) => !file.dir).map((file) => file.name).sort();
  const unsafeOriginalPaths = Object.values(reopened.files).map((file) => (file as typeof file & { unsafeOriginalName?: string }).unsafeOriginalName ?? file.name);
  if (stableStringify(actualPaths) !== stableStringify(expectedPaths)
    || unsafeOriginalPaths.some((path) => path.includes('..') || path.startsWith('/') || /^[A-Za-z]:/.test(path))) {
    throw new Error('Final package path inventory is unsafe or incomplete.');
  }
  for (const path of expectedPaths) {
    const expectedFile = expected.file(path);
    const actualFile = reopened.file(path);
    if (!expectedFile || !actualFile) throw new Error(`Final package is missing ${path}.`);
    const [expectedEntry, actualEntry] = await Promise.all([expectedFile.async('uint8array'), actualFile.async('uint8array')]);
    if (await sha256Hex(expectedEntry) !== await sha256Hex(actualEntry)) throw new Error(`Final package bytes differ at ${path}.`);
  }
}

async function verifyReopenedProductionIdentity(packageBytes: ArrayBuffer, spec: AssetFamilySpec, candidate: AssetCandidate, result: ProductionBuildResult): Promise<void> {
  const archive = await JSZip.loadAsync(packageBytes);
  const executablePlanFile = archive.file('adapters/unreal/import-plan.json');
  if (requiresExecutableUnrealImportPlan(result.record.manifest)) {
    if (!executablePlanFile) throw new Error('Final production package is missing its executable Unreal import plan.');
    const entries = new Map<string, Uint8Array>();
    for (const file of Object.values(archive.files).filter((item) => !item.dir)) entries.set(file.name, await file.async('uint8array'));
    const plan = JSON.parse(new TextDecoder().decode(entries.get('adapters/unreal/import-plan.json')!)) as UnrealImportPlan;
    await verifyUnrealPlanPackageEntries(plan, entries);
  } else if (executablePlanFile) {
    throw new Error('Blocked diagnostic package unexpectedly contains an executable Unreal import plan.');
  }
  const boardBytes = await archive.file(result.record.manifest.familyReview.boardPath)?.async('uint8array');
  if (!boardBytes) throw new Error('Final package is missing the family-board PNG.');
  const request = await boardRequest(spec.family.familyId, candidate.id, result.variants, result.materials, result.record.manifest.resolvedRenderProfile);
  await assertFamilyBoardResult(request, { bytes: boardBytes, environment: result.record.manifest.familyReview.board.renderEnvironment, manifest: result.record.manifest.familyReview.board });
  for (const material of result.materials) for (const texture of material.textures) {
    const packaged = await archive.file(texture.record.path)?.async('uint8array');
    if (!packaged) throw new Error(`Final package is missing ${texture.record.path}.`);
    const decoded = await decodePngRgbaPortable(packaged);
    if (await sha256Hex(packaged) !== texture.record.checksum || await sha256Hex(decoded.pixels) !== texture.record.pixelChecksum
      || decoded.width !== texture.record.width || decoded.height !== texture.record.height) throw new Error(`Final package texture decode differs at ${texture.record.path}.`);
  }
  for (const variant of result.record.manifest.variants) for (const lod of variant.lods) {
    const packaged = await archive.file(lod.path)?.async('uint8array');
    if (!packaged) throw new Error(`Final package is missing ${lod.path}.`);
    const audit = await inspectExportedGlb(packaged.slice().buffer, result.record.manifest.materials.filter((record) => variant.materialIds.includes(record.id)));
    if (await sha256Hex(packaged) !== lod.checksum || stableStringify(audit.embeddedTextures) !== stableStringify(lod.embeddedTextures)
      || stableStringify(audit.texelDensity) !== stableStringify(lod.texelDensity) || stableStringify(audit.identity) !== stableStringify(lod.identity)) {
      throw new Error(`Final package GLB final-byte audit differs at ${lod.path}.`);
    }
  }
}

export function requiresExecutableUnrealImportPlan(manifest: AssetBuildManifestV3): boolean {
  return /unreal|engine-neutral/i.test(manifest.targetProfile) && isUnrealExecutableProductionEvidence(manifest);
}

export async function assertProductionForgePackageBytes(packageBytes: ArrayBuffer, spec: AssetFamilySpec, candidate: AssetCandidate, result: ProductionBuildResult): Promise<void> {
  await assertProductionBuildIntegrity(spec, candidate, result);
  await verifyProductionArchive(packageBytes, await buildProductionZip(spec, candidate, result));
  await verifyReopenedProductionIdentity(packageBytes, spec, candidate, result);
}

export async function createProductionForgePackage(spec: AssetFamilySpec, candidate: AssetCandidate, result: ProductionBuildResult): Promise<Blob> {
  await assertProductionBuildIntegrity(spec, candidate, result);
  if (result.record.manifest.technicalEligibility !== 'passed' || result.record.manifest.approvalStatus !== 'eligible-for-review' || result.record.manifest.packageDisposition !== 'ordinary-review') throw new BuildContractError('BUILD_IDENTITY_MISMATCH', `Ordinary production package creation rejects blocked or diagnostic results (${result.record.manifest.familySlug}: ${result.record.validation.errors} errors; family=${result.record.manifest.familyReview.technicalMetrics.familyMutationBudget}; cross=${result.record.manifest.variants.map((variant) => `${variant.variantKey}:${variant.assetState}:${variant.crossLodValidation.findings.join('|')}`).join(';')}).`);
  const zip = await buildProductionZip(spec, candidate, result);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE', platform: 'DOS' });
  await verifyProductionArchive(await blob.arrayBuffer(), zip);
  await verifyReopenedProductionIdentity(await blob.arrayBuffer(), spec, candidate, result);
  return blob;
}

export async function createProductionDiagnosticPackage(spec: AssetFamilySpec, candidate: AssetCandidate, result: ProductionBuildResult): Promise<Blob> {
  await assertProductionBuildIntegrity(spec, candidate, result);
  if (result.record.manifest.technicalEligibility !== 'blocked' || result.record.manifest.approvalStatus !== 'blocked' || result.record.manifest.packageDisposition !== 'blocked-diagnostic' || result.record.manifest.requiredFileNameSuffix !== '__blocked-diagnostic.forgepack.zip') throw new BuildContractError('BUILD_IDENTITY_MISMATCH', 'Diagnostic package creation requires a coherently blocked result and blocked filename suffix.');
  const zip = await buildProductionZip(spec, candidate, result, true);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE', platform: 'DOS' });
  await verifyProductionArchive(await blob.arrayBuffer(), zip);
  return blob;
}
