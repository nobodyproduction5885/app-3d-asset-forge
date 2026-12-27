import * as THREE from 'three';
import type {
  ColliderIdentitySnapshot,
  GeometryMetrics,
  LodIdentityV2,
  LodIdentitySnapshot,
  LodLevel,
  QualityProfile,
  EmbeddedGltfTextureAudit,
  ProductionMaterialRecord,
  TexelDensityAudit,
  ResolvedDetailProfile,
  TransformSnapshot
} from '../types';
import { decodePngRgbaPortable } from './evidence';
import { sha256Hex, stableStringify } from './hash';

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType?: number;
  count?: number;
  type?: string;
  normalized?: boolean;
  sparse?: unknown;
}

interface GltfBufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength?: number;
  byteStride?: number;
}

interface GltfNode {
  name?: string;
  children?: number[];
  mesh?: number;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  extras?: Record<string, unknown>;
}

interface GltfPrimitive {
  attributes?: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
}

interface GltfDocument {
  asset?: { version?: string };
  scenes?: Array<{ nodes?: number[] }>;
  scene?: number;
  nodes?: GltfNode[];
  meshes?: Array<{ name?: string; primitives?: GltfPrimitive[] }>;
  materials?: Array<{
    name?: string;
    extras?: Record<string, unknown>;
    pbrMetallicRoughness?: { baseColorTexture?: { index?: number; texCoord?: number }; metallicRoughnessTexture?: { index?: number; texCoord?: number } };
    normalTexture?: { index?: number; texCoord?: number };
    occlusionTexture?: { index?: number; texCoord?: number };
    emissiveTexture?: { index?: number; texCoord?: number };
    emissiveFactor?: number[];
  }>;
  images?: Array<{ name?: string; mimeType?: string; uri?: string; bufferView?: number }>;
  textures?: Array<{ name?: string; sampler?: number; source?: number }>;
  samplers?: Array<{ magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }>;
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  buffers?: Array<{ byteLength?: number; uri?: string }>;
}

interface ParsedGlb {
  document: GltfDocument;
  binary: Uint8Array;
}

interface AccessorReader {
  accessor: GltfAccessor;
  componentCount: number;
  componentType: number;
  count: number;
  read(index: number, component: number): number;
}

export interface SourceBounds {
  minimum: { x: number; y: number; z: number };
  maximum: { x: number; y: number; z: number };
}

export type Matrix4Snapshot = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number
];

export interface SourceNodeTransform {
  form: 'matrix' | 'trs';
  matrix: Matrix4Snapshot;
  transform: TransformSnapshot;
}

export interface SourceWorldTransform {
  matrix: Matrix4Snapshot;
  transform: TransformSnapshot;
}

export interface ExportedGlbPartAudit {
  nodeIndex: number;
  meshIndex: number;
  nodeName: string;
  parentNodeIndex: number | null;
  parentNodeName: string | null;
  sourceNodeTransform: SourceNodeTransform;
  sourceWorldTransform: SourceWorldTransform;
  sourceLocalBounds: SourceBounds;
  expectedSourceWorldBounds: SourceBounds;
  materialBindings: Array<{ materialName: string; materialRecipeId: string }>;
  triangleCount: number;
  vertexCount: number;
  geometryChecksum: string;
  transformChecksum: string;
}

export interface ExportedGlbMaterialAudit {
  gltfMaterialIndex: number;
  materialName: string;
  materialRecipeId: string;
}

export interface ExportedGlbAudit {
  nodeNames: string[];
  parts: ExportedGlbPartAudit[];
  materials: ExportedGlbMaterialAudit[];
  identity: LodIdentitySnapshot;
  metrics: GeometryMetrics;
  assetForgeRootNodeIndex: number;
  materialTextureBindings: Array<{ materialName: string; materialRecipeId: string; textureBindings: Record<string, string> }>;
  standardMaterialBindings: Array<{ materialName: string; materialRecipeId: string; texturePaths: Record<string, string>; textureIndices: Record<string, number> }>;
  embeddedTextures: EmbeddedGltfTextureAudit[];
  texelDensity: TexelDensityAudit;
  assetState: 'complete' | 'construction-frame' | 'damaged';
  uvAudit: {
    minimum: { u: number; v: number };
    maximum: { u: number; v: number };
    outOfPolicyCoordinates: number;
    zeroAreaTriangles: number;
    worldSpaceArea: number;
    uvSpaceArea: number;
    calculatedTexelDensity: number;
    tilingPolicy: 'generated-primitive-local-tiling-permitted-v1';
    seamPolicy: 'primitive-boundary-seams-v1';
  };
  tangentAudit: { nonNormalized: number; nonOrthogonal: number; uvInconsistent: number; maximumNormalDot: number };
}

interface PrimitiveDensityInput {
  mesh: string;
  primitive: number;
  materialIndex: number;
  materialInstanceId: string;
  worldSpaceArea: number;
  uvSpaceArea: number;
  coordinatesOutsideZeroToOne: number;
  zeroAreaUvTriangles: number;
}

const COMPONENT_BYTES = new Map<number, number>([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4]
]);

const TYPE_COMPONENTS = new Map<string, number>([
  ['SCALAR', 1],
  ['VEC2', 2],
  ['VEC3', 3],
  ['VEC4', 4],
  ['MAT2', 4],
  ['MAT3', 9],
  ['MAT4', 16]
]);

function malformed(message: string): never {
  throw new Error(`Malformed GLB: ${message}`);
}

function rounded(value: number): number {
  return Number(value.toFixed(6));
}

function decodeBase64(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return Uint8Array.from(Buffer.from(value, 'base64'));
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function aggregateDensity(values: number[], outOfPolicyPrimitiveCount: number) {
  const minimum = values.length ? Math.min(...values) : 0;
  const maximum = values.length ? Math.max(...values) : 0;
  const mean = values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0;
  const variance = values.length ? values.reduce((total, value) => total + (value - mean) ** 2, 0) / values.length : 0;
  return { minimum: rounded(minimum), maximum: rounded(maximum), mean: rounded(mean), variance: rounded(variance), outOfPolicyPrimitiveCount };
}

function transformSnapshot(matrix: THREE.Matrix4): TransformSnapshot {
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  matrix.decompose(position, rotation, scale);
  return {
    position: { x: rounded(position.x), y: rounded(position.y), z: rounded(position.z) },
    rotation: { x: rounded(rotation.x), y: rounded(rotation.y), z: rounded(rotation.z), w: rounded(rotation.w) },
    scale: { x: rounded(scale.x), y: rounded(scale.y), z: rounded(scale.z) }
  };
}

function matrixSnapshot(matrix: THREE.Matrix4): Matrix4Snapshot {
  return matrix.elements.map(rounded) as Matrix4Snapshot;
}

function boundsSnapshot(bounds: THREE.Box3): SourceBounds {
  return {
    minimum: { x: rounded(bounds.min.x), y: rounded(bounds.min.y), z: rounded(bounds.min.z) },
    maximum: { x: rounded(bounds.max.x), y: rounded(bounds.max.y), z: rounded(bounds.max.z) }
  };
}

function numericArray(value: number[] | undefined, length: number, fallback: number[], label: string): number[] {
  const result = value ?? fallback;
  if (result.length !== length || !result.every(Number.isFinite)) malformed(`${label} must contain ${length} finite numbers.`);
  return result;
}

function localMatrix(node: GltfNode): THREE.Matrix4 {
  const hasTrs = node.translation !== undefined || node.rotation !== undefined || node.scale !== undefined;
  if (node.matrix !== undefined) {
    if (hasTrs) malformed('a node must not define both matrix and TRS transforms.');
    return new THREE.Matrix4().fromArray(numericArray(node.matrix, 16, [], 'node matrix'));
  }
  const position = new THREE.Vector3().fromArray(numericArray(node.translation, 3, [0, 0, 0], 'node translation'));
  const rotation = new THREE.Quaternion().fromArray(numericArray(node.rotation, 4, [0, 0, 0, 1], 'node rotation'));
  const scale = new THREE.Vector3().fromArray(numericArray(node.scale, 3, [1, 1, 1], 'node scale'));
  return new THREE.Matrix4().compose(position, rotation, scale);
}

function parseGlb(buffer: ArrayBuffer): ParsedGlb {
  if (buffer.byteLength < 20) malformed('header is incomplete.');
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) malformed('magic is invalid.');
  if (view.getUint32(4, true) !== 2) malformed('version is not 2.');
  if (view.getUint32(8, true) !== buffer.byteLength) malformed('declared length is invalid.');
  let offset = 12;
  let jsonBytes: Uint8Array | undefined;
  let binary: Uint8Array | undefined;
  let chunkIndex = 0;
  while (offset < buffer.byteLength) {
    if (offset + 8 > buffer.byteLength) malformed('chunk header is truncated.');
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    if (length % 4 !== 0) malformed('chunk length is not 4-byte aligned.');
    if (end > buffer.byteLength) malformed('chunk exceeds the declared length.');
    if (type === 0x4e4f534a) {
      if (chunkIndex !== 0 || jsonBytes) malformed('JSON chunk must be first and unique.');
      jsonBytes = new Uint8Array(buffer, start, length);
    } else if (type === 0x004e4942) {
      if (!jsonBytes || binary) malformed('BIN chunk must follow JSON and be unique.');
      binary = new Uint8Array(buffer, start, length);
    }
    offset = end;
    chunkIndex += 1;
  }
  if (!jsonBytes) malformed('JSON chunk is missing.');
  let document: GltfDocument;
  try {
    const json = new TextDecoder().decode(jsonBytes).replaceAll('\0', '').trimEnd();
    document = JSON.parse(json) as GltfDocument;
  } catch {
    malformed('JSON chunk cannot be parsed.');
  }
  const declaredBinaryLength = document.buffers?.[0]?.byteLength;
  if (document.asset?.version !== '2.0') malformed('glTF asset version is not 2.0.');
  if (document.buffers?.length !== 1 || document.buffers[0]?.uri !== undefined) malformed('GLB must contain exactly one embedded buffer.');
  if (!Number.isInteger(declaredBinaryLength) || Number(declaredBinaryLength) < 0) malformed('buffer 0 byteLength is invalid.');
  if (!binary) malformed('BIN chunk is missing.');
  if (binary.byteLength < Number(declaredBinaryLength) || binary.byteLength > Number(declaredBinaryLength) + 3) {
    malformed('BIN chunk length does not match buffer 0.');
  }
  return { document, binary };
}

export function parseGlbJson(buffer: ArrayBuffer): GltfDocument {
  return parseGlb(buffer).document;
}

function readComponent(view: DataView, offset: number, componentType: number): number {
  switch (componentType) {
    case 5120: return view.getInt8(offset);
    case 5121: return view.getUint8(offset);
    case 5122: return view.getInt16(offset, true);
    case 5123: return view.getUint16(offset, true);
    case 5125: return view.getUint32(offset, true);
    case 5126: return view.getFloat32(offset, true);
    default: return malformed(`component type ${componentType} is unsupported.`);
  }
}

function accessorReader(document: GltfDocument, binary: Uint8Array, accessorIndex: number, label: string): AccessorReader {
  if (!Number.isInteger(accessorIndex) || accessorIndex < 0) malformed(`${label} accessor index is invalid.`);
  const accessor = document.accessors?.[accessorIndex];
  if (!accessor) malformed(`${label} accessor ${accessorIndex} is missing.`);
  if (accessor.sparse !== undefined) malformed(`${label} sparse accessors are not supported by this contract.`);
  if (!Number.isInteger(accessor.bufferView) || Number(accessor.bufferView) < 0) malformed(`${label} accessor has no valid buffer view.`);
  const bufferView = document.bufferViews?.[Number(accessor.bufferView)];
  if (!bufferView) malformed(`${label} buffer view is missing.`);
  if ((bufferView.buffer ?? 0) !== 0) malformed(`${label} buffer view must reference GLB buffer 0.`);
  const viewOffset = bufferView.byteOffset ?? 0;
  const viewLength = bufferView.byteLength;
  const accessorOffset = accessor.byteOffset ?? 0;
  const componentType = accessor.componentType;
  const componentBytes = COMPONENT_BYTES.get(Number(componentType));
  const componentCount = TYPE_COMPONENTS.get(String(accessor.type));
  const count = accessor.count;
  if (!Number.isInteger(viewOffset) || viewOffset < 0 || !Number.isInteger(viewLength) || Number(viewLength) < 0) malformed(`${label} buffer view range is invalid.`);
  if (!Number.isInteger(accessorOffset) || accessorOffset < 0) malformed(`${label} accessor byte offset is invalid.`);
  if (!componentBytes || !componentCount || !Number.isInteger(count) || Number(count) < 0) malformed(`${label} accessor shape is invalid.`);
  const elementBytes = componentBytes * componentCount;
  const stride = bufferView.byteStride ?? elementBytes;
  if (!Number.isInteger(stride) || stride < elementBytes || stride > 252 || stride % componentBytes !== 0) malformed(`${label} byte stride is invalid.`);
  if (accessorOffset % componentBytes !== 0 || (viewOffset + accessorOffset) % componentBytes !== 0) malformed(`${label} accessor alignment is invalid.`);
  const requiredBytes = Number(count) === 0 ? 0 : (Number(count) - 1) * stride + elementBytes;
  if (accessorOffset + requiredBytes > Number(viewLength)) malformed(`${label} accessor exceeds its buffer view.`);
  const declaredBufferLength = Number(document.buffers?.[0]?.byteLength);
  if (viewOffset + Number(viewLength) > declaredBufferLength || viewOffset + Number(viewLength) > binary.byteLength) malformed(`${label} buffer view exceeds the declared embedded buffer.`);
  const data = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  return {
    accessor,
    componentCount,
    componentType: Number(componentType),
    count: Number(count),
    read(index: number, component: number) {
      if (!Number.isInteger(index) || index < 0 || index >= Number(count) || !Number.isInteger(component) || component < 0 || component >= componentCount) {
        return malformed(`${label} accessor read is outside its declared range.`);
      }
      return readComponent(data, viewOffset + accessorOffset + index * stride + component * componentBytes, Number(componentType));
    }
  };
}

function reachableNodes(document: GltfDocument): {
  indices: number[];
  matrices: Map<number, THREE.Matrix4>;
  localMatrices: Map<number, THREE.Matrix4>;
  parents: Map<number, number | null>;
} {
  const nodes = document.nodes ?? [];
  const sceneIndex = document.scene ?? 0;
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || sceneIndex >= (document.scenes?.length ?? 0)) malformed('default scene index is invalid.');
  const roots = document.scenes?.[sceneIndex]?.nodes;
  if (!roots?.length) malformed('default scene has no roots.');
  const matrices = new Map<number, THREE.Matrix4>();
  const localMatrices = new Map<number, THREE.Matrix4>();
  const parents = new Map<number, number | null>();
  const active = new Set<number>();
  const walk = (index: number, parent: THREE.Matrix4, parentIndex: number | null) => {
    if (!Number.isInteger(index) || index < 0 || index >= nodes.length) malformed(`node index ${index} is invalid.`);
    if (active.has(index)) malformed(`node ${index} participates in a cycle.`);
    if (matrices.has(index)) malformed(`node ${index} is reachable through multiple parents.`);
    const node = nodes[index]!;
    active.add(index);
    const local = localMatrix(node);
    const world = parent.clone().multiply(local);
    if (!world.elements.every(Number.isFinite)) malformed(`node ${index} has a non-finite world transform.`);
    localMatrices.set(index, local);
    matrices.set(index, world);
    parents.set(index, parentIndex);
    for (const child of node.children ?? []) walk(child, world, index);
    active.delete(index);
  };
  for (const root of roots) walk(root, new THREE.Matrix4(), null);
  return { indices: [...matrices.keys()], matrices, localMatrices, parents };
}

function rootMetadata(extras: Record<string, unknown>): LodIdentitySnapshot['rootMetadata'] {
  return {
    familyId: String(extras.familyId),
    familySlug: String(extras.familySlug),
    candidateId: String(extras.candidateId),
    variantKey: String(extras.variantKey),
    ...(extras.productionSelection ? { productionSelection: extras.productionSelection as LodIdentitySnapshot['rootMetadata']['productionSelection'] } : {}),
    lodLevel: Number(extras.lodLevel) as LodLevel,
    pivotPolicy: String(extras.pivotPolicy) as LodIdentitySnapshot['rootMetadata']['pivotPolicy'],
    units: String(extras.units) as 'meters',
    metersPerUnit: Number(extras.metersPerUnit) as 1,
    upAxis: String(extras.upAxis) as '+Y',
    forwardAxis: String(extras.forwardAxis) as '+Z',
    generatorVersion: String(extras.generatorVersion),
    generatorStage: String(extras.generatorStage) as LodIdentitySnapshot['rootMetadata']['generatorStage'],
    supportedQualityCeiling: String(extras.supportedQualityCeiling) as QualityProfile,
    resolvedDetailProfile: extras.resolvedDetailProfile as ResolvedDetailProfile
  };
}

export async function inspectExportedGlb(buffer: ArrayBuffer, materialRecords: ProductionMaterialRecord[] = []): Promise<ExportedGlbAudit> {
  await Promise.resolve();
  const { document, binary } = parseGlb(buffer);
  const nodes = document.nodes ?? [];
  const materials = document.materials ?? [];
  const meshes = document.meshes ?? [];
  const { indices: reachable, matrices, localMatrices, parents } = reachableNodes(document);
  const reachableSet = new Set(reachable);
  const metadataRoots = nodes.map((node, index) => node.extras?.assetForge === true ? index : -1).filter((index) => index >= 0);
  if (metadataRoots.length !== 1) malformed(`expected exactly one Asset Forge root; received ${metadataRoots.length}.`);
  const assetForgeRootNodeIndex = metadataRoots[0]!;
  if (!reachableSet.has(assetForgeRootNodeIndex)) malformed('Asset Forge root is not reachable from the default scene.');
  const root = nodes[assetForgeRootNodeIndex]!;
  const rootExtras = root.extras ?? {};
  const rootTransform = transformSnapshot(matrices.get(assetForgeRootNodeIndex)!);

  let meshCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let totalIndexCount = 0;
  let incompleteIndexTriangleRemainder = 0;
  let invalidIndexCount = 0;
  let nonFinitePositions = 0;
  let degenerateTriangles = 0;
  let normalVertices = 0;
  let uvVertices = 0;
  let tangentVertices = 0;
  let nonFiniteUvs = 0;
  let nonFiniteTangents = 0;
  let invalidTangentHandedness = 0;
  let uvMinU = Infinity; let uvMinV = Infinity; let uvMaxU = -Infinity; let uvMaxV = -Infinity;
  let outOfPolicyCoordinates = 0; let zeroAreaUvTriangles = 0; let worldSpaceArea = 0; let uvSpaceArea = 0;
  let nonNormalizedTangents = 0; let nonOrthogonalTangents = 0; let uvInconsistentTangents = 0; let maximumNormalDot = 0;
  const materialNames = new Set<string>();
  const meshMaterialBindings: GeometryMetrics['meshMaterialBindings'] = [];
  const primitiveDensityInputs: PrimitiveDensityInput[] = [];
  const parts: ExportedGlbPartAudit[] = [];
  const bounds = new THREE.Box3();
  bounds.makeEmpty();

  for (const nodeIndex of reachable) {
    const node = nodes[nodeIndex]!;
    if (node.mesh === undefined) continue;
    if (!Number.isInteger(node.mesh) || node.mesh < 0 || node.mesh >= meshes.length) malformed(`node ${nodeIndex} mesh index is invalid.`);
    const mesh = meshes[node.mesh]!;
    const primitives = mesh.primitives;
    if (!primitives?.length) malformed(`mesh ${node.mesh} has no primitives.`);
    meshCount += 1;
    const local = localMatrices.get(nodeIndex)!;
    const world = matrices.get(nodeIndex)!;
    const localBounds = new THREE.Box3().makeEmpty();
    const worldBounds = new THREE.Box3().makeEmpty();
    const geometryPrimitives: Array<{
      mode: number;
      indices: number[];
      positions: number[][];
      materialName: string;
      materialRecipeId: string;
    }> = [];
    const partMaterials = new Map<string, { materialName: string; materialRecipeId: string }>();
    let partTriangleCount = 0;
    let partVertexCount = 0;
    const bindingNames = new Set<string>();
    for (const [primitiveIndex, primitive] of primitives.entries()) {
      if ((primitive.mode ?? 4) !== 4) malformed(`mesh ${node.mesh} primitive ${primitiveIndex} is not TRIANGLES mode.`);
      const positionIndex = primitive.attributes?.POSITION;
      if (positionIndex === undefined) malformed(`mesh ${node.mesh} primitive ${primitiveIndex} has no POSITION accessor.`);
      const positions = accessorReader(document, binary, positionIndex, `mesh ${node.mesh} primitive ${primitiveIndex} POSITION`);
      if (positions.componentType !== 5126 || positions.componentCount !== 3 || positions.accessor.type !== 'VEC3' || positions.accessor.normalized === true) malformed(`mesh ${node.mesh} POSITION must be non-normalized FLOAT VEC3.`);
      vertexCount += positions.count;
      partVertexCount += positions.count;
      const normalsIndex = primitive.attributes?.NORMAL;
      let normals: AccessorReader | undefined;
      if (normalsIndex !== undefined) {
        normals = accessorReader(document, binary, normalsIndex, `mesh ${node.mesh} primitive ${primitiveIndex} NORMAL`);
        if (normals.componentType !== 5126 || normals.componentCount !== 3 || normals.accessor.normalized === true) malformed(`mesh ${node.mesh} NORMAL must be non-normalized FLOAT VEC3.`);
        normalVertices += Math.min(normals.count, positions.count);
      }
      const uvIndex = primitive.attributes?.TEXCOORD_0;
      let uvs: AccessorReader | undefined;
      if (uvIndex !== undefined) {
        uvs = accessorReader(document, binary, uvIndex, `mesh ${node.mesh} primitive ${primitiveIndex} TEXCOORD_0`);
        if (uvs.componentType !== 5126 || uvs.componentCount !== 2 || uvs.accessor.normalized === true) malformed(`mesh ${node.mesh} TEXCOORD_0 must be non-normalized FLOAT VEC2.`);
        uvVertices += Math.min(uvs.count, positions.count);
        for (let valueIndex = 0; valueIndex < uvs.count; valueIndex += 1) {
          const u = uvs.read(valueIndex, 0); const v = uvs.read(valueIndex, 1);
          if (![u, v].every(Number.isFinite)) nonFiniteUvs += 1;
          else {
            uvMinU = Math.min(uvMinU, u); uvMinV = Math.min(uvMinV, v); uvMaxU = Math.max(uvMaxU, u); uvMaxV = Math.max(uvMaxV, v);
            if (u < -0.000001 || u > 1.000001 || v < -0.000001 || v > 1.000001) outOfPolicyCoordinates += 1;
          }
        }
      }
      const tangentIndex = primitive.attributes?.TANGENT;
      let tangents: AccessorReader | undefined;
      if (tangentIndex !== undefined) {
        tangents = accessorReader(document, binary, tangentIndex, `mesh ${node.mesh} primitive ${primitiveIndex} TANGENT`);
        if (tangents.componentType !== 5126 || tangents.componentCount !== 4 || tangents.accessor.normalized === true) malformed(`mesh ${node.mesh} TANGENT must be non-normalized FLOAT VEC4.`);
        tangentVertices += Math.min(tangents.count, positions.count);
        for (let valueIndex = 0; valueIndex < tangents.count; valueIndex += 1) {
          const values = [tangents.read(valueIndex, 0), tangents.read(valueIndex, 1), tangents.read(valueIndex, 2), tangents.read(valueIndex, 3)];
          if (!values.every(Number.isFinite)) nonFiniteTangents += 1;
          if (Math.abs(Math.abs(values[3]!) - 1) > 1e-6) invalidTangentHandedness += 1;
          const length = Math.hypot(values[0]!, values[1]!, values[2]!);
          if (Math.abs(length - 1) > 0.001) nonNormalizedTangents += 1;
          if (normals && valueIndex < normals.count) {
            const dot = Math.abs(values[0]! * normals.read(valueIndex, 0) + values[1]! * normals.read(valueIndex, 1) + values[2]! * normals.read(valueIndex, 2));
            maximumNormalDot = Math.max(maximumNormalDot, dot);
            if (dot > 0.001) nonOrthogonalTangents += 1;
          }
        }
      }
      const localPositions: THREE.Vector3[] = [];
      const worldPositions: THREE.Vector3[] = [];
      for (let positionIndexValue = 0; positionIndexValue < positions.count; positionIndexValue += 1) {
        const position = new THREE.Vector3(positions.read(positionIndexValue, 0), positions.read(positionIndexValue, 1), positions.read(positionIndexValue, 2));
        const worldPosition = position.clone().applyMatrix4(world);
        if (![position.x, position.y, position.z].every(Number.isFinite)) nonFinitePositions += 1;
        else {
          bounds.expandByPoint(worldPosition);
          localBounds.expandByPoint(position);
          worldBounds.expandByPoint(worldPosition);
        }
        localPositions.push(position);
        worldPositions.push(worldPosition);
      }
      let indices: number[];
      if (primitive.indices === undefined) indices = Array.from({ length: positions.count }, (_, index) => index);
      else {
        const indexReader = accessorReader(document, binary, primitive.indices, `mesh ${node.mesh} primitive ${primitiveIndex} indices`);
        if (indexReader.componentCount !== 1 || indexReader.accessor.type !== 'SCALAR' || ![5121, 5123, 5125].includes(indexReader.componentType) || indexReader.accessor.normalized === true) malformed(`mesh ${node.mesh} indices must be an unsigned non-normalized SCALAR accessor.`);
        indices = Array.from({ length: indexReader.count }, (_, index) => indexReader.read(index, 0));
      }
      totalIndexCount += indices.length;
      incompleteIndexTriangleRemainder += indices.length % 3;
      invalidIndexCount += indices.filter((value) => !Number.isInteger(value) || value < 0 || value >= positions.count).length;
      const primitiveTriangles = Math.floor(indices.length / 3);
      triangleCount += primitiveTriangles;
      partTriangleCount += primitiveTriangles;
      let primitiveWorldArea = 0;
      let primitiveUvArea = 0;
      let primitiveZeroAreaUvTriangles = 0;
      let primitiveOutsideCoordinates = 0;
      if (uvs) {
        for (let valueIndex = 0; valueIndex < uvs.count; valueIndex += 1) {
          const u = uvs.read(valueIndex, 0); const v = uvs.read(valueIndex, 1);
          if (u < -0.000001 || u > 1.000001 || v < -0.000001 || v > 1.000001) primitiveOutsideCoordinates += 1;
        }
      }
      for (let triangle = 0; triangle < primitiveTriangles; triangle += 1) {
        const a = indices[triangle * 3]!;
        const b = indices[triangle * 3 + 1]!;
        const c = indices[triangle * 3 + 2]!;
        if (![a, b, c].every((value) => Number.isInteger(value) && value >= 0 && value < positions.count)) continue;
        const pa = localPositions[a]!;
        const pb = localPositions[b]!;
        const pc = localPositions[c]!;
        const worldPa = worldPositions[a]!;
        const worldPb = worldPositions[b]!;
        const worldPc = worldPositions[c]!;
        const worldCross = worldPb.clone().sub(worldPa).cross(worldPc.clone().sub(worldPa));
        if (worldCross.lengthSq() <= 1e-16) degenerateTriangles += 1;
        const triangleWorldArea = worldCross.length() * 0.5;
        worldSpaceArea += triangleWorldArea;
        primitiveWorldArea += triangleWorldArea;
        if (uvs && a < uvs.count && b < uvs.count && c < uvs.count) {
          const ua = new THREE.Vector2(uvs.read(a, 0), uvs.read(a, 1));
          const ub = new THREE.Vector2(uvs.read(b, 0), uvs.read(b, 1));
          const uc = new THREE.Vector2(uvs.read(c, 0), uvs.read(c, 1));
          const area = Math.abs((ub.x - ua.x) * (uc.y - ua.y) - (ub.y - ua.y) * (uc.x - ua.x)) * 0.5;
          uvSpaceArea += area;
          primitiveUvArea += area;
          if (area <= 1e-12) { zeroAreaUvTriangles += 1; primitiveZeroAreaUvTriangles += 1; }
          if (tangents && area > 1e-12) {
            const edge1 = pb.clone().sub(pa); const edge2 = pc.clone().sub(pa);
            const du1 = ub.x - ua.x; const dv1 = ub.y - ua.y; const du2 = uc.x - ua.x; const dv2 = uc.y - ua.y;
            const reciprocal = 1 / (du1 * dv2 - du2 * dv1);
            const expected = edge1.multiplyScalar(dv2).sub(edge2.multiplyScalar(dv1)).multiplyScalar(reciprocal).normalize();
            const actual = new THREE.Vector3(tangents.read(a, 0), tangents.read(a, 1), tangents.read(a, 2)).normalize();
            if (Math.abs(expected.dot(actual)) < 0.7) uvInconsistentTangents += 1;
          }
        }
      }
      if (primitive.material !== undefined && (!Number.isInteger(primitive.material) || primitive.material < 0 || primitive.material >= materials.length)) malformed(`mesh ${node.mesh} primitive ${primitiveIndex} material index is invalid.`);
      const materialName = primitive.material === undefined ? 'material-none' : materials[primitive.material]?.name ?? `material-${primitive.material}`;
      const materialRecipeId = primitive.material === undefined ? '' : String(materials[primitive.material]?.extras?.materialRecipeId ?? '');
      materialNames.add(materialName);
      bindingNames.add(materialName);
      partMaterials.set(`${materialName}\u0000${materialRecipeId}`, { materialName, materialRecipeId });
      geometryPrimitives.push({
        mode: primitive.mode ?? 4,
        indices,
        positions: localPositions.map((position) => [rounded(position.x), rounded(position.y), rounded(position.z)]),
        materialName,
        materialRecipeId
      });
      primitiveDensityInputs.push({
        mesh: node.name ?? mesh.name ?? `mesh-${node.mesh}`,
        primitive: primitiveIndex,
        materialIndex: primitive.material ?? -1,
        materialInstanceId: primitive.material === undefined ? '' : String(materials[primitive.material]?.extras?.materialRecipeId ?? ''),
        worldSpaceArea: primitiveWorldArea,
        uvSpaceArea: primitiveUvArea,
        coordinatesOutsideZeroToOne: primitiveOutsideCoordinates,
        zeroAreaUvTriangles: primitiveZeroAreaUvTriangles
      });
    }
    if (localBounds.isEmpty() || worldBounds.isEmpty()) malformed(`mesh node ${nodeIndex} has no finite POSITION bounds.`);
    const nodeName = node.name ?? mesh.name ?? `mesh-${node.mesh}`;
    const parentNodeIndex = parents.get(nodeIndex) ?? null;
    const parentNodeName = parentNodeIndex === null ? null : nodes[parentNodeIndex]?.name ?? `node-${parentNodeIndex}`;
    const sourceNodeTransform: SourceNodeTransform = {
      form: node.matrix !== undefined ? 'matrix' : 'trs',
      matrix: matrixSnapshot(local),
      transform: transformSnapshot(local)
    };
    const sourceWorldTransform: SourceWorldTransform = {
      matrix: matrixSnapshot(world),
      transform: transformSnapshot(world)
    };
    const sourceLocalBounds = boundsSnapshot(localBounds);
    const expectedSourceWorldBounds = boundsSnapshot(worldBounds);
    const materialBindings = [...partMaterials.values()].sort((left, right) =>
      left.materialName.localeCompare(right.materialName) || left.materialRecipeId.localeCompare(right.materialRecipeId));
    const geometryChecksum = await sha256Hex(stableStringify({
      version: 'asset-forge.glb-part-geometry/1.0.0',
      primitives: geometryPrimitives
    }));
    const transformChecksum = await sha256Hex(stableStringify({
      version: 'asset-forge.glb-part-transform/1.0.0',
      nodeIndex,
      meshIndex: node.mesh,
      nodeName,
      parentNodeIndex,
      parentNodeName,
      sourceNodeTransform,
      sourceWorldTransform,
      sourceLocalBounds,
      expectedSourceWorldBounds
    }));
    parts.push({
      nodeIndex,
      meshIndex: node.mesh,
      nodeName,
      parentNodeIndex,
      parentNodeName,
      sourceNodeTransform,
      sourceWorldTransform,
      sourceLocalBounds,
      expectedSourceWorldBounds,
      materialBindings,
      triangleCount: partTriangleCount,
      vertexCount: partVertexCount,
      geometryChecksum,
      transformChecksum
    });
    meshMaterialBindings.push({ meshName: nodeName, materialNames: [...bindingNames].sort() });
  }
  if (meshCount === 0 || bounds.isEmpty()) malformed('default scene contains no auditable mesh geometry.');

  const sockets: LodIdentitySnapshot['sockets'] = [];
  const colliders: ColliderIdentitySnapshot[] = [];
  for (const nodeIndex of reachable) {
    const node = nodes[nodeIndex]!;
    const world = matrices.get(nodeIndex)!;
    if (node.extras?.socket === true || node.name?.startsWith('socket_')) sockets.push({ name: String(node.extras?.purpose ?? node.name?.replace(/^socket_/, '') ?? ''), transform: transformSnapshot(world) });
    if (node.extras?.collider === true || node.name?.startsWith('collider_')) {
      const size = node.extras?.size as { x?: unknown; y?: unknown; z?: unknown } | undefined;
      colliders.push({
        name: String(node.extras?.purpose ?? node.name?.replace(/^collider_/, '') ?? ''),
        role: String(node.extras?.role ?? 'unspecified'),
        type: String(node.extras?.colliderType ?? 'unknown'),
        dimensions: { x: rounded(Number(size?.x ?? 0)), y: rounded(Number(size?.y ?? 0)), z: rounded(Number(size?.z ?? 0)) },
        policy: String(node.extras?.policy ?? rootExtras.colliderPolicy ?? 'unknown'),
        sourceState: String(node.extras?.sourceState ?? 'complete') as ColliderIdentitySnapshot['sourceState'],
        lodIndependent: node.extras?.lodIndependent === true,
        ...transformSnapshot(world)
      });
    }
  }
  sockets.sort((left, right) => left.name.localeCompare(right.name));
  colliders.sort((left, right) => left.name.localeCompare(right.name));
  meshMaterialBindings.sort((left, right) => left.meshName.localeCompare(right.meshName));
  const size = bounds.getSize(new THREE.Vector3());
  const exportedMaterialNames = [...materialNames].sort();
  const materialInventory: ExportedGlbMaterialAudit[] = materials.map((material, gltfMaterialIndex) => ({
    gltfMaterialIndex,
    materialName: material.name ?? `material-${gltfMaterialIndex}`,
    materialRecipeId: String(material.extras?.materialRecipeId ?? '')
  }));
  const materialTextureBindings = materials.flatMap((material, index) => {
    const bindings = material.extras?.textureBindings;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return [];
    return [{
      materialName: material.name ?? `material-${index}`,
      materialRecipeId: String(material.extras?.materialRecipeId ?? ''),
      textureBindings: Object.fromEntries(Object.entries(bindings as Record<string, unknown>).map(([key, value]) => [key, String(value)]).sort(([left], [right]) => left.localeCompare(right)))
    }];
  }).sort((left, right) => left.materialName.localeCompare(right.materialName));
  const images = document.images ?? [];
  const textures = document.textures ?? [];
  const samplers = document.samplers ?? [];
  const standardMaterialBindings = materials.flatMap((material, materialIndex) => {
    const paths = material.extras?.standardTextureBindings;
    if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return [];
    const refs: Record<string, { index?: number; texCoord?: number } | undefined> = {
      baseColor: material.pbrMetallicRoughness?.baseColorTexture,
      metallicRoughness: material.pbrMetallicRoughness?.metallicRoughnessTexture,
      normal: material.normalTexture,
      occlusion: material.occlusionTexture,
      ...(material.emissiveTexture ? { emissive: material.emissiveTexture } : {})
    };
    const pathMap = Object.fromEntries(Object.entries(paths as Record<string, unknown>).map(([key, value]) => [key, String(value)]));
    if (stableStringify(Object.keys(refs).sort()) !== stableStringify(Object.keys(pathMap).sort())) malformed(`material ${materialIndex} custom and standard texture channels differ.`);
    const textureIndices: Record<string, number> = {};
    for (const [channel, ref] of Object.entries(refs)) {
      if (!ref || !Number.isInteger(ref.index) || ref.index! < 0 || ref.index! >= textures.length || (ref.texCoord ?? 0) !== 0) malformed(`material ${materialIndex} ${channel} texture reference is invalid.`);
      const texture = textures[ref.index!]!;
      if (!Number.isInteger(texture.source) || texture.source! < 0 || texture.source! >= images.length) malformed(`material ${materialIndex} ${channel} image reference is invalid.`);
      if (!Number.isInteger(texture.sampler) || texture.sampler! < 0 || texture.sampler! >= samplers.length) malformed(`material ${materialIndex} ${channel} sampler reference is invalid.`);
      const image = images[texture.source!]!;
      if (image.mimeType !== 'image/png' || typeof image.uri !== 'string' || !image.uri.startsWith('data:image/png;base64,') || image.bufferView !== undefined) malformed(`material ${materialIndex} ${channel} image is not an embedded PNG.`);
      textureIndices[channel] = ref.index!;
    }
    if (pathMap.emissive && (!material.emissiveFactor || material.emissiveFactor.length !== 3 || material.emissiveFactor.every((value) => value === 0))) malformed(`material ${materialIndex} emissive binding has no emissive factor.`);
    return [{ materialName: material.name ?? `material-${materialIndex}`, materialRecipeId: String(material.extras?.materialRecipeId ?? ''), texturePaths: pathMap, textureIndices }];
  }).sort((left, right) => left.materialName.localeCompare(right.materialName));
  const materialRecordsById = new Map(materialRecords.map((record) => [record.id, record]));
  const semanticByStandardChannel = {
    baseColor: 'base-color',
    metallicRoughness: 'metallic-roughness',
    normal: 'normal',
    occlusion: 'ambient-occlusion',
    emissive: 'emissive'
  } as const;
  const embeddedTextures: EmbeddedGltfTextureAudit[] = [];
  const usedImages = new Set<number>();
  const usedTextures = new Set<number>();
  const textureRelationships = new Map<number, string>();
  for (const [materialIndex, material] of materials.entries()) {
    const pathValue = material.extras?.standardTextureBindings;
    if (!pathValue || typeof pathValue !== 'object' || Array.isArray(pathValue)) continue;
    const materialInstanceId = String(material.extras?.materialRecipeId ?? '');
    const record = materialRecordsById.get(materialInstanceId);
    if (materialRecords.length > 0 && !record) malformed(`material ${materialIndex} has no exact production material record.`);
    const refs: Record<keyof typeof semanticByStandardChannel, { index?: number; texCoord?: number } | undefined> = {
      baseColor: material.pbrMetallicRoughness?.baseColorTexture,
      metallicRoughness: material.pbrMetallicRoughness?.metallicRoughnessTexture,
      normal: material.normalTexture,
      occlusion: material.occlusionTexture,
      emissive: material.emissiveTexture
    };
    const paths = pathValue as Record<string, unknown>;
    for (const [standardChannel, semanticChannel] of Object.entries(semanticByStandardChannel) as Array<[keyof typeof semanticByStandardChannel, EmbeddedGltfTextureAudit['semanticChannel']]>) {
      const ref = refs[standardChannel];
      const declaredPath = paths[standardChannel];
      if (!ref && declaredPath === undefined) continue;
      if (!ref || typeof declaredPath !== 'string') malformed(`material ${materialIndex} ${standardChannel} custom and standard relationship differs.`);
      const textureIndex = ref.index!;
      const texture = textures[textureIndex]!;
      const imageIndex = texture.source!;
      const image = images[imageIndex]!;
      const samplerIndex = texture.sampler!;
      const sampler = samplers[samplerIndex]!;
      const relationshipName = `${materialInstanceId}/${semanticChannel}`;
      const declaredRecord = record?.channels.find((channel) => channel.channel === semanticChannel);
      if (record && declaredRecord?.path !== declaredPath) malformed(`material ${materialIndex} ${standardChannel} package texture path differs from its production record.`);
      const existingRelationship = textureRelationships.get(textureIndex);
      if (existingRelationship && existingRelationship !== relationshipName) malformed(`material ${materialIndex} ${standardChannel} swaps a shared image or texture relationship.`);
      if (existingRelationship) continue;
      textureRelationships.set(textureIndex, relationshipName);
      usedTextures.add(textureIndex);
      usedImages.add(imageIndex);
      if (sampler.magFilter !== 9729 || sampler.minFilter !== 9987 || sampler.wrapS !== 10497 || sampler.wrapT !== 10497) malformed(`material ${materialIndex} ${standardChannel} uses the wrong production sampler.`);
      if (texture.name !== relationshipName || image.name !== relationshipName) malformed(`material ${materialIndex} ${standardChannel} image belongs to another material or channel.`);
      const encoded = image.uri!.slice('data:image/png;base64,'.length);
      const bytes = decodeBase64(encoded);
      const decoded = await decodePngRgbaPortable(bytes);
      const pngChecksum = await sha256Hex(bytes);
      const decodedPixelChecksum = await sha256Hex(decoded.pixels);
      const expectedTexture = record?.channels.find((channel) => channel.channel === semanticChannel);
      if (record && (!expectedTexture
        || expectedTexture.materialId !== materialInstanceId
        || expectedTexture.path !== declaredPath
        || expectedTexture.checksum !== pngChecksum
        || expectedTexture.pixelChecksum !== decodedPixelChecksum
        || expectedTexture.width !== decoded.width
        || expectedTexture.height !== decoded.height)) malformed(`material ${materialIndex} ${standardChannel} embedded PNG differs from its production material record.`);
      embeddedTextures.push({
        imageIndex,
        textureIndex,
        samplerIndex,
        materialIndex,
        materialInstanceId,
        semanticChannel,
        mimeType: 'image/png',
        decodedByteLength: bytes.length,
        pngChecksum,
        decodedPixelChecksum,
        width: decoded.width,
        height: decoded.height,
        sourcePackageTexturePath: declaredPath,
        textureCoordinates: 0
      });
    }
  }
  if (usedImages.size !== images.length || usedTextures.size !== textures.length) malformed('embedded image inventory contains missing, duplicate, or unreferenced images or textures.');

  const primitiveDensity = primitiveDensityInputs.map((input) => {
    const baseColor = embeddedTextures.find((texture) => texture.materialInstanceId === input.materialInstanceId && texture.semanticChannel === 'base-color');
    const materialRecord = materialRecordsById.get(input.materialInstanceId);
    const textureWidth = baseColor?.width ?? materialRecord?.textureResolution.width ?? 1;
    const textureHeight = baseColor?.height ?? materialRecord?.textureResolution.height ?? 1;
    const measuredPixelsPerMeter = input.worldSpaceArea > 0
      ? Math.sqrt(input.uvSpaceArea * textureWidth * textureHeight / input.worldSpaceArea)
      : 0;
    const policyTarget = materialRecord?.desiredTexelDensityPixelsPerMeter ?? Math.max(textureWidth, textureHeight);
    const allowedTolerance = materialRecord?.texelDensityPolicy.allowedTolerance ?? 1;
    const outsidePolicyDisposition = materialRecord?.texelDensityPolicy.outsidePolicyDisposition ?? 'warning';
    const minimum = policyTarget * Math.max(0, 1 - allowedTolerance);
    const maximum = policyTarget * (1 + allowedTolerance);
    const withinPolicy = measuredPixelsPerMeter >= minimum && measuredPixelsPerMeter <= maximum && input.zeroAreaUvTriangles === 0;
    return {
      mesh: input.mesh,
      primitive: input.primitive,
      materialInstanceId: input.materialInstanceId,
      textureWidth,
      textureHeight,
      worldSpaceArea: rounded(input.worldSpaceArea),
      uvSpaceArea: rounded(input.uvSpaceArea),
      measuredPixelsPerMeter: rounded(measuredPixelsPerMeter),
      policyTarget,
      allowedTolerance,
      withinPolicy,
      outsidePolicyDisposition,
      coordinatesOutsideZeroToOne: input.coordinatesOutsideZeroToOne,
      permitsTiling: true as const,
      permitsOverlap: true as const,
      permitsPrimitiveBoundarySeams: true as const,
      zeroAreaUvTriangles: input.zeroAreaUvTriangles,
      permitsZeroAreaUvTriangles: false as const
    };
  });
  const materialDensityGroups = new Map<string, typeof primitiveDensity>();
  for (const primitive of primitiveDensity) materialDensityGroups.set(primitive.materialInstanceId, [...(materialDensityGroups.get(primitive.materialInstanceId) ?? []), primitive]);
  const densityMaterials = [...materialDensityGroups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([materialInstanceId, primitives]) => ({
    materialInstanceId,
    ...aggregateDensity(primitives.map((primitive) => primitive.measuredPixelsPerMeter), primitives.filter((primitive) => !primitive.withinPolicy).length)
  }));
  const texelDensity: TexelDensityAudit = {
    formula: 'sqrt(uvArea * textureWidth * textureHeight / worldArea)',
    formulaVersion: 'world-uv-area-v1',
    primitives: primitiveDensity,
    materials: densityMaterials,
    family: aggregateDensity(primitiveDensity.map((primitive) => primitive.measuredPixelsPerMeter), primitiveDensity.filter((primitive) => !primitive.withinPolicy).length)
  };
  const metrics: GeometryMetrics = {
    meshCount,
    vertexCount,
    triangleCount,
    totalIndexCount,
    incompleteIndexTriangleRemainder,
    invalidIndexCount,
    materialCount: exportedMaterialNames.length,
    socketCount: sockets.length,
    colliderCount: colliders.length,
    socketNames: sockets.map((socket) => socket.name).sort(),
    colliderNames: colliders.map((collider) => collider.name).sort(),
    materialNames: exportedMaterialNames,
    meshMaterialBindings,
    nonFinitePositions,
    degenerateTriangles,
    uvCoverage: vertexCount > 0 ? Number((uvVertices / vertexCount).toFixed(4)) : 0,
    normalCoverage: vertexCount > 0 ? Number((normalVertices / vertexCount).toFixed(4)) : 0,
    tangentCoverage: vertexCount > 0 ? Number((tangentVertices / vertexCount).toFixed(4)) : 0,
    nonFiniteUvs,
    nonFiniteTangents,
    invalidTangentHandedness,
    bounds: { width: Number(size.x.toFixed(3)), height: Number(size.y.toFixed(3)), depth: Number(size.z.toFixed(3)) }
  };
  const identity: LodIdentitySnapshot = {
    pivot: rootTransform.position,
    units: String(rootExtras.units) as 'meters',
    upAxis: String(rootExtras.upAxis) as '+Y',
    forwardAxis: String(rootExtras.forwardAxis) as '+Z',
    semanticMaterialSlots: Array.isArray(rootExtras.materialSlots) ? rootExtras.materialSlots.map(String).sort() : [],
    exportedMaterialNames,
    meshMaterialBindings,
    sockets,
    colliders,
    rootMetadata: rootMetadata(rootExtras)
  };
  const uvAudit: ExportedGlbAudit['uvAudit'] = {
    minimum: { u: rounded(uvMinU), v: rounded(uvMinV) },
    maximum: { u: rounded(uvMaxU), v: rounded(uvMaxV) },
    outOfPolicyCoordinates,
    zeroAreaTriangles: zeroAreaUvTriangles,
    worldSpaceArea: rounded(worldSpaceArea),
    uvSpaceArea: rounded(uvSpaceArea),
    calculatedTexelDensity: texelDensity.family.mean,
    tilingPolicy: 'generated-primitive-local-tiling-permitted-v1',
    seamPolicy: 'primitive-boundary-seams-v1'
  };
  const tangentAudit: ExportedGlbAudit['tangentAudit'] = { nonNormalized: nonNormalizedTangents, nonOrthogonal: nonOrthogonalTangents, uvInconsistent: uvInconsistentTangents, maximumNormalDot: rounded(maximumNormalDot) };
  parts.sort((left, right) => left.nodeName.localeCompare(right.nodeName) || left.nodeIndex - right.nodeIndex || left.meshIndex - right.meshIndex);
  return { nodeNames: reachable.map((index) => nodes[index]!.name ?? '').filter(Boolean).sort(), parts, materials: materialInventory, identity, metrics, assetForgeRootNodeIndex, materialTextureBindings, standardMaterialBindings, embeddedTextures, texelDensity, assetState: String(rootExtras.assetState ?? 'complete') as ExportedGlbAudit['assetState'], uvAudit, tangentAudit };
}

function v2Identity(identity: LodIdentitySnapshot): LodIdentityV2 {
  const rootMetadata = { ...identity.rootMetadata };
  delete rootMetadata.productionSelection;
  return {
    ...identity,
    colliders: identity.colliders.map(({ name, type, dimensions, policy, position, rotation, scale }) => ({ name, type, dimensions, policy, position, rotation, scale })),
    rootMetadata: {
      ...rootMetadata,
      pivotPolicy: 'bounds-center',
      generatorStage: identity.rootMetadata.generatorStage as LodIdentityV2['rootMetadata']['generatorStage'],
      supportedQualityCeiling: identity.rootMetadata.supportedQualityCeiling as LodIdentityV2['rootMetadata']['supportedQualityCeiling'],
      resolvedDetailProfile: identity.rootMetadata.resolvedDetailProfile as LodIdentityV2['rootMetadata']['resolvedDetailProfile']
    }
  };
}

export async function assertExportedGlbIdentity(buffer: ArrayBuffer, expected: LodIdentitySnapshot | LodIdentityV2, materialRecords: ProductionMaterialRecord[] = []): Promise<ExportedGlbAudit> {
  const actual = await inspectExportedGlb(buffer, materialRecords);
  const actualIdentity = expected.colliders.some((collider) => !('role' in collider)) ? v2Identity(actual.identity) : actual.identity;
  if (stableStringify(actualIdentity) !== stableStringify(expected)) {
    throw new Error(`Exported GLB identity differs from the manifest.\nExpected: ${stableStringify(expected)}\nActual: ${stableStringify(actualIdentity)}`);
  }
  return actual;
}
