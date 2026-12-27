import type { AssetCandidate, AssetFamilySpec, GeometryMetrics, QualityProfile, ValidationFinding, ValidationReport } from '../types';
import { createId, isValidSlug } from './ids';
import { validateAssetFamilySpec } from './schema';

function finding(
  category: ValidationFinding['category'],
  severity: ValidationFinding['severity'],
  title: string,
  detail: string,
  repairable = false
): ValidationFinding {
  return { id: createId('finding'), category, severity, title, detail, repairable };
}

function triangleBudget(archetype: string): number {
  if (archetype === 'humanoid' || archetype === 'canid') return 90_000;
  if (archetype === 'sloop') return 150_000;
  if (archetype === 'wall' || archetype === 'foundation') return 25_000;
  return 20_000;
}

function requiresProductionLods(quality: QualityProfile): boolean {
  return ['game-ready', 'project-ready', 'production-candidate', 'hero-candidate'].includes(quality);
}

export function validateFamily(
  spec: AssetFamilySpec,
  candidate: AssetCandidate | undefined,
  metrics: GeometryMetrics | undefined,
  buildId?: string,
  targetOverride?: { profile: string; quality: QualityProfile }
): ValidationReport {
  const findings: ValidationFinding[] = [];
  const schemaResult = validateAssetFamilySpec(spec);
  if (schemaResult.valid) {
    findings.push(finding('schema', 'pass', 'Schema contract passed', 'AssetFamilySpec 1.0 passed the strict runtime contract.'));
  } else {
    for (const issue of schemaResult.issues.slice(0, 12)) {
      findings.push(finding('schema', 'error', `Schema error at ${issue.path}`, issue.message, true));
    }
    if (schemaResult.issues.length > 12) findings.push(finding('schema', 'error', 'Additional schema errors omitted', `${schemaResult.issues.length - 12} more schema errors must be resolved.`, true));
  }

  if (isValidSlug(spec.family.familySlug)) findings.push(finding('taxonomy', 'pass', 'Canonical slug is valid', 'The family slug uses lowercase kebab-case.'));
  else findings.push(finding('taxonomy', 'error', 'Canonical slug is invalid', 'Use lowercase kebab-case without spaces, tiers, or project prefixes.', true));

  const leakage = /(\bt[0-9]+\b|legendary|mythic|common|rare|epic|game-[a-z0-9-]+|eqp-|bld-|unit-)/i.test(spec.family.familySlug);
  findings.push(
    leakage
      ? finding('taxonomy', 'warning', 'Project semantics may be leaking into family identity', 'Tiers, rarity, factions, and project catalog prefixes belong in project bindings.', true)
      : finding('taxonomy', 'pass', 'Family identity is project-neutral', 'No obvious gameplay tier, rarity, or project prefix is present.')
  );

  const dna = spec.family.familyDna;
  if (dna.parts.length >= 2 && dna.lockedProperties.length >= 2) findings.push(finding('family', 'pass', 'Family DNA is explicit', `${dna.parts.length} parts and ${dna.lockedProperties.length} locked properties are defined.`));
  else findings.push(finding('family', 'warning', 'Family DNA is under-specified', 'Define shared parts and locked invariants before expanding variants.', true));

  const combinationCount = spec.family.variantAxes.reduce((total, axis) => total * Math.max(1, axis.selectedValues.length), 1);
  if (combinationCount <= 12) findings.push(finding('family', 'pass', 'Variant scope is bounded', `${combinationCount} selected combinations remain manageable.`));
  else findings.push(finding('family', 'warning', 'Variant matrix is expanding rapidly', `${combinationCount} combinations are selected. Prefer representative coverage.`, true));

  if (candidate) findings.push(finding('determinism', 'pass', 'Candidate seed is fixed', `Candidate ${candidate.name} uses deterministic seed ${candidate.seed}.`));
  else findings.push(finding('determinism', 'warning', 'No family direction selected', 'Select a candidate before compiling production variants.'));

  if (metrics) {
    findings.push(metrics.meshCount > 0 ? finding('geometry', 'pass', 'Geometry generated', `${metrics.meshCount} mesh objects and ${metrics.triangleCount.toLocaleString()} triangles were generated.`) : finding('geometry', 'error', 'No geometry generated', 'The compiler returned no mesh objects.'));
    findings.push(metrics.nonFinitePositions === 0 ? finding('geometry', 'pass', 'Vertex positions are finite', 'No NaN or infinite vertex positions were found.') : finding('geometry', 'error', 'Non-finite vertex positions found', `${metrics.nonFinitePositions} positions contain NaN or infinite values.`));
    findings.push(metrics.invalidIndexCount === 0
      ? finding('geometry', 'pass', 'All indices are valid', `${metrics.totalIndexCount.toLocaleString()} indices are integers within their position attributes.`)
      : finding('geometry', 'error', 'Invalid geometry indices found', `${metrics.invalidIndexCount} indices are non-integer, negative, or outside their position attribute.`, true));
    findings.push(metrics.incompleteIndexTriangleRemainder === 0
      ? finding('geometry', 'pass', 'Index buffers form complete triangles', 'Every audited index buffer is divisible into complete triangles.')
      : finding('geometry', 'error', 'Incomplete index triangles found', `${metrics.incompleteIndexTriangleRemainder} trailing index values do not form complete triangles.`, true));
    const degenerateRatio = metrics.triangleCount > 0 ? metrics.degenerateTriangles / metrics.triangleCount : 0;
    findings.push(metrics.degenerateTriangles === 0
      ? finding('geometry', 'pass', 'No degenerate triangles detected', 'All audited triangles have non-zero area.')
      : finding('geometry', degenerateRatio > 0.01 ? 'error' : 'warning', 'Degenerate triangles detected', `${metrics.degenerateTriangles} of ${metrics.triangleCount} triangles have near-zero area.`, true));
    findings.push(metrics.normalCoverage >= 0.99 ? finding('geometry', 'pass', 'Normal coverage passed', `${Math.round(metrics.normalCoverage * 100)}% of generated vertices have normals.`) : finding('geometry', 'warning', 'Normal coverage is incomplete', `${Math.round(metrics.normalCoverage * 100)}% of generated vertices have normals.`, true));
    findings.push(metrics.uvCoverage >= 0.95 ? finding('materials', 'pass', 'UV coverage passed', `${Math.round(metrics.uvCoverage * 100)}% of generated vertices have UVs.`) : finding('materials', 'warning', 'UV coverage is incomplete', `${Math.round(metrics.uvCoverage * 100)}% of generated vertices have UVs.`, true));

    const budget = triangleBudget(spec.family.classification.archetype);
    findings.push(metrics.triangleCount <= budget ? finding('performance', 'pass', 'Draft triangle budget passed', `${metrics.triangleCount.toLocaleString()} triangles are below the ${budget.toLocaleString()} draft ceiling.`) : finding('performance', 'warning', 'Draft triangle budget exceeded', `${metrics.triangleCount.toLocaleString()} triangles exceed the ${budget.toLocaleString()} draft ceiling.`, true));
    findings.push(metrics.materialCount <= 8 ? finding('materials', 'pass', 'Material-slot count is controlled', `${metrics.materialCount} generated materials.`) : finding('materials', 'warning', 'Material-slot count is high', `${metrics.materialCount} materials may increase draw-call cost.`, true));

    const missingSockets = dna.requiredSockets.filter((required) => !metrics.socketNames.includes(required));
    findings.push(missingSockets.length === 0
      ? finding('geometry', 'pass', 'Required sockets are represented', `${metrics.socketNames.length} named sockets were exported: ${metrics.socketNames.join(', ') || 'none required'}.`)
      : finding('geometry', 'error', 'Required sockets are missing', `Missing: ${missingSockets.join(', ')}. Exported: ${metrics.socketNames.join(', ') || 'none'}.`, true));
    findings.push(metrics.colliderCount > 0
      ? finding('geometry', 'pass', 'Collider metadata is present', `${metrics.colliderCount} collider marker${metrics.colliderCount === 1 ? '' : 's'} exported.`)
      : finding('geometry', 'warning', 'Collider metadata is missing', 'Add a deliberate collider policy before engine promotion.', true));

    const finiteBounds = Object.values(metrics.bounds).every((value) => Number.isFinite(value) && value > 0);
    findings.push(finiteBounds ? finding('geometry', 'pass', 'Bounds are finite', `${metrics.bounds.width} × ${metrics.bounds.height} × ${metrics.bounds.depth} meters.`) : finding('geometry', 'error', 'Invalid bounds', 'Generated bounds must be finite and positive.'));
  } else {
    findings.push(finding('geometry', 'warning', 'Geometry not compiled', 'Generate a build to run mesh and performance checks.'));
  }

  const selectedTarget = targetOverride ?? spec.targets.find((entry) => entry.enabled);
  findings.push(selectedTarget ? finding('engine', 'pass', 'Target profile selected', `${selectedTarget.profile} / ${selectedTarget.quality}`) : finding('engine', 'error', 'No target profile selected', 'Enable at least one publishing target.', true));
  if (selectedTarget && requiresProductionLods(selectedTarget.quality)) {
    findings.push(finding('performance', 'pass', 'Repository LOD chain is required', 'The v2 compiler rebuilds and validates LOD0, LOD1, and LOD2. Target-native import remains an independent engine gate.'));
  }
  findings.push(finding('engine', 'warning', 'Native engine acceptance is pending', 'GLB compilation is local and deterministic; Unity/Unreal import, renderer-native materials, runtime instantiation, and packaged smoke tests must still be performed.', false));

  const invalidBindings = spec.projectBindings.filter((binding) => binding.projectId.trim().length === 0);
  if (invalidBindings.length > 0) findings.push(finding('project-binding', 'warning', 'Incomplete project binding', `${invalidBindings.length} project binding(s) are missing a project ID.`, true));
  else findings.push(finding('project-binding', 'pass', 'Project bindings are isolated', `${spec.projectBindings.length} project mapping${spec.projectBindings.length === 1 ? '' : 's'} are stored outside canonical identity.`));

  findings.push(finding('provenance', 'pass', 'Procedural build evidence can be recorded', 'The package records recipe, fixed seed, compiler version, timestamps, geometry audit, and hashes.'));
  findings.push(finding('provenance', 'warning', 'Rights and art approval remain human gates', 'Generated provenance is complete as a technical creation record, but ownership, source-input rights, redistribution, and final art approval are not inferred automatically.'));

  const passed = findings.filter((entry) => entry.severity === 'pass').length;
  const warnings = findings.filter((entry) => entry.severity === 'warning').length;
  const errors = findings.filter((entry) => entry.severity === 'error').length;
  return {
    id: createId('validation'),
    familyId: spec.family.familyId,
    buildId,
    profile: spec.validationProfile,
    findings,
    passed,
    warnings,
    errors,
    createdAt: new Date().toISOString()
  };
}
