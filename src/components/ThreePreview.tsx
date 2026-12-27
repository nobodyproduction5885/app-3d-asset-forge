import { useLayoutEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { AssetCandidate, AssetFamilySpec, GeometryMetrics, LodLevel, ProductionAssetState, QualityProfile } from '../types';
import { collectGeometryMetrics, createAssetObject, disposeAssetObject } from '../core/geometry';
import { getGeneratorCapability } from '../core/generators';
import { resolveDetailProfile } from '../core/lodPolicy';
import { disposePreviewControls } from '../core/previewControls';
import { createPreviewScheduler } from '../core/previewScheduler';
import { resolveRenderProfile } from '../core/presentation';

export interface ThreePreviewProps {
  spec: AssetFamilySpec;
  candidate: AssetCandidate;
  variantKey?: string;
  compact?: boolean;
  interactive?: boolean;
  autoRotate?: boolean;
  showGrid?: boolean;
  onMetrics?: (metrics: GeometryMetrics) => void;
  className?: string;
  lodLevel?: LodLevel;
  targetProfile?: string;
  quality?: QualityProfile;
  assetState?: ProductionAssetState;
  overlay?: 'none' | 'uv-checker' | 'normals-tangents' | 'pivot' | 'sockets' | 'colliders';
}

export const NO_WEBGL_FALLBACK_TEXT = 'Live preview and v2 visual-evidence builds require WebGL. Schema editing and editable source export remain available.';

export function ThreePreview({
  spec,
  candidate,
  variantKey,
  compact = false,
  interactive = true,
  autoRotate = false,
  showGrid = true,
  onMetrics,
  className = '',
  lodLevel = 0,
  targetProfile,
  quality,
  assetState = 'complete',
  overlay = 'none'
}: ThreePreviewProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const generatorCapability = getGeneratorCapability(spec.family.classification.archetype);
  const [webglAvailable] = useState(() => {
    if (typeof document === 'undefined') return true;
    const probe = document.createElement('canvas');
    const context = probe.getContext('webgl2') ?? probe.getContext('webgl');
    context?.getExtension('WEBGL_lose_context')?.loseContext();
    probe.width = 1;
    probe.height = 1;
    probe.remove();
    return Boolean(context);
  });

  useLayoutEffect(() => {
    const mount = mountRef.current;
    if (!mount || !webglAvailable || !generatorCapability) return;

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    if (!context) return;
    const scene = new THREE.Scene();
    const renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, alpha: true, powerPreference: compact ? 'low-power' : 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, compact ? 1.25 : 1.75));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = !compact;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.setClearColor(0x0b0f12, 0);
    mount.appendChild(renderer.domElement);

    const camera = new THREE.PerspectiveCamera(compact ? 32 : 38, 1, 0.01, 100);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enabled = interactive;
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.autoRotate = autoRotate;
    controls.autoRotateSpeed = 1.1;
    controls.enablePan = !compact;
    controls.minDistance = 0.4;
    controls.maxDistance = 20;

    const ambient = new THREE.HemisphereLight(0xdce9ef, 0x20252a, compact ? 1.8 : 1.45);
    scene.add(ambient);
    const key = new THREE.DirectionalLight(0xffffff, compact ? 2.5 : 2.9);
    key.position.set(3.2, 5.5, 4.2);
    key.castShadow = !compact;
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xff8b2a, 1.35);
    rim.position.set(-3, 2.5, -3.5);
    scene.add(rim);
    const fill = new THREE.DirectionalLight(0x72a6c0, 0.85);
    fill.position.set(2, -1, -4);
    scene.add(fill);

    const enabledTarget = spec.targets.find((entry) => entry.enabled);
    const resolvedTarget = targetProfile ?? enabledTarget?.profile ?? 'engine-neutral-glb';
    const resolvedQuality = quality ?? enabledTarget?.quality ?? 'draft';
    const detailProfile = resolveDetailProfile(spec.family.classification.archetype, resolvedTarget, resolvedQuality, lodLevel);
    const renderProfile = resolveRenderProfile(spec.family.classification.archetype);
    const object = createAssetObject(spec, candidate, variantKey, lodLevel, detailProfile, assetState);
    object.rotation.set(
      renderProfile.framing.archetypeOrientation.x,
      renderProfile.framing.archetypeOrientation.y,
      renderProfile.framing.archetypeOrientation.z
    );
    scene.add(object);
    const metrics = collectGeometryMetrics(object);
    onMetrics?.(metrics);
    const overlayResources: Array<THREE.BufferGeometry | THREE.Material | THREE.Texture> = [];
    if (overlay === 'pivot') {
      const axes = new THREE.AxesHelper(Math.max(candidate.parameters.width, 0.35));
      overlayResources.push(axes.geometry, ...(Array.isArray(axes.material) ? axes.material : [axes.material]));
      object.add(axes);
    }
    if (overlay === 'sockets') {
      object.children.filter((child) => child.userData.socket === true).forEach((socketNode) => {
        const geometry = new THREE.SphereGeometry(Math.max(0.025, candidate.parameters.handleRadius * 0.32), 10, 8);
        const material = new THREE.MeshBasicMaterial({ color: 0x20e5a0, depthTest: false });
        const marker = new THREE.Mesh(geometry, material);
        marker.position.copy(socketNode.position);
        marker.renderOrder = 20;
        object.add(marker);
      });
    }
    if (overlay === 'colliders') {
      object.children.filter((child) => child.userData.collider === true).forEach((colliderNode) => {
        const dimensions = colliderNode.userData.size as { x: number; y: number; z: number };
        const geometry = new THREE.BoxGeometry(dimensions.x, dimensions.y, dimensions.z);
        const material = new THREE.MeshBasicMaterial({ color: 0xff9b3d, wireframe: true, depthTest: false, transparent: true, opacity: 0.9 });
        const marker = new THREE.Mesh(geometry, material);
        marker.position.copy(colliderNode.position);
        marker.quaternion.copy(colliderNode.quaternion);
        marker.renderOrder = 19;
        object.add(marker);
      });
    }
    if (overlay === 'uv-checker') {
      const checker = new Uint8Array(8 * 8 * 4);
      for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) {
        const value = (x + y) % 2 === 0 ? 238 : 38;
        checker.set([value, value, value, 255], (y * 8 + x) * 4);
      }
      const texture = new THREE.DataTexture(checker, 8, 8, THREE.RGBAFormat);
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.repeat.set(6, 6);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      overlayResources.push(texture);
      object.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        const source = Array.isArray(child.material) ? child.material[0] : child.material;
        const sourceMaterials = Array.isArray(child.material) ? child.material : [child.material];
        overlayResources.push(...sourceMaterials);
        const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, map: texture, side: source.side });
        material.name = 'uv-checker-overlay';
        child.material = material;
      });
    }
    if (overlay === 'normals-tangents') {
      object.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        const positions = child.geometry.getAttribute('position');
        const normals = child.geometry.getAttribute('normal');
        const tangents = child.geometry.getAttribute('tangent');
        if (!positions || !normals || !tangents) return;
        const normalLines: number[] = [];
        const tangentLines: number[] = [];
        const step = Math.max(1, Math.floor(positions.count / 80));
        for (let index = 0; index < positions.count; index += step) {
          const x = positions.getX(index); const y = positions.getY(index); const z = positions.getZ(index);
          normalLines.push(x, y, z, x + normals.getX(index) * 0.06, y + normals.getY(index) * 0.06, z + normals.getZ(index) * 0.06);
          tangentLines.push(x, y, z, x + tangents.getX(index) * 0.06, y + tangents.getY(index) * 0.06, z + tangents.getZ(index) * 0.06);
        }
        for (const [values, color] of [[normalLines, 0x35e8a6], [tangentLines, 0x58a6ff]] as const) {
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute('position', new THREE.Float32BufferAttribute(values, 3));
          const material = new THREE.LineBasicMaterial({ color, depthTest: false });
          overlayResources.push(geometry, material);
          child.add(new THREE.LineSegments(geometry, material));
        }
      });
    }
    const bounds = new THREE.Box3().setFromObject(object);
    const size = bounds.getSize(new THREE.Vector3());
    const maxDimension = Math.max(size.x, size.y, size.z, 0.5);
    const archetype = spec.family.classification.archetype;
    const distance = maxDimension * (compact ? 2.2 : 2.45);
    const perspective = renderProfile.cameras.perspective.position;
    camera.position.set(distance * perspective[0], distance * perspective[1], distance * perspective[2]);
    controls.target.set(0, 0, 0);
    camera.lookAt(0, 0, 0);

    let grid: THREE.GridHelper | undefined;
    if (showGrid) {
      const gridSize = Math.max(4, Math.ceil(maxDimension * 3));
      grid = new THREE.GridHelper(gridSize, Math.max(8, gridSize * 2), 0x394047, 0x20262b);
      grid.position.y = -size.y / 2 - 0.025;
      const materials = Array.isArray(grid.material) ? grid.material : [grid.material];
      for (const material of materials) {
        material.transparent = true;
        material.opacity = compact ? 0.22 : 0.42;
      }
      scene.add(grid);
    }

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(Math.max(5, maxDimension * 4), Math.max(5, maxDimension * 4)),
      new THREE.ShadowMaterial({ opacity: compact ? 0.08 : 0.18 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -size.y / 2 - 0.03;
    ground.receiveShadow = true;
    scene.add(ground);

    let sizeDirty = true;
    let frame = 0;
    // Preserve the established thumbnail framing and intentional Beacon animation.
    if (compact && !interactive && !autoRotate) object.rotation.y = 0.42;
    const signal = !compact && archetype === 'beacon' ? object.getObjectByName('signal-core') : undefined;
    const scheduler = createPreviewScheduler(() => {
      if (sizeDirty) {
        sizeDirty = false;
        const width = Math.max(1, mount.clientWidth);
        const height = Math.max(1, mount.clientHeight);
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
      }
      frame += 1;
      const changed = (autoRotate || interactive) ? controls.update() : false;
      if (signal) signal.rotation.y = frame * 0.008;
      renderer.render(scene, camera);
      return autoRotate || Boolean(signal) || changed;
    });
    const resize = () => { sizeDirty = true; scheduler.request(); };
    const observer = new ResizeObserver(resize);
    observer.observe(mount);
    controls.addEventListener('change', scheduler.request);
    let intersecting = typeof IntersectionObserver === 'undefined';
    const updateVisibility = () => scheduler.setVisible(!document.hidden && intersecting);
    const intersectionObserver = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
      intersecting = entries.some(entry => entry.isIntersecting);
      updateVisibility();
    });
    intersectionObserver?.observe(mount);
    document.addEventListener('visibilitychange', updateVisibility);
    updateVisibility();
    scheduler.request();

    return () => {
      scheduler.dispose();
      observer.disconnect();
      intersectionObserver?.disconnect();
      document.removeEventListener('visibilitychange', updateVisibility);
      controls.removeEventListener('change', scheduler.request);
      // Dispose while getRootNode() still resolves the document listener owner.
      disposePreviewControls(controls);
      disposeAssetObject(object);
      [...new Set(overlayResources)].forEach((resource) => resource.dispose());
      ground.geometry.dispose();
      (ground.material as THREE.Material).dispose();
      grid?.geometry.dispose();
      const gridMaterials = grid ? (Array.isArray(grid.material) ? grid.material : [grid.material]) : [];
      gridMaterials.forEach((material) => material.dispose());
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [assetState, autoRotate, candidate, compact, generatorCapability, interactive, lodLevel, onMetrics, overlay, quality, showGrid, spec, targetProfile, variantKey, webglAvailable]);

  return (
    <div ref={mountRef} className={`three-preview ${compact ? 'three-preview--compact' : ''} ${className}`}>
      {!generatorCapability ? (
        <div className="three-preview__fallback" role="status">
          Planning-only family: no declared generator capability exists for {spec.family.classification.archetype}.
        </div>
      ) : !webglAvailable ? (
        <div className="three-preview__fallback" role="status">
          {NO_WEBGL_FALLBACK_TEXT}
        </div>
      ) : null}
    </div>
  );
}
