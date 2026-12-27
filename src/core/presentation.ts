import type { LodLevel, ResolvedRenderProfile } from '../types';

export const PRESENTATION_VERSION = '2.0.0';
export const RENDER_PROFILE_ID = 'asset-forge-canonical-review';
export const RENDER_PROFILE_VERSION = '2.0.0';
export const EVIDENCE_SIGNATURE_ALGORITHM = 'normalized-rgba-sha256' as const;
export const EVIDENCE_SIGNATURE_VERSION = '1.0.0';

export type PresentationView = 'thumbnail' | 'front' | 'side' | 'perspective' | 'wireframe';

const cameraPositions: Record<PresentationView, [number, number, number]> = {
  thumbnail: [0.82, 0.52, 0.98],
  front: [0, 0.08, 1.35],
  side: [1.35, 0.08, 0],
  perspective: [0.82, 0.52, 0.98],
  wireframe: [0.82, 0.52, 0.98]
};

function archetypeOrientation(archetype: string): { x: number; y: number; z: number } {
  if (archetype === 'foundation') return { x: 0, y: Math.PI / 4, z: 0 };
  if (archetype === 'wall') return { x: 0, y: -Math.PI / 12, z: 0 };
  if (archetype === 'sloop') return { x: 0, y: Math.PI / 8, z: 0 };
  return { x: 0, y: 0, z: 0 };
}

export function resolveRenderProfile(archetype: string): ResolvedRenderProfile {
  const cameras = Object.fromEntries(Object.entries(cameraPositions).map(([view, position]) => [
    view,
    { position, target: [0, 0, 0] as [number, number, number] }
  ])) as ResolvedRenderProfile['cameras'];
  const frameCount = 8;
  return {
    schemaVersion: '1.0',
    profileId: RENDER_PROFILE_ID,
    profileVersion: RENDER_PROFILE_VERSION,
    presentationVersion: PRESENTATION_VERSION,
    projection: { type: 'perspective', fieldOfView: 38, near: 0.01, far: 1000 },
    cameras,
    framing: { paddingMultiplier: 2.45, archetypeOrientation: archetypeOrientation(archetype) },
    background: '#0b0f12',
    lights: [
      { type: 'hemisphere', color: '#dce9ef', groundColor: '#20252a', intensity: 1.45 },
      { type: 'directional', color: '#ffffff', intensity: 2.9, position: [3.2, 5.5, 4.2] },
      { type: 'directional', color: '#ff8b2a', intensity: 1.35, position: [-3, 2.5, -3.5] },
      { type: 'directional', color: '#72a6c0', intensity: 0.85, position: [2, -1, -4] }
    ],
    toneMapping: 'aces-filmic',
    exposure: 1,
    outputColorSpace: 'srgb',
    shadowPolicy: 'disabled',
    dimensions: {
      standard: { width: 640, height: 640 },
      thumbnail: { width: 384, height: 384 },
      lodComparison: { width: 1200, height: 480 }
    },
    pixelRatio: 1,
    wireframeBehavior: 'material-wireframe',
    turntable: {
      frameCount,
      anglesRadians: Array.from({ length: frameCount }, (_, frame) => Number((frame / frameCount * Math.PI * 2).toFixed(12)))
    },
    lodComparison: {
      layout: 'horizontal',
      spacingRule: 'adjacent-bounds-plus-padding',
      paddingMultiplier: 0.35
    },
    perceptualTolerance: 0.015
  };
}

const defaultProfile = resolveRenderProfile('axe');

export const presentationDefinitions = Object.fromEntries(
  (Object.keys(cameraPositions) as PresentationView[]).map((view) => [view, {
    view,
    camera: defaultProfile.cameras[view].position,
    target: defaultProfile.cameras[view].target,
    background: defaultProfile.background,
    wireframe: view === 'wireframe'
  }])
) as Record<PresentationView, {
  view: PresentationView;
  camera: [number, number, number];
  target: [number, number, number];
  background: string;
  wireframe: boolean;
}>;

export const canonicalEvidenceSettings = {
  width: defaultProfile.dimensions.standard.width,
  height: defaultProfile.dimensions.standard.height,
  thumbnailWidth: defaultProfile.dimensions.thumbnail.width,
  thumbnailHeight: defaultProfile.dimensions.thumbnail.height,
  comparisonWidth: defaultProfile.dimensions.lodComparison.width,
  comparisonHeight: defaultProfile.dimensions.lodComparison.height,
  turntableFrames: defaultProfile.turntable.frameCount,
  lodLevel: 0 as LodLevel,
  perceptualTolerance: defaultProfile.perceptualTolerance,
  colorSpace: defaultProfile.outputColorSpace,
  pixelRatio: defaultProfile.pixelRatio
};
