import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { NO_WEBGL_FALLBACK_TEXT } from '../src/components/ThreePreview';
import { generateCandidates } from '../src/core/candidates';
import { placeComparisonObjects, releaseUnownedContext } from '../src/core/browserEvidence';
import { assertPackageIdentity, compileBuild } from '../src/core/exporter';
import {
  assertEvidenceComplete,
  assertEvidenceIntegrity,
  createVisualInputFingerprint,
  type EvidenceAsset
} from '../src/core/evidence';
import { assertExportedGlbIdentity, inspectExportedGlb } from '../src/core/glbAudit';
import { collectGeometryMetrics, createAssetObject, disposeAssetObject } from '../src/core/geometry';
import { resolveGeneratorQualityCompatibility } from '../src/core/generators';
import { resolveDetailProfile, resolveLodPolicy } from '../src/core/lodPolicy';
import { resolveRenderProfile } from '../src/core/presentation';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import { validateFamily } from '../src/core/validation';
import type { AssetBuildRecord, QualityProfile } from '../src/types';

const representativeClasses = [
  ['single-bit-utility-axe', 'axe', 'handheld'],
  ['modular-foundation', 'foundation', 'modular-structure'],
  ['signal-beacon', 'beacon', 'inventory-placeable'],
  ['deck-cannon', 'cannon', 'mounted'],
  ['humanoid-base', 'humanoid', 'humanoid'],
  ['quadruped-canid', 'canid', 'creature'],
  ['single-mast-sloop', 'sloop', 'ship']
] as const;

function source(templateId: string) {
  const spec = createFamilySpecFromDescription(`Contract convergence ${templateId}`, templateId);
  const candidate = generateCandidates(spec, 1, 1)[0]!;
  return { spec, candidate, variantKey: spec.generation.representativeVariants[0]! };
}

async function build(templateId: string, quality: QualityProfile) {
  const input = source(templateId);
  const result = await compileBuild(
    input.spec,
    input.candidate,
    [input.variantKey],
    'unity-hdrp-realtime',
    quality,
    new DeterministicTestEvidenceProvider()
  );
  return { ...input, ...result };
}

async function evidenceFixture() {
  const input = source('single-bit-utility-axe');
  const lodPolicy = resolveLodPolicy('axe', 'unity-hdrp-realtime', 'prototype-ready');
  const renderProfile = resolveRenderProfile('axe');
  const provider = new DeterministicTestEvidenceProvider();
  const request = { ...input, lodLevels: [0, 1, 2] as const, lodPolicy, renderProfile };
  const first = await provider.render(request);
  const second = await provider.render(request);
  const visualInputFingerprint = await createVisualInputFingerprint(request);
  return { ...input, lodPolicy, renderProfile, visualInputFingerprint, first, second };
}

function cloneAssets(assets: EvidenceAsset[]): EvidenceAsset[] {
  return structuredClone(assets);
}

describe('resolved detail and generator-stage contracts', () => {
  it('drives different geometry from target and quality across all seven physical classes', () => {
    for (const [templateId, archetype, physicalClass] of representativeClasses) {
      const { spec, candidate, variantKey } = source(templateId);
      const compactProfile = resolveDetailProfile(archetype, 'web-realtime', 'draft', 0);
      const expandedProfile = resolveDetailProfile(archetype, 'cinematic-usd', 'prototype-ready', 0);
      const compact = createAssetObject(spec, candidate, variantKey, 0, compactProfile);
      const expanded = createAssetObject(spec, candidate, variantKey, 0, expandedProfile);
      try {
        expect(compactProfile.physicalClass).toBe(physicalClass);
        expect(compactProfile.settings).not.toEqual(expandedProfile.settings);
        for (const profile of [compactProfile, expandedProfile]) {
          if (profile.settings.includeBevel) expect(profile.settings.bevelSegments).toBeGreaterThanOrEqual(1);
        }
        expect(collectGeometryMetrics(compact).triangleCount, archetype).not.toBe(collectGeometryMetrics(expanded).triangleCount);
      } finally {
        disposeAssetObject(compact);
        disposeAssetObject(expanded);
      }
    }
  });

  it('stores policies whose actual LOD triangle ratios satisfy their exact ranges for all seven classes', async () => {
    for (const [templateId, , physicalClass] of representativeClasses) {
      const quality: QualityProfile = ['humanoid', 'creature', 'ship'].includes(physicalClass) ? 'draft' : 'prototype-ready';
      const { record } = await build(templateId, quality);
      if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 manifest.');
      const variant = record.manifest.variants[0]!;
      expect(variant.lodPolicy.physicalClass).toBe(physicalClass);
      for (const lod of variant.lods) {
        const range = variant.lodPolicy.levels[lod.level]!;
        expect(lod.reductionRatio).toBeGreaterThanOrEqual(range.minimumTriangleRatio);
        expect(lod.reductionRatio).toBeLessThanOrEqual(range.maximumTriangleRatio);
      }
    }
  }, 15_000);

  it('enforces allowed and disallowed quality declarations for blockout and production generators', async () => {
    for (const [templateId, archetype] of [
      ['humanoid-base', 'humanoid'],
      ['quadruped-canid', 'canid'],
      ['single-mast-sloop', 'sloop']
    ] as const) {
      expect(resolveGeneratorQualityCompatibility(archetype, 'draft')).toMatchObject({ supported: true, ceiling: 'draft', stage: 'blockout' });
      expect(resolveGeneratorQualityCompatibility(archetype, 'prototype-ready')).toMatchObject({ supported: false, ceiling: 'draft', stage: 'blockout' });
      const allowed = await build(templateId, 'draft');
      const disallowed = await build(templateId, 'prototype-ready');
      expect(allowed.record.validation.findings.some((finding) => finding.title === 'Quality declaration exceeds generator stage')).toBe(false);
      expect(disallowed.record.manifest.approvalStatus).toBe('blocked');
      expect(disallowed.record.status).toBe('failed');
      expect(disallowed.record.validation.findings.some((finding) => finding.title === 'Quality declaration exceeds generator stage')).toBe(true);
    }

    expect(resolveGeneratorQualityCompatibility('axe', 'prototype-ready')).toMatchObject({ supported: true, ceiling: 'game-ready', stage: 'realtime-production' });
    expect(resolveGeneratorQualityCompatibility('axe', 'game-ready')).toMatchObject({ supported: true, ceiling: 'game-ready', stage: 'realtime-production' });
    expect(resolveGeneratorQualityCompatibility('axe', 'project-ready')).toMatchObject({ supported: false, ceiling: 'game-ready', stage: 'realtime-production' });
    const allowed = await build('single-bit-utility-axe', 'game-ready');
    const disallowed = await build('single-bit-utility-axe', 'project-ready');
    expect(allowed.record.manifest.approvalStatus).toBe('blocked');
    expect(disallowed.record.manifest.approvalStatus).toBe('blocked');
  }, 15_000);
});

describe('geometry and exported GLB identity', () => {
  it('blocks invalid and incomplete indices before degenerate-triangle analysis can hide them', () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    geometry.setIndex([0, 1, 9, 0, 1]);
    const material = new THREE.MeshStandardMaterial({ name: 'malformed-material' });
    const object = new THREE.Group();
    object.add(new THREE.Mesh(geometry, material));
    const metrics = collectGeometryMetrics(object);
    const { spec, candidate } = source('single-bit-utility-axe');
    const report = validateFamily(spec, candidate, metrics);
    expect(metrics).toMatchObject({ totalIndexCount: 5, incompleteIndexTriangleRemainder: 2, invalidIndexCount: 1 });
    expect(report.errors).toBeGreaterThanOrEqual(2);
    expect(report.findings.map((finding) => finding.title)).toEqual(expect.arrayContaining(['Invalid geometry indices found', 'Incomplete index triangles found']));
    disposeAssetObject(object);
  });

  it('round-trips actual materials, mesh bindings, sockets, collider, and root metadata from GLB bytes', async () => {
    const { record, variants } = await build('single-bit-utility-axe', 'prototype-ready');
    if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 manifest.');
    const lod = variants[0]!.lods[0]!;
    const audit = await assertExportedGlbIdentity(lod.buffer, record.manifest.variants[0]!.lods[0]!.identity);
    expect(audit.identity.exportedMaterialNames).toEqual(lod.manifest.metrics.materialNames);
    expect(audit.identity.meshMaterialBindings).toEqual(lod.manifest.metrics.meshMaterialBindings);
    expect(audit.identity.semanticMaterialSlots).not.toEqual(audit.identity.exportedMaterialNames);
    expect(audit.identity.sockets.map((socket) => socket.name)).toEqual(lod.manifest.metrics.socketNames);
    expect(audit.identity.colliders).toHaveLength(1);
    expect(audit.identity.colliders.map((collider) => collider.role)).toEqual(['prototype-bounds']);
    expect(record.manifest.variants[0]!.lods.map((entry) => entry.identity.sockets)).toEqual(Array(3).fill(record.manifest.variants[0]!.lods[0]!.identity.sockets));
    expect(record.manifest.variants[0]!.lods.map((entry) => entry.identity.colliders)).toEqual(Array(3).fill(record.manifest.variants[0]!.lods[0]!.identity.colliders));
  });

  it('rejects malformed GLBs and exported identity drift', async () => {
    await expect(inspectExportedGlb(new ArrayBuffer(12))).rejects.toThrow(/Malformed GLB/i);
    const { record, variants } = await build('single-bit-utility-axe', 'prototype-ready');
    if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 manifest.');
    const identity = structuredClone(record.manifest.variants[0]!.lods[0]!.identity);
    identity.rootMetadata.forwardAxis = '-Z' as '+Z';
    await expect(assertExportedGlbIdentity(variants[0]!.lods[0]!.buffer, identity)).rejects.toThrow(/differs from the manifest/i);
  });
});

describe('versioned build, render, and evidence identity', () => {
  it('rejects tampering of every current version, stage, policy, render, target, and quality field', async () => {
    const { spec, candidate, record, variants } = await build('single-bit-utility-axe', 'prototype-ready');
    if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 manifest.');
    const mutations: Array<[string, (copy: AssetBuildRecord) => void]> = [
      ['compiler version', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.compilerVersion = '9.9.9'; }],
      ['generator version', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.generatorVersion = '9.9.9'; }],
      ['generator stage', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.generatorStage = 'blockout'; }],
      ['quality ceiling', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.supportedQualityCeiling = 'draft'; }],
      ['LOD policy version', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.lodPolicyVersion = '9.9.9'; }],
      ['resolved LOD policy', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.variants[0]!.lodPolicy.levels[0]!.detailProfile.settings.radialSegments += 1; }],
      ['render profile version', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.renderProfileVersion = '9.9.9'; }],
      ['resolved render profile', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.resolvedRenderProfile.exposure = 1.1; }],
      ['presentation version', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.presentationVersion = '9.9.9'; }],
      ['signature version', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.evidenceSignatureVersion = '9.9.9'; }],
      ['target', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.targetProfile = 'unreal-realtime'; }],
      ['quality', (copy) => { if (copy.manifest.schemaVersion === '2.0') copy.manifest.quality = 'draft'; }]
    ];
    for (const [label, mutate] of mutations) {
      const copy = structuredClone(record);
      mutate(copy);
      await expect(assertPackageIdentity(spec, candidate, copy, variants), label).rejects.toThrow();
    }
  });

  it('records identical normalized-RGBA signatures on a same-environment rebuild', async () => {
    const { first, second } = await evidenceFixture();
    expect(first.environment).toEqual(second.environment);
    expect(first.assets.map((asset) => asset.manifest.currentVisualEvidence.signature.value)).toEqual(second.assets.map((asset) => asset.manifest.currentVisualEvidence.signature.value));
    expect(second.assets.every((asset) => asset.manifest.comparison?.result === 'identical')).toBe(true);
  });

  it('rejects malformed provider ownership, sequencing, dimensions, LODs, bytes, and signatures', async () => {
    const { second: evidence, renderProfile, variantKey, visualInputFingerprint } = await evidenceFixture();
    const cases: Array<[string, (assets: EvidenceAsset[]) => void, 'structure' | 'integrity']> = [
      ['duplicate singleton', (assets) => assets.push(structuredClone(assets.find((asset) => asset.manifest.kind === 'front')!)), 'structure'],
      ['missing frame', (assets) => { assets.splice(assets.findIndex((asset) => asset.manifest.kind === 'turntable' && asset.manifest.frame === 3), 1); }, 'structure'],
      ['duplicate frame', (assets) => { const frame = assets.find((asset) => asset.manifest.kind === 'turntable' && asset.manifest.frame === 4)!; frame.manifest.frame = 3; }, 'structure'],
      ['foreign path', (assets) => { assets[0]!.manifest.path = assets[0]!.manifest.path.replace(variantKey, 'foreign-variant'); }, 'structure'],
      ['incorrect dimensions', (assets) => { assets[0]!.manifest.width += 1; }, 'structure'],
      ['incorrect LOD', (assets) => { assets[1]!.manifest.lodLevel = 1; }, 'structure'],
      ['path frame mismatch', (assets) => { const frame = assets.find((asset) => asset.manifest.kind === 'turntable')!; frame.manifest.path = `${frame.manifest.path.slice(0, -6)}07.png`; }, 'structure'],
      ['modified PNG bytes', (assets) => { assets[0]!.bytes[0] ^= 0xff; }, 'integrity'],
      ['modified perceptual signature', (assets) => { assets[0]!.manifest.currentVisualEvidence.signature.value = '0'.repeat(64); }, 'integrity'],
      ['false comparison result', (assets) => { assets[0]!.manifest.comparison!.result = 'within-tolerance'; }, 'integrity'],
      ['impossible comparison difference', (assets) => { assets[0]!.manifest.comparison!.normalizedDifference = 2; }, 'integrity']
    ];
    for (const [label, mutate, layer] of cases) {
      const assets = cloneAssets(evidence.assets);
      mutate(assets);
      if (layer === 'structure') expect(() => assertEvidenceComplete(assets, { variantKey, renderProfile }), label).toThrow();
      else await expect(assertEvidenceIntegrity(assets, { variantKey, renderProfile, environment: evidence.environment, visualInputFingerprint }), label).rejects.toThrow();
    }
  });

  it('spaces large LOD comparison objects from actual bounds without overlap', () => {
    const objects = [
      new THREE.Mesh(new THREE.BoxGeometry(12, 1, 8)),
      new THREE.Mesh(new THREE.BoxGeometry(7, 9, 2)),
      new THREE.Mesh(new THREE.BoxGeometry(18, 4, 5))
    ];
    placeComparisonObjects(objects, 0.35);
    const bounds = objects.map((object) => new THREE.Box3().setFromObject(object));
    expect(bounds[0]!.max.x).toBeLessThan(bounds[1]!.min.x);
    expect(bounds[1]!.max.x).toBeLessThan(bounds[2]!.min.x);
    objects.forEach((object) => object.geometry.dispose());
  });

  it('releases an initialization-only context and exposes truthful no-WebGL UX', () => {
    const loseContext = vi.fn();
    const context = { getExtension: vi.fn(() => ({ loseContext })) } as unknown as WebGLRenderingContext;
    const canvas = { width: 640, height: 640, remove: vi.fn() };
    releaseUnownedContext(context, canvas);
    expect(loseContext).toHaveBeenCalledOnce();
    expect(canvas).toMatchObject({ width: 1, height: 1 });
    expect(canvas.remove).toHaveBeenCalledOnce();
    expect(NO_WEBGL_FALLBACK_TEXT).toBe('Live preview and v2 visual-evidence builds require WebGL. Schema editing and editable source export remain available.');
    expect(NO_WEBGL_FALLBACK_TEXT).not.toContain('forgepack export remains available');
  });
});
