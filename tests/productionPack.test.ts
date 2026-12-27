import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { generateLegacyCandidates } from '../src/core/candidates';
import { createAssetObject, collectGeometryMetrics, disposeAssetObject } from '../src/core/geometry';
import { decodePngRgbaPortable } from '../src/core/evidence';
import { getGeneratorCapability, resolveGeneratorQualityCompatibility } from '../src/core/generators';
import { inspectExportedGlb } from '../src/core/glbAudit';
import { sha256Hex } from '../src/core/hash';
import { buildProductionMaterials, assertProductionMaterialIntegrity, materialInputsForAsset } from '../src/core/materialPipeline';
import { assertProductionBuildIntegrity, assertProductionForgePackageBytes, compileProductionBuild, createProductionForgePackage, requiresExecutableUnrealImportPlan } from '../src/core/productionPack';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import type { ProductionAssetState } from '../src/types';

describe('realtime production contracts', () => {
  it('promotes only the proven capabilities to game-ready', () => {
    for (const archetype of ['axe', 'foundation', 'wall', 'beacon']) {
      expect(getGeneratorCapability(archetype)).toMatchObject({ stage: 'realtime-production', supportedQualityCeiling: 'game-ready' });
      expect(resolveGeneratorQualityCompatibility(archetype, 'game-ready').supported).toBe(true);
    }
    for (const archetype of ['sword', 'shield', 'cannon', 'crate']) {
      expect(getGeneratorCapability(archetype)).toMatchObject({ stage: 'procedural-baseline', supportedQualityCeiling: 'prototype-ready' });
      expect(resolveGeneratorQualityCompatibility(archetype, 'game-ready').supported).toBe(false);
    }
    for (const archetype of ['humanoid', 'canid', 'sloop']) expect(getGeneratorCapability(archetype)?.supportedQualityCeiling).toBe('draft');
  });

  it('builds deterministic texture pixels and rejects final-byte and metadata tampering', async () => {
    const axeSelection = productionSelectionForRepresentative('axe', 'bound-stone-used');
    const beaconSelection = productionSelectionForRepresentative('beacon', 'signal-beacon');
    const inputs = [...materialInputsForAsset('axe', axeSelection), ...materialInputsForAsset('beacon', beaconSelection).filter((entry) => entry.baseMaterialRecipe === 'beacon-core')];
    const first = await buildProductionMaterials(inputs, 48291, 32);
    const second = await buildProductionMaterials([...inputs].reverse(), 48291, 32);
    expect(first.map((material) => material.record)).toEqual(second.map((material) => material.record));
    expect(first.flatMap((material) => material.textures.map((texture) => texture.bytes))).toEqual(second.flatMap((material) => material.textures.map((texture) => texture.bytes)));
    expect(first.find((material) => material.record.baseMaterialRecipe === 'beacon-core')?.record.channels.map((channel) => channel.channel)).toContain('emissive');
    const changedBytes = structuredClone(first);
    changedBytes[0]!.textures[0]!.bytes[20] ^= 1;
    await expect(assertProductionMaterialIntegrity(changedBytes)).rejects.toThrow(/Texture bytes changed|Invalid PNG/);
    const wrongColorSpace = structuredClone(first);
    wrongColorSpace[0]!.textures.find((texture) => texture.record.channel === 'normal')!.record.colorSpace = 'srgb';
    await expect(assertProductionMaterialIntegrity(wrongColorSpace)).rejects.toThrow(/color space/);
    const foreignRecord = structuredClone(first);
    foreignRecord[0]!.textures[0]!.record.materialId = 'forged-steel';
    await expect(assertProductionMaterialIntegrity(foreignRecord)).rejects.toThrow(/Foreign material record/);

    for (const [sourceChannel, targetChannel] of [['normal', 'base-color'], ['base-color', 'normal']] as const) {
      const masquerade = structuredClone(first);
      const material = masquerade.find((entry) => entry.record.baseMaterialRecipe === 'hardwood')!;
      const source = material.textures.find((texture) => texture.record.channel === sourceChannel)!;
      const target = material.textures.find((texture) => texture.record.channel === targetChannel)!;
      target.bytes = source.bytes.slice();
      target.record.checksum = await sha256Hex(target.bytes);
      target.record.pixelChecksum = await sha256Hex((await decodePngRgbaPortable(target.bytes)).pixels);
      await expect(assertProductionMaterialIntegrity(masquerade)).rejects.toThrow(/masquerades|plausible tangent-space|color/i);
    }
  });

  it('generates construction-specific axe topology with stable production attachment identity', () => {
    const spec = createFamilySpecFromDescription('Grounded axe family with condition and PBR production evidence', 'single-bit-utility-axe');
    const candidate = generateLegacyCandidates(spec)[0]!;
    const objects = spec.generation.representativeVariants.map((variant) => createAssetObject(spec, candidate, variant));
    try {
      const names = objects.map((object) => object.children.map((child) => child.name));
      expect(names[0]).toContain('knapped-stone-head');
      expect(names[0].some((name) => name.startsWith('physical-binding-'))).toBe(true);
      expect(names[0]).not.toContain('forged-eye-socket');
      expect(names[1]).toContain('rough-forged-head');
      expect(names[1]).toContain('forged-eye-socket');
      expect(names[1].some((name) => name.startsWith('physical-binding-'))).toBe(false);
      expect(names[2]).toContain('refined-forged-head');
      const sockets = objects.map((object) => ['socket_grip-primary', 'socket_impact-edge'].map((name) => object.getObjectByName(name)!.position.toArray()));
      expect(sockets[1]).toEqual(sockets[0]);
      expect(sockets[2]).toEqual(sockets[0]);
      for (const object of objects) {
        expect(object.userData.pivotPolicy).toBe('handheld-grip-origin-v1');
        expect(collectGeometryMetrics(object)).toMatchObject({ colliderCount: 2, tangentCoverage: 1, uvCoverage: 1, nonFiniteTangents: 0, invalidTangentHandedness: 0 });
      }
    } finally {
      objects.forEach(disposeAssetObject);
    }
  });

  it('keeps modular pivots, sockets, footprints, and collider recipes stable across bounded states', () => {
    for (const templateId of ['modular-foundation', 'modular-wall'] as const) {
      const spec = createFamilySpecFromDescription(`Grounded ${templateId} production family`, templateId);
      if (templateId === 'modular-wall') spec.generation.representativeVariants = ['straight', 'supported-wall', 'corner-assembly'];
      const candidate = generateLegacyCandidates(spec)[0]!;
      const states: ProductionAssetState[] = ['complete', 'construction-frame', 'damaged'];
      const objects = states.map((state) => createAssetObject(spec, candidate, spec.generation.representativeVariants[0], 0, undefined, state));
      try {
        expect(objects.map((object) => object.userData.pivotPolicy)).toEqual(Array(3).fill('modular-lower-grid-v1'));
        expect(objects.map((object) => object.children.filter((child) => child.userData.collider).map((child) => ({ name: child.name, position: child.position.toArray(), size: child.userData.size })))).toEqual(Array(3).fill(objects[0]!.children.filter((child) => child.userData.collider).map((child) => ({ name: child.name, position: child.position.toArray(), size: child.userData.size }))));
        expect(objects.map((object) => new Set(object.children.filter((child) => child.userData.socket).map((child) => child.name)))).toEqual(Array(3).fill(new Set(objects[0]!.children.filter((child) => child.userData.socket).map((child) => child.name))));
      } finally {
        objects.forEach(disposeAssetObject);
      }
    }
    const wall = createFamilySpecFromDescription('Modular production wall', 'modular-wall');
    wall.generation.representativeVariants = ['straight', 'supported-wall', 'corner-assembly'];
    const candidate = generateLegacyCandidates(wall)[0]!;
    const supported = createAssetObject(wall, candidate, 'supported-wall');
    const corner = createAssetObject(wall, candidate, 'corner-assembly');
    try {
      expect(supported.children.some((child) => child.name.startsWith('ground-support-'))).toBe(true);
      expect(corner.getObjectByName('socket_snap-corner-return')).toBeTruthy();
      expect(corner.getObjectByName('corner-return-post')).toBeTruthy();
    } finally {
      disposeAssetObject(supported);
      disposeAssetObject(corner);
    }
  });

  it('compiles and packages an AssetBuildManifest v3 axe family from final GLB and texture bytes', async () => {
    const spec = createFamilySpecFromDescription('Grounded axe family with condition and PBR production evidence', 'single-bit-utility-axe');
    const candidate = generateLegacyCandidates(spec)[0]!;
    const provider = new DeterministicTestEvidenceProvider();
    const result = await compileProductionBuild(
      spec,
      candidate,
      spec.generation.representativeVariants.map((variant) => ({ selection: productionSelectionForRepresentative('axe', variant) })),
      'unity-hdrp-realtime',
      provider,
      new DeterministicTestFamilyBoardRenderer()
    );
    const repeatedResult = await compileProductionBuild(
      spec,
      candidate,
      spec.generation.representativeVariants.map((variant) => ({ selection: productionSelectionForRepresentative('axe', variant) })),
      'unity-hdrp-realtime',
      provider,
      new DeterministicTestFamilyBoardRenderer()
    );
    expect(repeatedResult.record).toEqual(result.record);
    expect(repeatedResult.materials).toEqual(result.materials);
    expect(repeatedResult.familyBoard).toEqual(result.familyBoard);
    expect(repeatedResult.variants.flatMap((variant) => variant.evidence.map((evidence) => evidence.bytes)))
      .toEqual(result.variants.flatMap((variant) => variant.evidence.map((evidence) => evidence.bytes)));
    expect(repeatedResult.variants.flatMap((variant) => variant.lods.map((lod) => new Uint8Array(lod.buffer))))
      .toEqual(result.variants.flatMap((variant) => variant.lods.map((lod) => new Uint8Array(lod.buffer))));
    expect(result.record.manifest).toMatchObject({ schemaVersion: '3.0', generatorStage: 'realtime-production', supportedQualityCeiling: 'game-ready', humanArtApproval: 'pending-human-review', nativeEngineAcceptance: 'pending', projectAcceptance: 'pending' });
    const productionEvidenceManifest = structuredClone(result.record.manifest);
    productionEvidenceManifest.renderEnvironment.provider = 'asset-forge-browser-evidence';
    productionEvidenceManifest.renderEnvironment.runtime = 'Tauri WebView2 Chromium';
    productionEvidenceManifest.familyReview.board.providerClassification = 'production-webgl';
    productionEvidenceManifest.familyReview.board.renderEnvironment.provider = 'browser-family-board-webgl';
    expect(requiresExecutableUnrealImportPlan(productionEvidenceManifest)).toBe(false);
    productionEvidenceManifest.targetProfile = 'unreal-realtime';
    expect(requiresExecutableUnrealImportPlan(productionEvidenceManifest)).toBe(true);
    expect(result.record.manifest.variants).toHaveLength(3);
    for (const variant of result.variants) {
      expect(variant.manifest.lods.map((lod) => lod.path)).toEqual([0, 1, 2].map((lod) => `models/${variant.manifest.variantKey}/complete/lod${lod}.glb`));
      const audit = await inspectExportedGlb(variant.lods[0].buffer);
      expect(audit.assetState).toBe('complete');
      expect(audit.metrics).toMatchObject({ tangentCoverage: 1, uvCoverage: 1, nonFiniteTangents: 0, invalidTangentHandedness: 0 });
      expect(audit.materialTextureBindings.length).toBeGreaterThan(0);
      expect(audit.identity.colliders.every((collider) => collider.lodIndependent)).toBe(true);
    }
    const packageBlob = await createProductionForgePackage(spec, candidate, result);
    const repeatedPackageBlob = await createProductionForgePackage(spec, candidate, repeatedResult);
    const packageBytes = await packageBlob.arrayBuffer();
    const repeatedPackageBytes = await repeatedPackageBlob.arrayBuffer();
    expect(await sha256Hex(new Uint8Array(packageBytes))).toBe(await sha256Hex(new Uint8Array(repeatedPackageBytes)));
    expect(new Uint8Array(packageBytes)).toEqual(new Uint8Array(repeatedPackageBytes));
    await expect(assertProductionForgePackageBytes(packageBytes, spec, candidate, result)).resolves.toBeUndefined();
    const zip = await JSZip.loadAsync(packageBytes);
    const paths = Object.keys(zip.files);
    expect(paths).toContain('manifest.json');
    expect(paths).toContain('family-review.json');
    expect(paths).toContain('evidence/family-board.png');
    expect(paths).toContain(result.materials.find((material) => material.record.baseMaterialRecipe === 'hardwood')!.textures.find((texture) => texture.record.channel === 'normal')!.record.path);
    expect(paths).toContain('adapters/unity/material-packing.json');
    expect(paths).toContain('adapters/unreal/material-packing.json');
    zip.file('unexpected.bin', Uint8Array.of(1, 2, 3));
    const extraFileBytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE', platform: 'DOS' });
    await expect(assertProductionForgePackageBytes(extraFileBytes, spec, candidate, result)).rejects.toThrow(/inventory/);
    zip.remove('unexpected.bin');
    zip.file('manifest.json', '{}');
    const changedManifestBytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE', platform: 'DOS' });
    await expect(assertProductionForgePackageBytes(changedManifestBytes, spec, candidate, result)).rejects.toThrow(/bytes differ/);
    const traversalZip = await JSZip.loadAsync(packageBytes);
    traversalZip.file('../escape.txt', 'blocked');
    const traversalBytes = await traversalZip.generateAsync({ type: 'arraybuffer', compression: 'STORE', platform: 'DOS' });
    await expect(assertProductionForgePackageBytes(traversalBytes, spec, candidate, result)).rejects.toThrow(/unsafe|inventory/);

    const overclaimed = structuredClone(result);
    overclaimed.record.manifest.quality = 'project-ready';
    await expect(assertProductionBuildIntegrity(spec, candidate, overclaimed)).rejects.toThrow(/schema|policy|stage|ceiling/i);
    const gameIdentityLeak = structuredClone(result) as typeof result & { record: typeof result.record & { manifest: typeof result.record.manifest & { tier?: string } } };
    gameIdentityLeak.record.manifest.tier = 'legendary';
    await expect(assertProductionBuildIntegrity(spec, candidate, gameIdentityLeak)).rejects.toThrow(/schema/i);
    const swappedLod = structuredClone(result);
    swappedLod.variants[0]!.lods[0]!.buffer = result.variants[0]!.lods[1]!.buffer.slice(0);
    await expect(assertProductionBuildIntegrity(spec, candidate, swappedLod)).rejects.toThrow(/GLB bytes changed|family-review identity differs/i);
    const movedSocket = structuredClone(result);
    const movedManifestSocket = movedSocket.record.manifest.variants[0]!.lods[0]!.identity.sockets[0]!;
    movedManifestSocket.transform.position.x += 0.1;
    const movedCompiledSocket = movedSocket.variants[0]!.lods[0]!.manifest.identity.sockets[0]!;
    if (movedCompiledSocket !== movedManifestSocket) movedCompiledSocket.transform.position.x += 0.1;
    await expect(assertProductionBuildIntegrity(spec, candidate, movedSocket)).rejects.toThrow(/identity|differs/i);
    const missingChannel = structuredClone(result);
    missingChannel.materials[0]!.textures.pop();
    await expect(assertProductionBuildIntegrity(spec, candidate, missingChannel)).rejects.toThrow(/channel count|recipes differ/i);
    provider.dispose();
  }, 60_000);

  it('rejects game-ready production claims from an unpromoted generator', async () => {
    const spec = createFamilySpecFromDescription('Grounded production crate', 'storage-crate');
    const candidate = generateLegacyCandidates(spec)[0]!;
    const provider = new DeterministicTestEvidenceProvider();
    await expect(compileProductionBuild(spec, candidate, [{ selection: { configuration: 'signal-beacon', assetState: 'complete' } }], 'unity-hdrp-realtime', provider, new DeterministicTestFamilyBoardRenderer())).rejects.toThrow(/not a proven realtime-production capability|configuration axis|unsupported crate/);
    provider.dispose();
  });
});
