import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { CandidateDirectionBoardSelection, ProductionAssetState, FamilyBoardManifest, FamilyBoardRenderRequest, FamilyBoardRenderResult, FamilyBoardRenderer, RenderEnvironment } from '../types';
import { createPerceptualSignature, createRenderEnvironmentFingerprint, decodePngRgbaPortable, VisualEvidenceError } from './evidence';
import { assertFamilyBoardResult, FAMILY_BOARD_PROFILE_VERSION, FAMILY_BOARD_SCHEMA_VERSION, familyBoardInputFingerprint } from './familyBoard';
import { sha256Hex } from './hash';

function canvasPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (!blob) reject(new VisualEvidenceError('RENDER_FAILED', 'Family-board canvas did not encode a PNG.'));
    else void blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), reject);
  }, 'image/png'));
}

function addLights<Selection>(scene: THREE.Scene, request: FamilyBoardRenderRequest<Selection>): void {
  for (const light of request.renderProfile.lights) {
    if (light.type === 'hemisphere') scene.add(new THREE.HemisphereLight(light.color, light.groundColor ?? '#000000', light.intensity));
    else {
      const directional = new THREE.DirectionalLight(light.color, light.intensity);
      directional.position.fromArray(light.position ?? [0, 1, 0]);
      scene.add(directional);
    }
  }
}

function disposeScene(scene: THREE.Object3D): void {
  scene.traverse((object) => {
    const mesh = object as THREE.Mesh;
    mesh.geometry?.dispose?.();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) {
          const source = value.source?.data as { close?: () => void } | undefined;
          source?.close?.();
          value.dispose();
        }
      }
      material.dispose();
    }
  });
  scene.clear();
}

export class BrowserFamilyBoardRenderer implements FamilyBoardRenderer {
  readonly providerClassification = 'production-webgl' as const;
  private disposed = false;

  async render(request: FamilyBoardRenderRequest): Promise<FamilyBoardRenderResult> {
    return this.renderBoard(request, FAMILY_BOARD_SCHEMA_VERSION);
  }

  /** Candidate board v2 shares the production final-GLB rendering authority. */
  async renderCandidates(request: FamilyBoardRenderRequest<CandidateDirectionBoardSelection>): Promise<FamilyBoardRenderResult<CandidateDirectionBoardSelection, '2.0'>> {
    return this.renderBoard(request, '2.0');
  }

  private async renderBoard<Selection extends { assetState: ProductionAssetState }, Version extends string>(request: FamilyBoardRenderRequest<Selection>, schemaVersion: Version): Promise<FamilyBoardRenderResult<Selection, Version>> {
    if (this.disposed) throw new VisualEvidenceError('RENDER_CANCELLED', 'Family-board renderer is disposed.');
    if (typeof document === 'undefined' || typeof WebGL2RenderingContext === 'undefined') throw new VisualEvidenceError('WEBGL_UNAVAILABLE', 'A v3 game-ready family board requires browser/Tauri WebGL; no synthetic fallback is permitted.');
    if (request.variants.length === 0) throw new VisualEvidenceError('EVIDENCE_INCOMPLETE', 'Family-board render requires at least one final LOD0 GLB.');
    const panelWidth = request.renderProfile.panel.width;
    const height = request.renderProfile.panel.height;
    const width = panelWidth * request.variants.length;
    if (width > 4096) throw new VisualEvidenceError('RENDER_FAILED', 'Family-board width exceeds the bounded WebGL profile.');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('webgl2', { alpha: false, antialias: true, preserveDrawingBuffer: true });
    if (!context) throw new VisualEvidenceError('WEBGL_UNAVAILABLE', 'A v3 game-ready family board requires WebGL2; no rectangle or software runtime fallback is permitted.');
    let renderer: THREE.WebGLRenderer | undefined;
    const scenes: THREE.Scene[] = [];
    const maskTarget = new THREE.WebGLRenderTarget(panelWidth, height, { depthBuffer: true, stencilBuffer: false });
    const maskMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    try {
      renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, alpha: false, preserveDrawingBuffer: true });
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = request.renderProfile.exposure;
      renderer.setScissorTest(true);
      const loader = new GLTFLoader();
      const parsed = await Promise.all(request.variants.map((variant) => loader.parseAsync(variant.lod0.slice(0), '')));
      const envelope = new THREE.Vector3();
      for (const result of parsed) {
        const scene = new THREE.Scene();
        scene.add(result.scene);
        addLights(scene, request);
        scenes.push(scene);
        const size = new THREE.Box3().setFromObject(scene).getSize(new THREE.Vector3());
        envelope.max(size);
      }
      const distance = Number((envelope.length() * 2.45).toFixed(6));
      const direction = new THREE.Vector3().fromArray(request.renderProfile.cameraDirection).normalize();
      const camera = new THREE.PerspectiveCamera(request.renderProfile.projection.fieldOfView, 1, request.renderProfile.projection.near, request.renderProfile.projection.far);
      camera.position.copy(direction.multiplyScalar(distance));
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();
      renderer.setClearColor(request.renderProfile.background, 1);
      renderer.clear(true, true, true);
      for (const [index, scene] of scenes.entries()) {
        renderer.setViewport(index * panelWidth, 0, panelWidth, height);
        renderer.setScissor(index * panelWidth, 0, panelWidth, height);
        renderer.render(scene, camera);
      }
      renderer.setScissorTest(false);
      const bytes = await canvasPng(canvas);
      const decoded = await decodePngRgbaPortable(bytes);
      const panels: FamilyBoardManifest<Selection, Version>['panels'] = [];
      const maskPixels = new Uint8Array(panelWidth * height * 4);
      for (const [index, scene] of scenes.entries()) {
        const previousOverride = scene.overrideMaterial;
        scene.overrideMaterial = maskMaterial;
        renderer.setRenderTarget(maskTarget);
        renderer.setClearColor(0x000000, 1);
        renderer.clear(true, true, true);
        renderer.setViewport(0, 0, panelWidth, height);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(maskTarget, 0, 0, panelWidth, height, maskPixels);
        scene.overrideMaterial = previousOverride;
        let silhouettePixels = 0;
        for (let offset = 0; offset < maskPixels.length; offset += 4) if (maskPixels[offset]! > 0 || maskPixels[offset + 1]! > 0 || maskPixels[offset + 2]! > 0) silhouettePixels += 1;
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
      renderer.setRenderTarget(null);
      const debug = context.getExtension('WEBGL_debug_renderer_info');
      const environment: RenderEnvironment = {
        provider: 'browser-family-board-webgl', providerVersion: '1.0.0', renderer: 'three-webglrenderer', rendererVersion: THREE.REVISION,
        runtime: navigator.userAgent, platform: navigator.platform, gpuVendor: debug ? String(context.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : 'masked',
        gpuRenderer: debug ? String(context.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : 'masked', webglVersion: String(context.getParameter(context.VERSION)),
        colorSpace: 'srgb', pixelRatio: 1, width, height, renderProfileId: 'asset-forge-family-board', renderProfileVersion: FAMILY_BOARD_PROFILE_VERSION,
        presentationVersion: '1.0.0', deterministicClass: 'tolerance-deterministic', perceptualTolerance: 0.015
      };
      const manifest: FamilyBoardManifest<Selection, Version> = {
        schemaVersion,
        profileVersion: FAMILY_BOARD_PROFILE_VERSION,
        providerClassification: this.providerClassification,
        inputFingerprint: await familyBoardInputFingerprint(request),
        finalPngChecksum: await sha256Hex(bytes),
        decodedPixelSignature: await createPerceptualSignature(decoded.pixels, decoded.width, decoded.height, 0),
        width,
        height,
        renderEnvironment: environment,
        renderEnvironmentFingerprint: await createRenderEnvironmentFingerprint(environment),
        commonCamera: {
          projection: 'perspective', fieldOfView: camera.fov, near: camera.near, far: camera.far, distance,
          position: camera.position.toArray().map((value) => Number(value.toFixed(6))) as [number, number, number], target: [0, 0, 0]
        },
        commonWorldScale: 1,
        objectOriginRule: 'production-pivot',
        lightingSetup: request.renderProfile.lightingSetup,
        background: request.renderProfile.background,
        exposure: request.renderProfile.exposure,
        toneMapping: request.renderProfile.toneMapping,
        outputColorSpace: request.renderProfile.outputColorSpace,
        lodLevel: 0,
        comparisonEnvelope: { width: Number(envelope.x.toFixed(6)), height: Number(envelope.y.toFixed(6)), depth: Number(envelope.z.toFixed(6)) },
        panels
      };
      const result = { bytes, environment, manifest };
      await assertFamilyBoardResult(request, result, schemaVersion);
      return result;
    } catch (error) {
      if (error instanceof VisualEvidenceError) throw error;
      throw new VisualEvidenceError('RENDER_FAILED', error instanceof Error ? `Family-board WebGL render failed: ${error.message}` : 'Family-board WebGL render failed.');
    } finally {
      maskMaterial.dispose();
      maskTarget.dispose();
      scenes.forEach(disposeScene);
      renderer?.renderLists.dispose();
      renderer?.dispose();
      renderer?.forceContextLoss();
      canvas.width = 1;
      canvas.height = 1;
    }
  }

  dispose(): void { this.disposed = true; }
}
