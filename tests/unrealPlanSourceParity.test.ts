import { beforeAll, describe, expect, it } from 'vitest';
import buildManifestV2Schema from '../schemas/asset-build-manifest-v2.schema.json';
import buildManifestV3Schema from '../schemas/asset-build-manifest-v3.schema.json';
import unrealPlanSchema from '../schemas/unreal-import-plan-v1.schema.json';
import unrealRequestSchema from '../schemas/unreal-adapter-request-v1.schema.json';
import unrealResultSchema from '../schemas/unreal-adapter-result-v1.schema.json';
import { generateLegacyCandidates } from '../src/core/candidates';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { sha256Hex, stableStringify } from '../src/core/hash';
import { compileProductionBuild } from '../src/core/productionPack';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import {
  createUnrealImportPlan,
  UNREAL_CONTRACT_PACKAGE_PATHS,
  verifyUnrealPlanPackageEntries,
  verifyUnrealPlanSourceParity,
  type UnrealImportPlan
} from '../src/core/unrealImportPlan';
import type { AssetBuildManifestV3 } from '../src/types';

interface TestAccessor { bufferView?: number; byteOffset?: number; componentType?: number }
interface TestBufferView { byteOffset?: number }
interface TestDocument {
  accessors?: TestAccessor[];
  bufferViews?: TestBufferView[];
  meshes?: Array<{ primitives?: Array<{ attributes?: Record<string, number> }> }>;
  nodes?: Array<{ mesh?: number }>;
}

const encode = (value: unknown) => new TextEncoder().encode(stableStringify(value, 2));

let manifest: AssetBuildManifestV3;
let entries: Map<string, Uint8Array>;
let plan: UnrealImportPlan;

function classifyAsProductionWebGlFixture(value: AssetBuildManifestV3): void {
  value.renderEnvironment.provider = 'asset-forge-browser-evidence';
  value.renderEnvironment.runtime = 'Mozilla/5.0 Chrome/128.0.0.0 AssetForgeSourceParityTest';
  value.familyReview.board.providerClassification = 'production-webgl';
  value.familyReview.board.renderEnvironment.provider = 'browser-family-board-webgl';
  value.familyReview.board.renderEnvironment.runtime = value.renderEnvironment.runtime;
}

function addContractEntries(target: Map<string, Uint8Array>): void {
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.manifestV2, encode(buildManifestV2Schema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.manifestV3, encode(buildManifestV3Schema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.plan, encode(unrealPlanSchema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.request, encode(unrealRequestSchema));
  target.set(UNREAL_CONTRACT_PACKAGE_PATHS.result, encode(unrealResultSchema));
}

function changedHash(value: string): string {
  return `${value[0] === '0' ? '1' : '0'}${value.slice(1)}`;
}

async function mutatedPlan(mutate: (value: UnrealImportPlan) => void): Promise<UnrealImportPlan> {
  const changed = structuredClone(plan);
  mutate(changed);
  changed.integrity.planChecksum = '';
  changed.integrity.planChecksum = await sha256Hex(stableStringify(changed));
  return changed;
}

function mutateFirstPosition(buffer: Uint8Array): Uint8Array {
  const source = buffer.slice();
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const jsonLength = view.getUint32(12, true);
  const document = JSON.parse(new TextDecoder().decode(source.subarray(20, 20 + jsonLength)).replaceAll('\0', '').trimEnd()) as TestDocument;
  const binaryHeader = 20 + jsonLength;
  const binaryOffset = binaryHeader + 8;
  const node = document.nodes?.find((candidate) => candidate.mesh !== undefined);
  const primitive = document.meshes?.[node?.mesh ?? -1]?.primitives?.[0];
  const accessor = document.accessors?.[primitive?.attributes?.POSITION ?? -1];
  const bufferView = document.bufferViews?.[accessor?.bufferView ?? -1];
  if (!primitive || !accessor || !bufferView || accessor.componentType !== 5126) throw new Error('Fixture FLOAT POSITION accessor is unavailable.');
  const positionOffset = binaryOffset + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  view.setFloat32(positionOffset, view.getFloat32(positionOffset, true) + 0.125, true);
  return source;
}

beforeAll(async () => {
  const spec = createFamilySpecFromDescription('Unreal package-source parity foundation fixture', 'modular-foundation');
  const selectedCandidate = generateLegacyCandidates(spec, 1, 1)[0]!;
  const provider = new DeterministicTestEvidenceProvider();
  const requests = (['complete', 'construction-frame', 'damaged'] as const).map((state) => ({
    selection: productionSelectionForRepresentative('foundation', 'modular-foundation', state)
  }));
  let result;
  try {
    result = await compileProductionBuild(
      spec,
      selectedCandidate,
      requests,
      'unreal-realtime',
      provider,
      new DeterministicTestFamilyBoardRenderer()
    );
  } finally {
    provider.dispose();
  }
  manifest = structuredClone(result.record.manifest);
  classifyAsProductionWebGlFixture(manifest);
  entries = new Map<string, Uint8Array>();
  for (const material of result.materials) for (const texture of material.textures) entries.set(texture.record.path, texture.bytes);
  for (const variant of result.variants) for (const lod of variant.lods) entries.set(lod.manifest.path, new Uint8Array(lod.buffer));
  entries.set('recipe.json', encode({ spec, selectedCandidate }));
  addContractEntries(entries);
  entries.set('manifest.json', encode(manifest));
  plan = await createUnrealImportPlan(manifest, entries);
}, 120_000);

describe('Unreal import-plan package-source parity', () => {
  it('accepts the untouched canonical plan and exact recipe/package source', async () => {
    await expect(verifyUnrealPlanSourceParity(plan, entries)).resolves.toEqual(plan);
    await expect(verifyUnrealPlanPackageEntries(plan, entries)).resolves.toBeUndefined();
  });

  const semanticMutations: Array<[string, (value: UnrealImportPlan) => void]> = [
    ['socket transform', (value) => { value.assets[0]!.sockets[0]!.transform.locationCm.x += 1; }],
    ['collider dimension', (value) => { value.assets[0]!.colliders[0]!.dimensionsCm.x += 1; }],
    ['collider target part', (value) => {
      const asset = value.assets[0]!;
      const collider = asset.colliders[0]!;
      collider.targetPartName = asset.parts.find((part) => part.name !== collider.targetPartName)!.name;
    }],
    ['LOD screen size', (value) => {
      const lod = value.assets[0]!.lods[1]!;
      lod.screenSize = Number(Math.max(0.000001, lod.screenSize - 0.01).toFixed(6));
    }],
    ['material channel source property', (value) => {
      const channel = value.materials[0]!.channels[0]!;
      channel.sourceMaterialProperty = channel.sourceMaterialProperty === 'normal' ? 'base-color' : 'normal';
    }],
    ['texture package path', (value) => {
      const channels = value.materials.flatMap((material) => material.channels);
      const target = channels[0]!;
      const donor = channels.find((channel) => channel.packagePath !== target.packagePath)!;
      target.packagePath = donor.packagePath;
      target.checksum = donor.checksum;
    }],
    ['omitted asset', (value) => { value.assets.pop(); }],
    ['added asset', (value) => {
      const extra = structuredClone(value.assets[0]!);
      extra.id = `${extra.id}-extra`;
      extra.placementId = `${extra.placementId}_Extra`;
      extra.assemblyRoot.rootId = `${extra.assemblyRoot.rootId}_Extra`;
      extra.assemblyRoot.actorLabel = extra.placementId;
      extra.assemblyRoot.placementTransform.locationCm.x += 500;
      for (const part of extra.parts) {
        part.destination = `${part.destination}_Extra`;
        part.actorLabel = part.relationship === 'root' ? extra.placementId : `${part.actorLabel}_Extra`;
        part.parentActorLabel = part.relationship === 'root' ? null : extra.placementId;
      }
      for (const lod of extra.lods) lod.importDestination = `${lod.importDestination}_Extra`;
      value.assets.push(extra);
    }],
    ['asset state', (value) => {
      const asset = value.assets[0]!;
      const state = asset.assetState === 'damaged' ? 'complete' : 'damaged';
      asset.assetState = state;
      asset.selection.assetState = state;
    }],
    ['part geometry checksum', (value) => {
      const source = value.assets[0]!.parts[0]!.lodSources[0]!;
      source.sourceGeometryChecksum = changedHash(source.sourceGeometryChecksum);
    }],
    ['fallback source LOD pair', (value) => {
      const source = value.assets[0]!.parts[0]!.lodSources[1]!;
      source.sourceLod = source.sourceLod === 0 ? 1 : 0;
      source.fallback = source.sourceLod !== source.level;
    }],
    ['pivot policy', (value) => {
      const asset = value.assets[0]!;
      asset.pivotPolicy = asset.pivotPolicy === 'modular-lower-grid-v1' ? 'placeable-ground-origin-v1' : 'modular-lower-grid-v1';
    }],
    ['mesh/material relationship', (value) => {
      const asset = value.assets[0]!;
      const part = asset.parts[0]!;
      const donor = value.assets.flatMap((candidate) => candidate.parts)
        .flatMap((candidate) => candidate.lodSources[0]!.sourceMaterialBindings)
        .find((binding) => !part.materialInstanceIds.includes(binding.materialName))!;
      part.materialInstanceIds = [donor.materialName];
      part.lodSources[0]!.sourceMaterialBindings = [structuredClone(donor)];
      asset.materialInstanceIds = [...new Set(asset.parts.flatMap((candidate) => candidate.materialInstanceIds))].sort();
    }],
    ['source transform checksum', (value) => {
      const part = value.assets[0]!.parts[0]!;
      const checksum = changedHash(part.transformChecksum);
      part.transformChecksum = checksum;
      part.lodSources[0]!.sourceTransformChecksum = checksum;
    }],
    ['source bounds', (value) => {
      const part = value.assets[0]!.parts[0]!;
      part.sourceLocalBounds.maximum.x += 0.001;
      part.lodSources[0]!.sourceLocalBounds.maximum.x += 0.001;
    }]
  ];

  it.each(semanticMutations)('rejects recomputed-checksum semantic drift: %s', async (_label, mutate) => {
    const changed = await mutatedPlan(mutate);
    await expect(verifyUnrealPlanSourceParity(changed, entries)).rejects.toMatchObject({
      code: expect.stringMatching(/^(?:PLAN_SOURCE_MISMATCH|INVALID_SOURCE_INVENTORY_RELATIONSHIP|INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP)$/)
    });
  });

  const inventoryMutations: Array<[string, (value: UnrealImportPlan) => void]> = [
    ['removed mesh', (value) => {
      const inventory = value.assets.flatMap((asset) => asset.lods).find((lod) => lod.importedSourceInventory.meshes.length > 1)!.importedSourceInventory;
      inventory.meshes.pop();
    }],
    ['added mesh', (value) => {
      const inventory = value.assets[0]!.lods[0]!.importedSourceInventory;
      const extra = structuredClone(inventory.meshes[0]!);
      extra.sourceNodeIndex = Math.max(...inventory.meshes.map((mesh) => mesh.sourceNodeIndex)) + 1;
      extra.sourceMeshIndex = Math.max(...inventory.meshes.map((mesh) => mesh.sourceMeshIndex)) + 1;
      extra.assetName = `${extra.assetName}_extra`;
      inventory.meshes.push(extra);
    }],
    ['removed material', (value) => {
      const inventory = value.assets.flatMap((asset) => asset.lods).find((lod) => lod.importedSourceInventory.materials.length > 1)!.importedSourceInventory;
      inventory.materials.pop();
    }],
    ['added material', (value) => {
      const inventory = value.assets[0]!.lods[0]!.importedSourceInventory;
      const extra = structuredClone(inventory.materials[0]!);
      extra.gltfMaterialIndex = inventory.materials.length;
      extra.materialName = `${extra.materialName}_extra`;
      extra.assetName = `${extra.assetName}_extra`;
      inventory.materials.push(extra);
    }],
    ['removed texture candidate group', (value) => {
      const inventory = value.assets.flatMap((asset) => asset.lods).find((lod) => lod.importedSourceInventory.textureCandidateGroups.length > 1)!.importedSourceInventory;
      inventory.textureCandidateGroups.pop();
    }],
    ['added texture candidate group', (value) => {
      const inventory = value.assets[0]!.lods[0]!.importedSourceInventory;
      const extra = structuredClone(inventory.textureCandidateGroups[0]!);
      extra.imageIndex = Math.max(...inventory.textureCandidateGroups.map((group) => group.imageIndex)) + 1;
      extra.textureIndex = Math.max(...inventory.textureCandidateGroups.map((group) => group.textureIndex)) + 1;
      inventory.textureCandidateGroups.push(extra);
    }]
  ];

  it.each(inventoryMutations)('rejects recomputed-checksum imported-source inventory drift: %s', async (_label, mutate) => {
    const changed = await mutatedPlan(mutate);
    await expect(verifyUnrealPlanSourceParity(changed, entries)).rejects.toBeInstanceOf(Error);
  });

  it('rejects a same-triangle POSITION change at the package checksum boundary', async () => {
    const source = plan.assets[0]!.lods[0]!;
    const changedEntries = new Map(entries);
    changedEntries.set(source.packagePath, mutateFirstPosition(entries.get(source.packagePath)!));
    await expect(verifyUnrealPlanPackageEntries(plan, changedEntries)).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  it('detects same-triangle POSITION drift through the canonical GLB audit after transport checksums are updated', async () => {
    const source = plan.assets[0]!.lods[0]!;
    const changedEntries = new Map(entries);
    const changedGlb = mutateFirstPosition(entries.get(source.packagePath)!);
    const changedGlbChecksum = await sha256Hex(changedGlb);
    changedEntries.set(source.packagePath, changedGlb);

    const changedManifest = structuredClone(manifest);
    const manifestLod = changedManifest.variants.flatMap((variant) => variant.lods).find((lod) => lod.path === source.packagePath)!;
    manifestLod.checksum = changedGlbChecksum;
    const manifestBytes = encode(changedManifest);
    const manifestChecksum = await sha256Hex(manifestBytes);
    changedEntries.set('manifest.json', manifestBytes);

    const checksumAlignedPlan = await mutatedPlan((value) => {
      value.source.manifestChecksum = manifestChecksum;
      value.packageEntries.find((entry) => entry.path === 'manifest.json')!.checksum = manifestChecksum;
      value.packageEntries.find((entry) => entry.path === source.packagePath)!.checksum = changedGlbChecksum;
      value.assets.flatMap((asset) => asset.lods).find((lod) => lod.packagePath === source.packagePath)!.checksum = changedGlbChecksum;
    });
    await expect(verifyUnrealPlanPackageEntries(checksumAlignedPlan, changedEntries)).rejects.toMatchObject({ code: 'GLB_SOURCE_IDENTITY_MISMATCH' });
  });
});
