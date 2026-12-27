import { describe, expect, it } from 'vitest';
import type { ExportedGlbMaterialAudit } from '../src/core/glbAudit';
import { deriveUnrealImportedMaterialAssetNames } from '../src/core/unrealImportPlan';

function material(gltfMaterialIndex: number, materialName: string): ExportedGlbMaterialAudit {
  return { gltfMaterialIndex, materialName, materialRecipeId: `recipe-${gltfMaterialIndex}` };
}

describe('Unreal imported-source inventory naming', () => {
  it('uses Unreal numeric suffixes without separators for case-insensitive duplicate material names', () => {
    expect(deriveUnrealImportedMaterialAssetNames([
      material(0, 'base'),
      material(1, 'BASE'),
      material(2, 'Base')
    ])).toEqual(['base', 'BASE1', 'Base2']);
  });

  it('skips a suffixed material asset name that an earlier GLTF material already occupied', () => {
    expect(deriveUnrealImportedMaterialAssetNames([
      material(0, 'base'),
      material(1, 'base2'),
      material(2, 'BASE'),
      material(3, 'Base')
    ])).toEqual(['base', 'base2', 'BASE1', 'Base3']);
  });
});
