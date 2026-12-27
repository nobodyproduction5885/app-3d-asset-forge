import * as THREE from 'three';
import type { FamilyRecord } from '../types';
import type { CollectionBuildResult } from '../workspace/collectionBuild';
import { resolveCollectionMember, type CollectionSource } from './collections';
import { createAssetObject } from './geometry';
import { resolveDetailProfile } from './lodPolicy';
import { productionVariantKey } from './productionSelection';

export function disposeCollectionScene(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    for (const material of Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []) materials.add(material);
  });
  for (const material of materials) for (const value of Object.values(material)) if (value instanceof THREE.Texture) textures.add(value);
  for (const texture of textures) { (texture.source?.data as { close?: () => void } | undefined)?.close?.(); texture.dispose(); }
  for (const material of materials) material.dispose();
  for (const geometry of geometries) geometry.dispose();
  root.clear();
}

export function createCollectionSourceScene(source: CollectionSource, families: readonly FamilyRecord[]): THREE.Group {
  const root = new THREE.Group();
  try {
    for (const member of source.members) {
      const resolved = resolveCollectionMember(member, families);
      if (resolved.status.state !== 'ready' || !resolved.family || !resolved.candidate) continue;
      const { spec } = resolved.family;
      for (const [index, selection] of member.selections.entries()) {
        const object = createAssetObject(spec, resolved.candidate, productionVariantKey(selection), 0, resolveDetailProfile(spec.family.classification.archetype, member.targetProfile, member.quality, 0), selection.assetState, selection);
        object.position.fromArray(member.presentation.positionMeters);
        object.position.x += index * 4;
        object.rotation.y = THREE.MathUtils.degToRad(member.presentation.yawDegrees);
        object.userData.collectionMemberId = member.id;
        root.add(object);
      }
    }
    return root;
  } catch (error) { disposeCollectionScene(root); throw error; }
}

export function frameCollectionScene(scene: THREE.Scene, root: THREE.Object3D, camera: THREE.PerspectiveCamera): THREE.Vector3 {
  scene.background = new THREE.Color('#111a21');
  scene.add(root, new THREE.HemisphereLight('#edf4ff', '#394449', 2));
  const light = new THREE.DirectionalLight('#fff1d7', 3); light.position.set(6, 12, 8); scene.add(light);
  const bounds = new THREE.Box3().setFromObject(root);
  const size = bounds.isEmpty() ? new THREE.Vector3(6, 4, 6) : bounds.getSize(new THREE.Vector3());
  const center = bounds.isEmpty() ? new THREE.Vector3() : bounds.getCenter(new THREE.Vector3());
  const distance = Math.max(size.x, size.y, size.z, 3) * 1.45;
  camera.position.copy(center).add(new THREE.Vector3(-distance, distance * 0.85, -distance));
  camera.lookAt(center);
  const grid = new THREE.GridHelper(20, 20, '#75969f', '#30444e'); scene.add(grid);
  return center;
}

export async function renderCollectionDeliveryPreview(build: CollectionBuildResult, assertCurrent: () => void): Promise<Uint8Array> {
  if (!build.complete) throw new Error('Cannot render complete delivery evidence for failed members.');
  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(1280, 800); renderer.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  scene.add(root);
  try {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    assertCurrent();
    const loader = new GLTFLoader();
    for (const entry of build.members) {
      for (const [index, variant] of entry.result!.variants.entries()) {
        const gltf = await loader.parseAsync(variant.lods[0].buffer, '');
        // Add before checking cancellation so late-loaded GPU resources are always disposed.
        root.add(gltf.scene);
        assertCurrent();
        gltf.scene.position.fromArray(entry.member.presentation.positionMeters);
        gltf.scene.position.x += index * 4;
        gltf.scene.rotation.y = THREE.MathUtils.degToRad(entry.member.presentation.yawDegrees);
      }
    }
    const camera = new THREE.PerspectiveCamera(38, 1280 / 800, 0.05, 5000);
    frameCollectionScene(scene, root, camera);
    renderer.render(scene, camera);
    const bytes = await new Promise<Uint8Array>((resolve, reject) => canvas.toBlob((blob) => { if (blob) void blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), reject); else reject(new Error('Collection PNG encoding failed.')); }, 'image/png'));
    assertCurrent();
    return bytes;
  } finally {
    disposeCollectionScene(scene); renderer.renderLists.dispose(); renderer.dispose(); renderer.forceContextLoss(); canvas.width = 1; canvas.height = 1; canvas.remove();
  }
}
