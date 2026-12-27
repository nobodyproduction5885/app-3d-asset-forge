import type { ProductionMaterialAsset } from './materialPipeline';

interface GltfMaterial {
  name?: string;
  extras?: Record<string, unknown>;
  pbrMetallicRoughness?: Record<string, unknown>;
  normalTexture?: { index: number; texCoord: 0 };
  occlusionTexture?: { index: number; texCoord: 0 };
  emissiveTexture?: { index: number; texCoord: 0 };
  emissiveFactor?: [number, number, number];
}

interface GltfDocument {
  materials?: GltfMaterial[];
  images?: Array<{ name: string; mimeType: 'image/png'; uri: string }>;
  textures?: Array<{ name: string; sampler: number; source: number }>;
  samplers?: Array<{ magFilter: 9729; minFilter: 9987; wrapS: 10497; wrapT: 10497 }>;
  [key: string]: unknown;
}

function base64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function parse(buffer: ArrayBuffer): { document: GltfDocument; binary?: Uint8Array } {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) throw new Error('Standard texture binding requires GLB v2.');
  let offset = 12;
  let document: GltfDocument | undefined;
  let binary: Uint8Array | undefined;
  while (offset < bytes.length) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const payload = bytes.slice(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) document = JSON.parse(new TextDecoder().decode(payload).trimEnd()) as GltfDocument;
    else if (type === 0x004e4942) binary = payload;
    offset += 8 + length;
  }
  if (!document) throw new Error('GLB has no JSON document.');
  return { document, binary };
}

function padded(bytes: Uint8Array, fill: number): Uint8Array {
  const output = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  output.fill(fill);
  output.set(bytes);
  return output;
}

function build(document: GltfDocument, binary?: Uint8Array): ArrayBuffer {
  const json = padded(new TextEncoder().encode(JSON.stringify(document)), 0x20);
  const bin = binary ? padded(binary, 0) : undefined;
  const total = 12 + 8 + json.length + (bin ? 8 + bin.length : 0);
  const output = new Uint8Array(total);
  const view = new DataView(output.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  output.set(json, 20);
  if (bin) {
    const offset = 20 + json.length;
    view.setUint32(offset, bin.length, true);
    view.setUint32(offset + 4, 0x004e4942, true);
    output.set(bin, offset + 8);
  }
  return output.buffer;
}

export function bindStandardGltfMaterialTextures(buffer: ArrayBuffer, materials: ProductionMaterialAsset[]): ArrayBuffer {
  const { document, binary } = parse(buffer);
  const assets = new Map(materials.map((material) => [material.record.id, material]));
  document.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
  document.images = [];
  document.textures = [];
  const textureIndex = new Map<string, number>();
  const register = (materialId: string, channel: string): number => {
    const key = `${materialId}/${channel}`;
    const known = textureIndex.get(key);
    if (known !== undefined) return known;
    const asset = assets.get(materialId);
    const texture = asset?.textures.find((entry) => entry.record.channel === channel);
    if (!texture) throw new Error(`Missing standard glTF texture ${key}.`);
    const imageIndex = document.images!.length;
    document.images!.push({ name: key, mimeType: 'image/png', uri: `data:image/png;base64,${base64(texture.bytes)}` });
    const index = document.textures!.length;
    document.textures!.push({ name: key, sampler: 0, source: imageIndex });
    textureIndex.set(key, index);
    return index;
  };
  for (const material of document.materials ?? []) {
    const materialId = String(material.extras?.materialRecipeId ?? material.name ?? '');
    const asset = assets.get(materialId);
    if (!asset) throw new Error(`GLB uses material ${materialId} without a production material record.`);
    const baseColor = register(materialId, 'base-color');
    const metallicRoughness = register(materialId, 'metallic-roughness');
    const normal = register(materialId, 'normal');
    const occlusion = register(materialId, 'ambient-occlusion');
    material.pbrMetallicRoughness = { ...(material.pbrMetallicRoughness ?? {}), baseColorTexture: { index: baseColor, texCoord: 0 }, metallicRoughnessTexture: { index: metallicRoughness, texCoord: 0 } };
    material.normalTexture = { index: normal, texCoord: 0 };
    material.occlusionTexture = { index: occlusion, texCoord: 0 };
    const emissiveAsset = asset.textures.find((entry) => entry.record.channel === 'emissive');
    if (emissiveAsset) {
      material.emissiveTexture = { index: register(materialId, 'emissive'), texCoord: 0 };
      material.emissiveFactor = [1, 1, 1];
    } else {
      delete material.emissiveTexture;
      delete material.emissiveFactor;
    }
    material.extras = {
      ...(material.extras ?? {}),
      standardTextureBindings: {
        baseColor: asset.textures.find((entry) => entry.record.channel === 'base-color')!.record.path,
        metallicRoughness: asset.textures.find((entry) => entry.record.channel === 'metallic-roughness')!.record.path,
        normal: asset.textures.find((entry) => entry.record.channel === 'normal')!.record.path,
        occlusion: asset.textures.find((entry) => entry.record.channel === 'ambient-occlusion')!.record.path,
        ...(emissiveAsset ? { emissive: emissiveAsset.record.path } : {})
      }
    };
  }
  return build(document, binary);
}
