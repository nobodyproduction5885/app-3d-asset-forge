import * as THREE from 'three';
import type { BuildEvidenceManifest, EvidenceKind, LodLevel, RenderEnvironment, ResolvedRenderProfile } from '../types';
import { createAssetObject, disposeAssetObject } from './geometry';
import { sha256Hex } from './hash';
import type { EvidenceAsset, EvidenceRenderRequest, EvidenceRenderResult, PngDecoder, VisualEvidenceProvider, VisualReferenceEntry } from './evidence';
import {
  TransactionalVisualReferenceController,
  VisualEvidenceError,
  VisualReferenceStore,
  assertEvidenceIntegrity,
  createEvidenceContract,
  createRenderEnvironmentFingerprint,
  createVisualInputFingerprint,
  decodePngRgbaBrowser
} from './evidence';
import { type PresentationView } from './presentation';

export const BROWSER_EVIDENCE_PROVIDER_VERSION = '2.0.0';

async function canvasBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => value ? resolve(value) : reject(new VisualEvidenceError('RENDER_FAILED', 'Browser could not encode canonical PNG evidence.')), 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function sceneLights(scene: THREE.Scene, profile: ResolvedRenderProfile): void {
  for (const definition of profile.lights) {
    if (definition.type === 'hemisphere') {
      scene.add(new THREE.HemisphereLight(definition.color, definition.groundColor, definition.intensity));
      continue;
    }
    const light = new THREE.DirectionalLight(definition.color, definition.intensity);
    if (definition.position) light.position.set(...definition.position);
    scene.add(light);
  }
}

function frameCamera(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
  cameraVector: readonly [number, number, number],
  target: readonly [number, number, number],
  paddingMultiplier: number,
  angle = 0
): void {
  const bounds = new THREE.Box3().setFromObject(object);
  const size = bounds.getSize(new THREE.Vector3());
  const maxDimension = Math.max(size.x, size.y, size.z, 0.5);
  const vector = new THREE.Vector3(...cameraVector).normalize().multiplyScalar(maxDimension * paddingMultiplier);
  if (angle !== 0) vector.applyAxisAngle(new THREE.Vector3(0, 1, 0), angle);
  camera.position.copy(vector);
  camera.lookAt(...target);
  camera.updateMatrixWorld(true);
}

function setWireframe(object: THREE.Object3D, enabled: boolean): void {
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if ('wireframe' in material) (material as THREE.MeshStandardMaterial).wireframe = enabled;
    }
  });
}

export interface EvidenceRendererCleanupTarget {
  renderLists: { dispose(): void };
  dispose(): void;
  forceContextLoss(): void;
}

export interface EvidenceCanvasCleanupTarget {
  width: number;
  height: number;
  remove(): void;
}

export function cleanupEvidenceRenderer(renderer: EvidenceRendererCleanupTarget, canvas: EvidenceCanvasCleanupTarget): void {
  renderer.renderLists.dispose();
  renderer.dispose();
  renderer.forceContextLoss();
  canvas.width = 1;
  canvas.height = 1;
  canvas.remove();
}

export function releaseUnownedContext(
  context: WebGLRenderingContext | WebGL2RenderingContext,
  canvas: EvidenceCanvasCleanupTarget
): void {
  const loseContext = context.getExtension('WEBGL_lose_context');
  loseContext?.loseContext();
  canvas.width = 1;
  canvas.height = 1;
  canvas.remove();
}

export function describeBrowserRenderEnvironment(
  context: WebGLRenderingContext | WebGL2RenderingContext,
  profile: ResolvedRenderProfile
): RenderEnvironment {
  const debugInfo = context.getExtension('WEBGL_debug_renderer_info') as { UNMASKED_VENDOR_WEBGL: number; UNMASKED_RENDERER_WEBGL: number } | null;
  return {
    provider: 'asset-forge-browser-evidence',
    providerVersion: BROWSER_EVIDENCE_PROVIDER_VERSION,
    renderer: 'three-webgl',
    rendererVersion: THREE.REVISION,
    runtime: navigator.userAgent,
    platform: navigator.platform || 'unknown-browser-platform',
    gpuVendor: debugInfo ? String(context.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL)) : String(context.getParameter(context.VENDOR)),
    gpuRenderer: debugInfo ? String(context.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)) : String(context.getParameter(context.RENDERER)),
    webglVersion: String(context.getParameter(context.VERSION)),
    colorSpace: profile.outputColorSpace,
    pixelRatio: profile.pixelRatio,
    width: profile.dimensions.standard.width,
    height: profile.dimensions.standard.height,
    renderProfileId: profile.profileId,
    renderProfileVersion: profile.profileVersion,
    presentationVersion: profile.presentationVersion,
    deterministicClass: 'tolerance-deterministic',
    perceptualTolerance: profile.perceptualTolerance
  };
}

export async function probeBrowserRenderEnvironment(profile: ResolvedRenderProfile): Promise<{
  environment: RenderEnvironment;
  fingerprint: string;
}> {
  if (typeof document === 'undefined') throw new VisualEvidenceError('WEBGL_UNAVAILABLE', 'A cacheable production package requires a browser or Tauri WebView render environment.');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', { preserveDrawingBuffer: true }) ?? canvas.getContext('webgl', { preserveDrawingBuffer: true });
  if (!context) {
    canvas.remove();
    throw new VisualEvidenceError('WEBGL_UNAVAILABLE', 'A cacheable production package requires WebGL.');
  }
  try {
    const environment = describeBrowserRenderEnvironment(context, profile);
    return { environment, fingerprint: (await createRenderEnvironmentFingerprint(environment)).value };
  } finally {
    releaseUnownedContext(context, canvas);
  }
}

function placeComparisonObjects(objects: THREE.Object3D[], paddingMultiplier: number): number[] {
  const widths = objects.map((object) => new THREE.Box3().setFromObject(object).getSize(new THREE.Vector3()).x);
  const maxDimension = Math.max(...objects.map((object) => {
    const size = new THREE.Box3().setFromObject(object).getSize(new THREE.Vector3());
    return Math.max(size.x, size.y, size.z);
  }), 0.5);
  const padding = maxDimension * paddingMultiplier;
  const totalWidth = widths.reduce((total, width) => total + width, 0) + padding * Math.max(0, objects.length - 1);
  let cursor = -totalWidth / 2;
  const positions: number[] = [];
  for (const [index, object] of objects.entries()) {
    const bounds = new THREE.Box3().setFromObject(object);
    const center = bounds.getCenter(new THREE.Vector3());
    const x = cursor + widths[index]! / 2;
    object.position.x += x - center.x;
    positions.push(Number(x.toFixed(6)));
    cursor += widths[index]! + padding;
  }
  return positions;
}

export class BrowserVisualEvidenceProvider implements VisualEvidenceProvider {
  private readonly references: TransactionalVisualReferenceController;

  constructor(
    store = new VisualReferenceStore(),
    private readonly decoder: PngDecoder = { decode: decodePngRgbaBrowser }
  ) {
    this.references = new TransactionalVisualReferenceController(store);
  }

  beginReferenceTransaction(): void { this.references.begin(); }
  commitReferenceTransaction(): void { this.references.commit(); }
  rollbackReferenceTransaction(): void { this.references.rollback(); }
  referenceStoreStats() { return this.references.stats(); }
  clear(): void { this.references.clear(); }
  dispose(): void { this.references.dispose(); }

  async render(request: EvidenceRenderRequest): Promise<EvidenceRenderResult> {
    if (typeof document === 'undefined') throw new VisualEvidenceError('WEBGL_UNAVAILABLE', 'Canonical visual evidence requires a browser or Tauri WebView document.');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('webgl2', { preserveDrawingBuffer: true }) ?? canvas.getContext('webgl', { preserveDrawingBuffer: true });
    if (!context) {
      canvas.remove();
      throw new VisualEvidenceError('WEBGL_UNAVAILABLE', 'Canonical visual evidence is required, but no WebGL context is available.');
    }

    const implicitTransaction = !this.references.active;
    if (implicitTransaction) this.references.begin();
    let renderer: THREE.WebGLRenderer | undefined;
    const assets: EvidenceAsset[] = [];
    const stagedReferences: VisualReferenceEntry[] = [];
    const profile = request.renderProfile;
    const ensureActive = () => {
      if (request.signal?.aborted) throw new VisualEvidenceError('RENDER_CANCELLED', 'Canonical visual-evidence generation was cancelled.');
    };

    try {
      renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = profile.exposure;
      renderer.shadowMap.enabled = false;
      renderer.setPixelRatio(profile.pixelRatio);
      renderer.setClearColor(profile.background, 1);
      const environment = describeBrowserRenderEnvironment(context, profile);
      const visualInputFingerprint = await createVisualInputFingerprint(request);
      const environmentFingerprint = await createRenderEnvironmentFingerprint(environment);

      const capture = async (kind: EvidenceKind, view: PresentationView, lodLevel: LodLevel, width: number, height: number, angle = 0, frame?: number) => {
        ensureActive();
        renderer!.setSize(width, height, false);
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(profile.background);
        sceneLights(scene, profile);
        const detailProfile = request.lodPolicy.levels[lodLevel]!.detailProfile;
        const object = createAssetObject(request.spec, request.candidate, request.variantKey, lodLevel, detailProfile, request.assetState, request.productionSelection);
        object.rotation.set(
          profile.framing.archetypeOrientation.x,
          profile.framing.archetypeOrientation.y,
          profile.framing.archetypeOrientation.z
        );
        scene.add(object);
        try {
          setWireframe(object, view === 'wireframe');
          const cameraDefinition = profile.cameras[view];
          const camera = new THREE.PerspectiveCamera(profile.projection.fieldOfView, width / height, profile.projection.near, profile.projection.far);
          frameCamera(camera, object, cameraDefinition.position, cameraDefinition.target, profile.framing.paddingMultiplier, angle);
          renderer!.render(scene, camera);
          const bytes = await canvasBytes(canvas);
          const decoded = await this.decoder.decode(bytes);
          const evidenceRoot = `evidence/${request.variantKey}/${request.assetState ? `${request.assetState}/` : ''}`;
          const path = kind === 'turntable'
            ? `${evidenceRoot}turntable/frame-${String(frame).padStart(2, '0')}.png`
            : `${evidenceRoot}${kind}.png`;
          const referenceKey = `${visualInputFingerprint.value}:${environmentFingerprint.value}:${path}`;
          const contract = await createEvidenceContract(decoded.pixels, decoded.width, decoded.height, profile.perceptualTolerance, visualInputFingerprint, environmentFingerprint, this.references.peek(referenceKey));
          stagedReferences.push({ key: referenceKey, ...contract.referenceEntry });
          const manifest: BuildEvidenceManifest = {
            kind,
            path,
            checksum: await sha256Hex(bytes),
            mediaType: 'image/png',
            width,
            height,
            lodLevel,
            ...(frame === undefined ? {} : { frame }),
            deterministicClass: 'tolerance-deterministic',
            perceptualTolerance: profile.perceptualTolerance,
            currentVisualEvidence: contract.current,
            comparisonStatus: contract.comparisonStatus,
            ...(contract.comparison ? { comparison: contract.comparison } : {}),
            ...(request.productionSelection ? { productionSelection: structuredClone(request.productionSelection) } : {})
          };
          assets.push({ manifest, bytes });
        } finally {
          scene.remove(object);
          disposeAssetObject(object);
        }
      };

      await capture('thumbnail', 'thumbnail', 0, profile.dimensions.thumbnail.width, profile.dimensions.thumbnail.height);
      await capture('front', 'front', 0, profile.dimensions.standard.width, profile.dimensions.standard.height);
      await capture('side', 'side', 0, profile.dimensions.standard.width, profile.dimensions.standard.height);
      await capture('perspective', 'perspective', 0, profile.dimensions.standard.width, profile.dimensions.standard.height);
      await capture('wireframe', 'wireframe', 0, profile.dimensions.standard.width, profile.dimensions.standard.height);

      ensureActive();
      const comparisonDimensions = profile.dimensions.lodComparison;
      renderer.setSize(comparisonDimensions.width, comparisonDimensions.height, false);
      const comparisonScene = new THREE.Scene();
      comparisonScene.background = new THREE.Color(profile.background);
      sceneLights(comparisonScene, profile);
      const comparisonObjects = request.lodLevels.map((level) => {
        const object = createAssetObject(request.spec, request.candidate, request.variantKey, level, request.lodPolicy.levels[level]!.detailProfile, request.assetState, request.productionSelection);
        object.rotation.set(
          profile.framing.archetypeOrientation.x,
          profile.framing.archetypeOrientation.y,
          profile.framing.archetypeOrientation.z
        );
        comparisonScene.add(object);
        return object;
      });
      try {
        placeComparisonObjects(comparisonObjects, profile.lodComparison.paddingMultiplier);
        const comparisonBounds = new THREE.Box3().setFromObject(comparisonScene);
        const cameraDefinition = profile.cameras.perspective;
        const comparisonCamera = new THREE.PerspectiveCamera(profile.projection.fieldOfView, comparisonDimensions.width / comparisonDimensions.height, profile.projection.near, profile.projection.far);
        frameCamera(comparisonCamera, comparisonScene, cameraDefinition.position, cameraDefinition.target, profile.framing.paddingMultiplier);
        comparisonCamera.lookAt(comparisonBounds.getCenter(new THREE.Vector3()));
        renderer.render(comparisonScene, comparisonCamera);
        const bytes = await canvasBytes(canvas);
        const decoded = await this.decoder.decode(bytes);
        const path = `evidence/${request.variantKey}/${request.assetState ? `${request.assetState}/` : ''}lod-comparison.png`;
        const referenceKey = `${visualInputFingerprint.value}:${environmentFingerprint.value}:${path}`;
        const contract = await createEvidenceContract(decoded.pixels, decoded.width, decoded.height, profile.perceptualTolerance, visualInputFingerprint, environmentFingerprint, this.references.peek(referenceKey));
        stagedReferences.push({ key: referenceKey, ...contract.referenceEntry });
        assets.push({
          bytes,
          manifest: {
            kind: 'lod-comparison',
            path,
            checksum: await sha256Hex(bytes),
            mediaType: 'image/png',
            width: comparisonDimensions.width,
            height: comparisonDimensions.height,
            lodLevels: [0, 1, 2],
            deterministicClass: 'tolerance-deterministic',
            perceptualTolerance: profile.perceptualTolerance,
            currentVisualEvidence: contract.current,
            comparisonStatus: contract.comparisonStatus,
            ...(contract.comparison ? { comparison: contract.comparison } : {}),
            ...(request.productionSelection ? { productionSelection: structuredClone(request.productionSelection) } : {})
          }
        });
      } finally {
        for (const object of comparisonObjects) {
          comparisonScene.remove(object);
          disposeAssetObject(object);
        }
      }

      for (const [frame, angle] of profile.turntable.anglesRadians.entries()) {
        ensureActive();
        await capture('turntable', 'perspective', 0, profile.dimensions.standard.width, profile.dimensions.standard.height, angle, frame);
      }
      if (implicitTransaction) await assertEvidenceIntegrity(assets, { variantKey: request.variantKey, assetState: request.assetState, renderProfile: profile, environment, visualInputFingerprint, decoder: this.decoder });
      this.references.stage(stagedReferences);
      if (implicitTransaction) this.references.commit();
      return { assets, environment };
    } catch (error) {
      this.references.rollback();
      if (error instanceof VisualEvidenceError) throw error;
      throw new VisualEvidenceError('RENDER_FAILED', error instanceof Error ? error.message : 'Canonical evidence rendering failed.');
    } finally {
      if (renderer) cleanupEvidenceRenderer(renderer, canvas);
      else releaseUnownedContext(context, canvas);
    }
  }
}

export { placeComparisonObjects };
