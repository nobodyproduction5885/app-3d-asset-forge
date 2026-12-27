import type {
  FamilyBoardManifest,
  FamilyBoardRenderRequest,
  FamilyBoardRenderResult,
  FamilyBoardRenderer,
  ProductionAssetState,
  RenderEnvironment,
  ResolvedFamilyBoardProfile,
  ResolvedRenderProfile
} from '../types';
import { createPerceptualSignature, createRenderEnvironmentFingerprint, decodePngRgbaPortable } from './evidence';
import { inspectExportedGlb } from './glbAudit';
import { sha256Hex, stableStringify } from './hash';
import { encodeRgbaPng } from './materialPipeline';

export const FAMILY_BOARD_SCHEMA_VERSION = '1.0' as const;
export const FAMILY_BOARD_PROFILE_VERSION = '1.0.0' as const;

export function resolveFamilyBoardProfile(profile: ResolvedRenderProfile): ResolvedFamilyBoardProfile {
  return {
    schemaVersion: FAMILY_BOARD_SCHEMA_VERSION,
    profileVersion: FAMILY_BOARD_PROFILE_VERSION,
    projection: profile.projection,
    cameraDirection: profile.cameras.perspective.position,
    worldScale: 1,
    objectOriginRule: 'production-pivot',
    lightingSetup: 'asset-forge-family-board-three-point-v1',
    lights: structuredClone(profile.lights),
    background: profile.background,
    exposure: profile.exposure,
    toneMapping: profile.toneMapping,
    outputColorSpace: profile.outputColorSpace,
    panel: { width: 320, height: 320, gap: 0 },
    lodLevel: 0
  };
}

export async function familyBoardInputFingerprint<Selection>(request: FamilyBoardRenderRequest<Selection>): Promise<string> {
  return sha256Hex(stableStringify({
    familyId: request.familyId,
    candidateId: request.candidateId,
    variants: request.variants.map(({ variantKey, selection, lod0Path, lod0Checksum, materialIds, materialRecords }) => ({
      variantKey,
      selection,
      lod0Path,
      lod0Checksum,
      materialIds,
      materialRecords
    })),
    renderProfile: request.renderProfile
  }));
}

export async function assertFamilyBoardResult<Selection extends { assetState: ProductionAssetState }, Version extends string = '1.0'>(request: FamilyBoardRenderRequest<Selection>, result: FamilyBoardRenderResult<Selection, Version>, schemaVersion: Version = FAMILY_BOARD_SCHEMA_VERSION as Version): Promise<void> {
  const decoded = await decodePngRgbaPortable(result.bytes);
  const expectedInputFingerprint = await familyBoardInputFingerprint(request);
  const expectedPngChecksum = await sha256Hex(result.bytes);
  const expectedPixelSignature = await createPerceptualSignature(decoded.pixels, decoded.width, decoded.height, 0);
  const expectedEnvironmentFingerprint = await createRenderEnvironmentFingerprint(result.environment);
  const manifest = result.manifest;
  if (manifest.schemaVersion !== schemaVersion || manifest.profileVersion !== FAMILY_BOARD_PROFILE_VERSION
    || manifest.inputFingerprint !== expectedInputFingerprint || manifest.finalPngChecksum !== expectedPngChecksum
    || manifest.width !== decoded.width || manifest.height !== decoded.height
    || stableStringify(manifest.decodedPixelSignature) !== stableStringify(expectedPixelSignature)
    || stableStringify(manifest.renderEnvironment) !== stableStringify(result.environment)
    || stableStringify(manifest.renderEnvironmentFingerprint) !== stableStringify(expectedEnvironmentFingerprint)) {
    throw new Error('Family-board final PNG, environment, or input identity differs from decoded final bytes.');
  }
  if (manifest.commonWorldScale !== 1 || manifest.objectOriginRule !== 'production-pivot' || manifest.lodLevel !== 0
    || manifest.panels.length !== request.variants.length || manifest.width !== request.variants.length * request.renderProfile.panel.width
    || manifest.height !== request.renderProfile.panel.height) throw new Error('Family-board synchronized presentation contract differs from the request.');
  for (const [index, panel] of manifest.panels.entries()) {
    const source = request.variants[index]!;
    if (panel.variantKey !== source.variantKey || panel.assetState !== source.selection.assetState
      || panel.viewport.x !== index * request.renderProfile.panel.width || panel.viewport.y !== 0
      || panel.viewport.width !== request.renderProfile.panel.width || panel.viewport.height !== request.renderProfile.panel.height
      || panel.sourceGlbPath !== source.lod0Path || panel.sourceGlbChecksum !== source.lod0Checksum
      || stableStringify(panel.sourceSelection) !== stableStringify(source.selection)
      || stableStringify(panel.sourceMaterialRecords) !== stableStringify(source.materialRecords)
      || panel.panelPixels !== panel.viewport.width * panel.viewport.height
      || panel.silhouettePixels < 1 || panel.silhouettePixels > panel.panelPixels
      || panel.silhouetteOccupancy !== Number((panel.silhouettePixels / panel.panelPixels).toFixed(6))) {
      throw new Error(`Family-board panel ${index} differs from its final LOD0 source identity.`);
    }
  }
}

/** Explicit Node/Vitest provider. It is never selected by product runtime. */
export class DeterministicTestFamilyBoardRenderer implements FamilyBoardRenderer {
  readonly providerClassification = 'deterministic-test-provider' as const;
  private disposed = false;

  async render(request: FamilyBoardRenderRequest): Promise<FamilyBoardRenderResult> {
    if (this.disposed) throw new Error('Deterministic test family-board provider is disposed.');
    if (request.variants.length === 0) throw new Error('Family-board render requires at least one final LOD0 GLB.');
    const audits = await Promise.all(request.variants.map((variant) => inspectExportedGlb(variant.lod0)));
    const envelope = {
      width: Math.max(...audits.map((audit) => audit.metrics.bounds.width)),
      height: Math.max(...audits.map((audit) => audit.metrics.bounds.height)),
      depth: Math.max(...audits.map((audit) => audit.metrics.bounds.depth))
    };
    const panelWidth = request.renderProfile.panel.width;
    const height = request.renderProfile.panel.height;
    const width = panelWidth * request.variants.length;
    const pixels = new Uint8Array(width * height * 4);
    const background = [11, 15, 18, 255] as const;
    for (let offset = 0; offset < pixels.length; offset += 4) pixels.set(background, offset);
    const panels: FamilyBoardManifest['panels'] = [];
    for (const [index, audit] of audits.entries()) {
      const projectedWidth = Math.max(4, Math.round(230 * audit.metrics.bounds.width / envelope.width));
      const projectedHeight = Math.max(4, Math.round(230 * audit.metrics.bounds.height / envelope.height));
      const centerX = index * panelWidth + panelWidth / 2;
      const centerY = height / 2;
      let silhouettePixels = 0;
      const shade = 96 + (parseInt(request.variants[index]!.lod0Checksum.slice(0, 2), 16) % 96);
      for (let y = 0; y < height; y += 1) for (let x = index * panelWidth; x < (index + 1) * panelWidth; x += 1) {
        const normalizedX = (x - centerX) / (projectedWidth / 2);
        const normalizedY = (y - centerY) / (projectedHeight / 2);
        if (normalizedX * normalizedX + normalizedY * normalizedY <= 1) {
          const offset = (y * width + x) * 4;
          pixels[offset] = shade;
          pixels[offset + 1] = Math.min(255, shade + 28);
          pixels[offset + 2] = Math.min(255, shade + 46);
          pixels[offset + 3] = 255;
          silhouettePixels += 1;
        }
      }
      const source = request.variants[index]!;
      panels.push({
        variantKey: source.variantKey,
        assetState: source.selection.assetState,
        viewport: { x: index * panelWidth, y: 0, width: 320, height: 320 },
        sourceGlbPath: source.lod0Path,
        sourceGlbChecksum: source.lod0Checksum,
        sourceSelection: structuredClone(source.selection),
        sourceMaterialRecords: structuredClone(source.materialRecords),
        silhouettePixels,
        panelPixels: panelWidth * height,
        silhouetteOccupancy: Number((silhouettePixels / (panelWidth * height)).toFixed(6))
      });
    }
    const bytes = await encodeRgbaPng(pixels, width, height);
    const environment: RenderEnvironment = {
      provider: 'deterministic-test-family-board', providerVersion: '1.0.0', renderer: 'software-fixture', rendererVersion: '1.0.0',
      runtime: 'node-vitest', platform: 'test-only', gpuVendor: 'none', gpuRenderer: 'none', webglVersion: 'not-used-test-provider',
      colorSpace: 'srgb', pixelRatio: 1, width, height, renderProfileId: 'asset-forge-family-board', renderProfileVersion: FAMILY_BOARD_PROFILE_VERSION,
      presentationVersion: '1.0.0', deterministicClass: 'tolerance-deterministic', perceptualTolerance: 0
    };
    const decoded = await decodePngRgbaPortable(bytes);
    const direction = request.renderProfile.cameraDirection;
    const directionLength = Math.hypot(...direction);
    const distance = Number((Math.hypot(envelope.width, envelope.height, envelope.depth) * 2.45).toFixed(6));
    const environmentFingerprint = await createRenderEnvironmentFingerprint(environment);
    const manifest: FamilyBoardManifest = {
      schemaVersion: FAMILY_BOARD_SCHEMA_VERSION,
      profileVersion: FAMILY_BOARD_PROFILE_VERSION,
      providerClassification: this.providerClassification,
      inputFingerprint: await familyBoardInputFingerprint(request),
      finalPngChecksum: await sha256Hex(bytes),
      decodedPixelSignature: await createPerceptualSignature(decoded.pixels, width, height, 0),
      width,
      height,
      renderEnvironment: environment,
      renderEnvironmentFingerprint: environmentFingerprint,
      commonCamera: {
        projection: 'perspective', fieldOfView: request.renderProfile.projection.fieldOfView, near: request.renderProfile.projection.near, far: request.renderProfile.projection.far,
        distance,
        position: direction.map((component) => Number((component / directionLength * distance).toFixed(6))) as [number, number, number],
        target: [0, 0, 0]
      },
      commonWorldScale: 1,
      objectOriginRule: 'production-pivot',
      lightingSetup: request.renderProfile.lightingSetup,
      background: request.renderProfile.background,
      exposure: request.renderProfile.exposure,
      toneMapping: request.renderProfile.toneMapping,
      outputColorSpace: request.renderProfile.outputColorSpace,
      lodLevel: 0,
      comparisonEnvelope: envelope,
      panels
    };
    const result = { bytes, environment, manifest };
    await assertFamilyBoardResult(request, result);
    return result;
  }

  dispose(): void { this.disposed = true; }
}
