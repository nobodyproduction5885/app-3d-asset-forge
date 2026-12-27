import JSZip from 'jszip';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { assertPackageIdentity, compileBuild, createForgePackage } from '../src/core/exporter';
import { sha256Hex } from '../src/core/hash';
import {
  validateBuildManifestJsonSchema,
  validateFamilySpecJsonSchema,
  validateProjectBindingsJsonSchema
} from '../src/core/jsonSchemaContracts';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';

const archetypes = [
  ['single-bit-utility-axe', 'axe'],
  ['straight-blade-sword', 'sword'],
  ['hafted-pickaxe', 'pickaxe'],
  ['hafted-hammer', 'hammer'],
  ['shafted-spear', 'spear'],
  ['round-shield', 'shield'],
  ['modular-foundation', 'foundation'],
  ['modular-wall', 'wall'],
  ['signal-beacon', 'beacon'],
  ['storage-crate', 'crate'],
  ['humanoid-base', 'humanoid'],
  ['quadruped-canid', 'canid'],
  ['single-mast-sloop', 'sloop'],
  ['deck-cannon', 'cannon']
] as const;

class NodeFileReader {
  result: string | ArrayBuffer | null = null;
  error: DOMException | null = null;
  onloadend: ((this: FileReader, event: ProgressEvent<FileReader>) => unknown) | null = null;

  readAsArrayBuffer(blob: Blob) {
    void blob.arrayBuffer().then((result) => {
      this.result = result;
      this.finish();
    });
  }

  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((result) => {
      const bytes = new Uint8Array(result);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
      this.finish();
    });
  }

  private finish() {
    const event = { target: this } as unknown as ProgressEvent<FileReader>;
    this.onloadend?.call(this as unknown as FileReader, event);
  }
}

const originalFileReader = globalThis.FileReader;
const evidenceProvider = new DeterministicTestEvidenceProvider();

beforeAll(() => {
  Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: NodeFileReader });
});

afterAll(() => {
  Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: originalFileReader });
});

function expectGlbHeader(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  expect(view.getUint32(4, true)).toBe(2);
  expect(view.getUint32(8, true)).toBe(buffer.byteLength);
}

function disposeParsedScene(scene: THREE.Object3D) {
  scene.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    child.geometry.dispose();
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    materials.forEach((material) => material.dispose());
  });
}

describe('GLB exporter', () => {
  for (const [templateId, archetype] of archetypes) {
    it(`round-trips the ${archetype} generator with geometry and metadata intact`, async () => {
      const spec = createFamilySpecFromDescription(`Generate a grounded ${archetype}`, templateId);
      const candidate = generateCandidates(spec, 1, 1)[0]!;
      const variantKey = spec.generation.representativeVariants[0]!;
      spec.targets[0]!.profile = 'web-realtime';
      const { record, variants } = await compileBuild(spec, candidate, [variantKey], 'web-realtime', 'prototype-ready', evidenceProvider);
      const compiled = variants[0]!;
      const lod0 = compiled.lods[0];

      expectGlbHeader(lod0.buffer);
      expect(lod0.manifest.checksum).toHaveLength(64);
      expect(record.manifest.familyId).toBe(spec.family.familyId);
      expect(record.manifest.candidateId).toBe(candidate.id);

      const parsed = await new GLTFLoader().parseAsync(lod0.buffer, '');
      const assetRoot = parsed.scene.children.find((child) => child.userData.assetForge === true);
      expect(assetRoot?.userData).toMatchObject({
        assetForge: true,
        units: 'meters',
        metersPerUnit: 1,
        upAxis: '+Y',
        forwardAxis: '+Z',
        pivotPolicy: 'bounds-center',
        familyId: spec.family.familyId,
        candidateId: candidate.id,
        variantKey
        ,lodLevel: 0
      });

      let meshCount = 0;
      parsed.scene.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        meshCount += 1;
        const positions = child.geometry.getAttribute('position');
        const normals = child.geometry.getAttribute('normal');
        const uvs = child.geometry.getAttribute('uv');
        expect(positions?.count).toBeGreaterThan(0);
        expect(normals?.count).toBe(positions?.count);
        expect(uvs?.count).toBe(positions?.count);
        expect(child.geometry.index?.count ?? positions.count).toBeGreaterThanOrEqual(3);
        expect(child.name.trim().length).toBeGreaterThan(0);
        expect(Array.isArray(child.material) ? child.material.length : 1).toBeGreaterThan(0);
        expect(child.matrixWorld.elements.every(Number.isFinite)).toBe(true);
      });
      expect(record.manifest.schemaVersion).toBe('2.0');
      if (record.manifest.schemaVersion !== '2.0') throw new Error('Expected v2 build manifest.');
      const manifest = record.manifest;
      expect(meshCount).toBe(manifest.variants[0]!.lods[0].metrics.meshCount);
      expect(spec.family.familyDna.requiredSockets.every((socket) => manifest.variants[0]!.lods[0].metrics.socketNames.includes(socket))).toBe(true);
      expect(manifest.variants[0]!.lods.map((lod) => lod.metrics.triangleCount)).toEqual(expect.arrayContaining([expect.any(Number)]));
      expect(manifest.variants[0]!.evidence.filter((item) => item.kind === 'turntable')).toHaveLength(8);
      const bounds = new THREE.Box3().setFromObject(parsed.scene);
      expect(bounds.isEmpty()).toBe(false);
      expect(bounds.min.toArray().every(Number.isFinite)).toBe(true);
      expect(bounds.max.toArray().every(Number.isFinite)).toBe(true);
      disposeParsedScene(parsed.scene);
    });
  }

  it('interaction-loaded exporter preserves representative GLB bytes and package semantics', async () => {
    const spec = createFamilySpecFromDescription('Grounded iron single-bit utility axe', 'single-bit-utility-axe');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const variantKey = spec.generation.representativeVariants[0]!;
    const first = await compileBuild(spec, candidate, [variantKey], 'unity-hdrp-realtime', 'prototype-ready', evidenceProvider);
    const deferred = await import('../src/core/exporter');
    expect(deferred.compileBuild).toBe(compileBuild);
    const second = await deferred.compileBuild(spec, candidate, [variantKey], 'unity-hdrp-realtime', 'prototype-ready', evidenceProvider);
    const firstBytes = new Uint8Array(first.variants[0]!.lods[0].buffer);
    const secondBytes = new Uint8Array(second.variants[0]!.lods[0].buffer);

    expect(firstBytes).toEqual(secondBytes);
    expect(first.variants[0]!.lods.map((lod) => lod.manifest.checksum)).toEqual(second.variants[0]!.lods.map((lod) => lod.manifest.checksum));
    expect(first.record.manifest.recipeChecksum).toBe(second.record.manifest.recipeChecksum);
    // Historical v2 ZIP entries use JSZip's wall-clock timestamp. Import parity
    // requires equal ambient inputs; freeze Date only, leaving async timers real.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const eagerPackage = await createForgePackage(spec, candidate, first.record, first.variants);
      const deferredPackage = await deferred.createForgePackage(spec, candidate, first.record, first.variants);
      expect(new Uint8Array(await eagerPackage.arrayBuffer())).toEqual(new Uint8Array(await deferredPackage.arrayBuffer()));
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('forge package contract', () => {
  it('packages matching manifests, hashes, provenance classes, and project-neutral identity', async () => {
    const spec = createFamilySpecFromDescription('Grounded iron single-bit utility axe', 'single-bit-utility-axe');
    spec.projectBindings.push({
      projectId: 'game-sample-catalog',
      externalAssetIds: ['DEMO-EQP-T2-IRON-AXE'],
      displayName: 'Iron Axe T2',
      notes: 'Fixture binding; never canonical identity.'
    });
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const variantKeys = spec.generation.representativeVariants.slice(0, 2);
    const { record, variants } = await compileBuild(spec, candidate, variantKeys, 'unity-hdrp-realtime', 'prototype-ready', evidenceProvider);
    const zip = await JSZip.loadAsync(await (await createForgePackage(spec, candidate, record, variants)).arrayBuffer());
    const requiredFiles = [
      'recipe.json',
      'recipe.lock.json',
      'manifest.json',
      'validation.json',
      'validation.md',
      'project-bindings.json',
      'provenance.json',
      'geometry-audit.json',
      'adapters/unity/AssetForgeModelPostprocessor.cs',
      'adapters/unity/README.md',
      'adapters/unreal/README.md',
      'adapters/unreal/import-profile.json',
      'docs/approval-checklist.md'
    ];
    for (const path of requiredFiles) expect(zip.file(path), path).not.toBeNull();

    const recipe = JSON.parse(await zip.file('recipe.json')!.async('string')) as Record<string, unknown>;
    const lock = JSON.parse(await zip.file('recipe.lock.json')!.async('string')) as Record<string, unknown>;
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as Record<string, unknown>;
    const validation = JSON.parse(await zip.file('validation.json')!.async('string')) as Record<string, unknown>;
    const geometryAudit = JSON.parse(await zip.file('geometry-audit.json')!.async('string')) as Record<string, unknown>;
    const provenance = JSON.parse(await zip.file('provenance.json')!.async('string')) as { deterministicSteps: Array<{ classification: string }> };
    const recipeSpec = recipe.spec as { family: { familyId: string; familySlug: string } };
    const selectedCandidate = recipe.selectedCandidate as { id: string; seed: number };

    expect([lock.buildId, manifest.buildId, validation.buildId, geometryAudit.buildId]).toEqual(Array(4).fill(record.id));
    expect([recipeSpec.family.familyId, lock.familyId, manifest.familyId, validation.familyId, geometryAudit.familyId]).toEqual(Array(5).fill(spec.family.familyId));
    expect([selectedCandidate.id, lock.candidateId, manifest.candidateId, geometryAudit.candidateId]).toEqual(Array(4).fill(candidate.id));
    expect([selectedCandidate.seed, lock.candidateSeed, geometryAudit.candidateSeed]).toEqual(Array(3).fill(candidate.seed));
    expect(validateFamilySpecJsonSchema(recipe.spec)).toEqual({ valid: true, issues: [] });
    expect(validateBuildManifestJsonSchema(manifest)).toEqual({ valid: true, issues: [] });
    expect(validateProjectBindingsJsonSchema(JSON.parse(await zip.file('project-bindings.json')!.async('string')))).toEqual({ valid: true, issues: [] });
    expect(record.variantValidations).toHaveLength(variantKeys.length);
    expect(record.manifest.variantValidation).toHaveLength(variantKeys.length);
    expect(validateBuildManifestJsonSchema({ ...record.manifest, approvalStatus: 'approved' }).valid).toBe(false);
    expect(validateBuildManifestJsonSchema({ ...record.manifest, recipeChecksum: 'abcd1234' }).valid).toBe(false);
    const manifestWithoutApproval = { ...record.manifest } as Partial<typeof record.manifest>;
    delete manifestWithoutApproval.approvalStatus;
    expect(validateBuildManifestJsonSchema(manifestWithoutApproval).valid).toBe(false);
    expect(recipeSpec.family.familySlug).toBe('hafted-axe-single-bit-utility');
    expect(recipeSpec.family.familySlug).not.toContain('game-sample-catalog');
    expect(recipeSpec.family.familySlug).not.toContain('t2');

    const classes = provenance.deterministicSteps.map((entry) => entry.classification);
    expect(classes).toEqual(expect.arrayContaining(['deterministic', 'tolerance-deterministic', 'external-reference', 'snapshot-required']));
    for (const variant of variants) {
      for (const lod of variant.lods) {
        const packaged = await zip.file(lod.manifest.path)!.async('uint8array');
        expect(await sha256Hex(packaged)).toBe(lod.manifest.checksum);
      }
      for (const evidence of variant.evidence) {
        const packaged = await zip.file(evidence.manifest.path)!.async('uint8array');
        expect(await sha256Hex(packaged)).toBe(evidence.manifest.checksum);
      }
    }

    const textFiles = Object.values(zip.files).filter((entry) => !entry.dir && !entry.name.endsWith('.glb'));
    for (const entry of textFiles) {
      const content = await entry.async('string');
      expect(content).not.toMatch(/[A-Za-z]:\\\\/);
      expect(content).not.toMatch(/(?:sk|sk-proj)-[A-Za-z0-9_-]{12,}/);
    }
  });

  it('marks a validation failure and its diagnostic package as blocked instead of approved', async () => {
    const spec = createFamilySpecFromDescription('Grounded iron single-bit utility axe', 'single-bit-utility-axe');
    spec.family.familyDna.requiredSockets.push('missing-proof-socket');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const { record, variants } = await compileBuild(spec, candidate, [spec.generation.representativeVariants[0]!], 'unity-hdrp-realtime', 'prototype-ready', evidenceProvider);

    expect(record.validation.errors).toBeGreaterThan(0);
    expect(record.status).toBe('failed');
    expect(record.manifest.approvalStatus).toBe('blocked');
    expect(JSON.stringify(record)).not.toMatch(/\bapproved\b/i);
    const zip = await JSZip.loadAsync(await (await createForgePackage(spec, candidate, record, variants)).arrayBuffer());
    expect(await zip.file('README.txt')!.async('string')).toContain('BLOCKED DIAGNOSTIC PACKAGE');
  });

  it('rejects mismatched build records and modified GLB bytes before packaging', async () => {
    const spec = createFamilySpecFromDescription('Grounded iron single-bit utility axe', 'single-bit-utility-axe');
    const candidate = generateCandidates(spec, 1, 1)[0]!;
    const result = await compileBuild(spec, candidate, [spec.generation.representativeVariants[0]!], 'unity-hdrp-realtime', 'prototype-ready', evidenceProvider);
    const mismatchedRecord = structuredClone(result.record);
    mismatchedRecord.manifest.candidateId = 'cand_foreign';
    await expect(assertPackageIdentity(spec, candidate, mismatchedRecord, result.variants)).rejects.toThrow(/candidate identity/);

    const bytes = new Uint8Array(result.variants[0]!.lods[0].buffer.slice(0));
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    const modifiedVariants = [{
      ...result.variants[0]!,
      lods: [{ ...result.variants[0]!.lods[0], buffer: bytes.buffer }, result.variants[0]!.lods[1], result.variants[0]!.lods[2]] as typeof result.variants[0]['lods']
    }];
    await expect(assertPackageIdentity(spec, candidate, result.record, modifiedVariants)).rejects.toThrow(/checksum mismatch/);
  });
});
