import * as THREE from 'three';
import type { AssetCandidate, AssetFamilySpec } from '../types';
import { generateCandidates } from './candidates';
import { createAssetObject, disposeAssetObject } from './geometry';
import { resolveDetailProfile } from './lodPolicy';
import { resolveRenderProfile } from './presentation';

export const DIRECTION_THUMBNAIL_SIZE = { width: 280, height: 190 } as const;

export interface DirectionThumbnailInput {
  directionId: string;
}

export interface DirectionThumbnailResult {
  directionId: string;
  dataUrl: string;
}

export function candidateForDirectionThumbnail(spec: AssetFamilySpec, directionId: string): AssetCandidate {
  const candidates = generateCandidates(spec, 1, 6);
  const candidate = candidates.find((item) => item.grammar?.directionId === directionId);
  if (!candidate) throw new Error(`Direction ${directionId} is not available for thumbnail rendering.`);
  return candidate;
}

function addThumbnailLights(scene: THREE.Scene): void {
  scene.add(new THREE.HemisphereLight(0xdce9ef, 0x20252a, 1.8));
  const key = new THREE.DirectionalLight(0xffffff, 2.5);
  key.position.set(3.2, 5.5, 4.2);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xff8b2a, 1.35);
  rim.position.set(-3, 2.5, -3.5);
  scene.add(rim);
  const fill = new THREE.DirectionalLight(0x72a6c0, 0.85);
  fill.position.set(2, -1, -4);
  scene.add(fill);
}

function ensureActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Direction thumbnail rendering cancelled.', 'AbortError');
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Render registered direction candidates sequentially through one temporary WebGL
 * context. The result is static PNG data; comparison cards never own live canvases.
 */
export async function renderDirectionThumbnails(
  spec: AssetFamilySpec,
  directions: readonly DirectionThumbnailInput[],
  signal?: AbortSignal
): Promise<DirectionThumbnailResult[]> {
  if (typeof document === 'undefined') throw new Error('Static direction thumbnails require a browser or Tauri WebView document.');
  ensureActive(signal);

  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', { preserveDrawingBuffer: true }) ?? canvas.getContext('webgl', { preserveDrawingBuffer: true });
  if (!context) {
    canvas.remove();
    throw new Error('Static direction thumbnails require WebGL.');
  }

  const renderer = new THREE.WebGLRenderer({
    canvas,
    context,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: 'low-power'
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(1);
  renderer.setSize(DIRECTION_THUMBNAIL_SIZE.width, DIRECTION_THUMBNAIL_SIZE.height, false);
  renderer.setClearColor(0x0b0f12, 1);

  const enabledTarget = spec.targets.find((entry) => entry.enabled);
  const targetProfile = enabledTarget?.profile ?? 'engine-neutral-glb';
  const quality = enabledTarget?.quality ?? 'draft';
  const detailProfile = resolveDetailProfile(spec.family.classification.archetype, targetProfile, quality, 0);
  const renderProfile = resolveRenderProfile(spec.family.classification.archetype);
  const results: DirectionThumbnailResult[] = [];

  try {
    for (const direction of directions) {
      ensureActive(signal);
      const candidate = candidateForDirectionThumbnail(spec, direction.directionId);
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x0b0f12);
      addThumbnailLights(scene);

      const object = createAssetObject(spec, candidate, undefined, 0, detailProfile, 'complete');
      object.rotation.set(
        renderProfile.framing.archetypeOrientation.x,
        renderProfile.framing.archetypeOrientation.y + 0.42,
        renderProfile.framing.archetypeOrientation.z
      );
      scene.add(object);

      try {
        const bounds = new THREE.Box3().setFromObject(object);
        const size = bounds.getSize(new THREE.Vector3());
        const maxDimension = Math.max(size.x, size.y, size.z, 0.5);
        const camera = new THREE.PerspectiveCamera(32, DIRECTION_THUMBNAIL_SIZE.width / DIRECTION_THUMBNAIL_SIZE.height, 0.01, 100);
        const perspective = renderProfile.cameras.perspective.position;
        const distance = maxDimension * 2.2;
        camera.position.set(distance * perspective[0], distance * perspective[1], distance * perspective[2]);
        camera.lookAt(0, 0, 0);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        ensureActive(signal);
        results.push({ directionId: direction.directionId, dataUrl: canvas.toDataURL('image/png') });
      } finally {
        scene.remove(object);
        disposeAssetObject(object);
      }

      // Yield to a new browser task so navigation/cancellation can run before the
      // next candidate instead of waiting for all six synchronous renders.
      await yieldToBrowser();
      ensureActive(signal);
    }
    return results;
  } finally {
    renderer.renderLists.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.width = 1;
    canvas.height = 1;
    canvas.remove();
  }
}
