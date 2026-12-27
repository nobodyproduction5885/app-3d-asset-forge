import { describe, expect, it } from 'vitest';
import { generateLegacyCandidates } from '../src/core/candidates';
import { exportGlb } from '../src/core/exporter';
import { generatorCapabilityManifest, legacyGeneratorCapabilityManifest } from '../src/core/generators';
import { resolveLegacyLodPolicy, resolveLodPolicy } from '../src/core/lodPolicy';
import { buildProductionMaterials, materialInputsForAsset } from '../src/core/materialPipeline';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { createCandidateCacheKey } from '../src/workspace/buildCache';
import { canonicalJson, canonicalJsonSha256 } from '../src/workspace/contracts';
import { CURRENT_WORKSPACE_VERSIONS } from '../src/workspace/sourceSnapshot';

interface RawMaterial extends Record<string, unknown> {
  name: string;
  pbrMetallicRoughness: Record<string, unknown>;
  extras: { materialRecipeId: string; standardTextureBindings: Record<string, string> };
}

interface RawGlb {
  nodes: Array<{ name: string; mesh?: number }>;
  meshes: Array<{ primitives: Array<{ material: number }> }>;
  materials: RawMaterial[];
  textures: Array<{ name: string; source: number; sampler: number }>;
  images: Array<{ name: string; mimeType: string; uri: string }>;
  samplers: Array<Record<string, unknown>>;
}

function rawDocument(buffer: ArrayBuffer): RawGlb {
  const header = new DataView(buffer);
  expect(header.getUint32(0, true)).toBe(0x46546c67);
  expect(header.getUint32(4, true)).toBe(2);
  expect(header.getUint32(8, true)).toBe(buffer.byteLength);
  expect(header.getUint32(16, true)).toBe(0x4e4f534a);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, header.getUint32(12, true))).trimEnd()) as RawGlb;
}

function resolvedMaterial(document: RawGlb, material: RawMaterial): string {
  const resolved = structuredClone(material);
  for (const owner of [resolved, resolved.pbrMetallicRoughness]) {
    for (const key of Object.keys(owner)) {
      if (!key.endsWith('Texture')) continue;
      const { index, ...reference } = owner[key] as { index: number; texCoord: number };
      const texture = document.textures[index]!;
      owner[key] = { ...reference, name: texture.name, image: document.images[texture.source], sampler: document.samplers[texture.sampler] };
    }
  }
  return canonicalJson(resolved);
}

function nodeMaterial(document: RawGlb, name: string): RawMaterial {
  const node = document.nodes.find((entry) => entry.name === name);
  expect(node?.mesh, `mesh for ${name}`).toBeDefined();
  const primitive = document.meshes[node!.mesh!]!.primitives[0]!;
  return document.materials[primitive.material]!;
}

describe('production material identity', () => {
  it('keeps every material name unambiguous across three variants and nine raw GLBs', async () => {
    const spec = createFamilySpecFromDescription('Material identity regression', 'single-bit-utility-axe');
    const candidate = generateLegacyCandidates(spec)[0]!;
    const variants = ['bound-stone-used', 'forged-iron-used', 'forged-steel-new'];
    const names = new Map<string, string>();
    let glbs = 0;
    let steelAccentBindings = 0;
    for (const variantKey of variants) {
      const selection = productionSelectionForRepresentative('axe', variantKey);
      const materials = await buildProductionMaterials(materialInputsForAsset('axe', selection), candidate.seed);
      for (const level of [0, 1, 2] as const) {
        const lod = await exportGlb(spec, candidate, variantKey, level, 'material-regression', 'unity-hdrp-realtime', 'game-ready',
          resolveLodPolicy('axe', 'unity-hdrp-realtime', 'game-ready'), 'complete', selection, materials);
        const document = rawDocument(lod.buffer);
        glbs += 1;
        for (const material of document.materials) {
          const signature = resolvedMaterial(document, material);
          const previous = names.get(material.name);
          if (previous !== undefined) expect(signature, `${variantKey}/LOD${level}: ${material.name}`).toBe(previous);
          names.set(material.name, signature);
          expect(material.extras.materialRecipeId).toContain(`${variantKey}-complete`);
          expect(materials.some((entry) => entry.record.id === material.extras.materialRecipeId)).toBe(true);
        }
        if (variantKey === 'forged-steel-new' && document.nodes.some((node) => node.name === 'controlled-cutting-bevel')) {
          const head = nodeMaterial(document, 'refined-forged-head');
          const accent = nodeMaterial(document, 'controlled-cutting-bevel');
          expect(head.name).toBe('forged-steel-forged-steel-new-complete');
          expect(accent.name).toBe('forged-steel-forged-steel-new-complete-accent');
          expect(accent.extras.materialRecipeId).toBe(head.extras.materialRecipeId);
          expect(accent.extras.standardTextureBindings).toEqual(head.extras.standardTextureBindings);
          expect(accent.pbrMetallicRoughness.metallicFactor).toBe(.62);
          expect(head.pbrMetallicRoughness.metallicFactor).toBe(.78);
          expect(accent.pbrMetallicRoughness.roughnessFactor).toBe(.28);
          expect(accent.pbrMetallicRoughness.baseColorFactor).not.toEqual(head.pbrMetallicRoughness.baseColorFactor);
          expect(lod.manifest.identity.meshMaterialBindings.find((binding) => binding.meshName === 'controlled-cutting-bevel')?.materialNames)
            .toEqual([accent.name]);
          expect(lod.manifest.identity.exportedMaterialNames).toContain(accent.name);
          steelAccentBindings += 1;
        }
      }
    }
    expect(glbs).toBe(9);
    expect(steelAccentBindings).toBe(2); // Support bevel is present at LOD0/1.
  }, 30_000);

  it('retains frozen v2 exported material names without a production selection', async () => {
    const spec = createFamilySpecFromDescription('Frozen material identity', 'single-bit-utility-axe');
    const candidate = generateLegacyCandidates(spec)[0]!;
    const policy = resolveLegacyLodPolicy('axe', 'unity-hdrp-realtime', 'prototype-ready');
    const lod = await exportGlb(spec, candidate, 'forged-steel-new', 0, 'legacy-material-regression', 'unity-hdrp-realtime', 'prototype-ready', policy);
    const document = rawDocument(lod.buffer);
    expect(legacyGeneratorCapabilityManifest.generatorVersion).toBe('0.2.0');
    expect(lod.manifest.identity.rootMetadata.generatorVersion).toBe('0.2.0');
    expect(nodeMaterial(document, 'refined-forged-head').name).toBe('forged-steel');
    expect(nodeMaterial(document, 'controlled-cutting-bevel').name).toBe('forged-steel');
    expect(document.materials.some((material) => material.name.endsWith('-accent'))).toBe(false);
  });

  it('invalidates native production cache identity for the material naming generation', async () => {
    const spec = createFamilySpecFromDescription('Versioned material identity', 'single-bit-utility-axe');
    const candidate = generateLegacyCandidates(spec)[0]!;
    const { key, keyHash } = await createCandidateCacheKey(spec, candidate,
      { revisionId: 'a'.repeat(64), sourceRootHash: 'b'.repeat(64) },
      [productionSelectionForRepresentative('axe', 'forged-steel-new')], 'unity-hdrp-realtime', 'game-ready', 'package-assembly', 'c'.repeat(64));
    expect(generatorCapabilityManifest.generatorVersion).toBe('0.3.1');
    expect(CURRENT_WORKSPACE_VERSIONS.generator).toBe(generatorCapabilityManifest.generatorVersion);
    expect(key.versions.generator).toBe('0.3.1');
    const oldGeneration = { ...key, versions: { ...key.versions, generator: '0.3.0' } };
    expect(await canonicalJsonSha256(oldGeneration)).not.toBe(keyHash);
  });
});
