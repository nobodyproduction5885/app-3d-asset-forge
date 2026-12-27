import type {
  ProductionMaterialRecord,
  ProductionSelection,
  ProductionTextureRecord,
  TextureChannel,
  TextureColorSpace
} from '../types';
import { decodePngRgbaPortable } from './evidence';
import { sha256Hex, stableStringify } from './hash';
import { mixSeed } from './random';
import { productionMaterialInstanceId } from './productionSelection';

export const MATERIAL_RECIPE_VERSION = '1.0.0';
export const TEXTURE_RECIPE_VERSION = '1.0.0';
export const PRODUCTION_TEXTURE_SIZE = 64;

export interface ProductionTextureAsset {
  record: ProductionTextureRecord;
  bytes: Uint8Array;
}

export interface ProductionMaterialAsset {
  record: ProductionMaterialRecord;
  textures: ProductionTextureAsset[];
}

interface MaterialRecipe {
  id: string;
  family: string;
  baseColor: [number, number, number];
  roughness: number;
  metallic: number;
  emissive?: [number, number, number];
  grain: number;
}

const recipes: Record<string, MaterialRecipe> = {
  hardwood: { id: 'hardwood', family: 'hardwood', baseColor: [112, 68, 31], roughness: 0.66, metallic: 0, grain: 0.42 },
  'rough-structural-wood': { id: 'rough-structural-wood', family: 'rough structural wood', baseColor: [91, 57, 30], roughness: 0.82, metallic: 0, grain: 0.58 },
  binding: { id: 'binding', family: 'rope or leather binding wrap', baseColor: [74, 49, 28], roughness: 0.88, metallic: 0, grain: 0.5 },
  'chipped-stone': { id: 'chipped-stone', family: 'chipped stone', baseColor: [112, 116, 112], roughness: 0.86, metallic: 0, grain: 0.7 },
  'forged-iron': { id: 'forged-iron', family: 'forged iron', baseColor: [74, 79, 80], roughness: 0.68, metallic: 0.82, grain: 0.48 },
  'forged-steel': { id: 'forged-steel', family: 'forged steel', baseColor: [151, 161, 164], roughness: 0.34, metallic: 0.9, grain: 0.22 },
  'beacon-base': { id: 'beacon-base', family: 'Beacon stone or metal base', baseColor: [79, 82, 78], roughness: 0.78, metallic: 0.05, grain: 0.62 },
  'beacon-trim': { id: 'beacon-trim', family: 'Beacon trim', baseColor: [78, 70, 56], roughness: 0.48, metallic: 0.62, grain: 0.32 },
  'beacon-core': { id: 'beacon-core', family: 'emissive Beacon core', baseColor: [42, 91, 119], roughness: 0.25, metallic: 0.08, emissive: [75, 200, 255], grain: 0.18 }
};

const densityPolicies: Record<string, { target: number; tolerance: number; disposition: 'warning' | 'block' }> = {
  hardwood: { target: 96, tolerance: 0.75, disposition: 'warning' },
  binding: { target: 128, tolerance: 0.75, disposition: 'warning' },
  'chipped-stone': { target: 128, tolerance: 0.75, disposition: 'warning' },
  'forged-iron': { target: 128, tolerance: 0.75, disposition: 'warning' },
  'forged-steel': { target: 128, tolerance: 0.75, disposition: 'warning' },
  'rough-structural-wood': { target: 64, tolerance: 0.75, disposition: 'warning' },
  'beacon-base': { target: 128, tolerance: 0.75, disposition: 'warning' },
  'beacon-trim': { target: 128, tolerance: 0.75, disposition: 'warning' },
  'beacon-core': { target: 128, tolerance: 0.75, disposition: 'block' }
};

const channelColorSpace: Record<TextureChannel, TextureColorSpace> = {
  'base-color': 'srgb',
  normal: 'linear',
  roughness: 'linear',
  metallic: 'linear',
  'ambient-occlusion': 'linear',
  'metallic-roughness': 'linear',
  emissive: 'srgb'
};

export interface ProductionMaterialInput {
  baseMaterialRecipe: string;
  selection: ProductionSelection;
}

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  }
  return (value ^ 0xffffffff) >>> 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const output = new Uint8Array(12 + data.length);
  const view = new DataView(output.buffer);
  view.setUint32(0, data.length, false);
  output.set(typeBytes, 4);
  output.set(data, 8);
  view.setUint32(8 + data.length, crc32(concat([typeBytes, data])), false);
  return output;
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof process !== 'undefined' && process.versions?.node) {
    const moduleName = 'node:zlib';
    const zlib = await import(/* @vite-ignore */ moduleName) as { deflateSync(input: Uint8Array, options: { level: number }): Uint8Array };
    return Uint8Array.from(zlib.deflateSync(bytes, { level: 9 }));
  }
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function encodeRgbaPng(pixels: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const scanlines = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) scanlines.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  header.set([8, 6, 0, 0, 0], 8);
  return concat([
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', await deflate(scanlines)),
    chunk('IEND', new Uint8Array())
  ]);
}

function noise(seed: number, x: number, y: number): number {
  let value = mixSeed(seed, `${x}:${y}`);
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  return (value >>> 0) / 0xffffffff;
}

function resolvedRecipe(recipe: MaterialRecipe, selection: ProductionSelection): MaterialRecipe {
  const condition = 'condition' in selection ? selection.condition : selection.assetState === 'damaged' ? 'weathered' : selection.assetState === 'construction-frame' ? 'used' : 'new';
  const wear = condition === 'weathered' ? 1 : condition === 'used' ? 0.55 : 0;
  const oxidation = recipe.id === 'forged-iron' ? wear : 0;
  const scratches = recipe.id === 'forged-steel' ? wear : 0;
  const dirt = ['hardwood', 'rough-structural-wood', 'binding', 'chipped-stone'].includes(recipe.id) ? wear : 0;
  return {
    ...recipe,
    baseColor: recipe.baseColor.map((value, index) => value * (1 - dirt * 0.16 - oxidation * (index === 0 ? 0 : 0.2)) + oxidation * (index === 0 ? 38 : index === 1 ? 13 : 5)) as [number, number, number],
    roughness: Math.max(0.05, Math.min(1, recipe.roughness + oxidation * 0.18 + dirt * 0.09 - scratches * 0.06)),
    grain: Math.min(1, recipe.grain + wear * 0.22)
  };
}

function channelPixels(recipe: MaterialRecipe, channel: TextureChannel, seed: number, size: number): Uint8Array {
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4;
      const sample = noise(seed, x, y) - 0.5;
      const grain = Math.sin((x + noise(seed, 0, y) * 5) * 0.42) * recipe.grain * 12;
      let rgb: [number, number, number];
      if (channel === 'base-color') rgb = recipe.baseColor.map((value) => value + sample * 24 + grain) as [number, number, number];
      else if (channel === 'normal') rgb = [128 + sample * 18, 128 + grain * 0.6, 252];
      else if (channel === 'roughness') rgb = Array(3).fill(recipe.roughness * 255 + sample * 18) as [number, number, number];
      else if (channel === 'metallic') rgb = Array(3).fill(recipe.metallic * 255) as [number, number, number];
      else if (channel === 'ambient-occlusion') rgb = Array(3).fill(232 + sample * 18) as [number, number, number];
      else if (channel === 'metallic-roughness') rgb = [0, recipe.roughness * 255 + sample * 18, recipe.metallic * 255];
      else rgb = recipe.emissive ?? [0, 0, 0];
      pixels[offset] = Math.max(0, Math.min(255, Math.round(rgb[0])));
      pixels[offset + 1] = Math.max(0, Math.min(255, Math.round(rgb[1])));
      pixels[offset + 2] = Math.max(0, Math.min(255, Math.round(rgb[2])));
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

function channelsFor(recipe: MaterialRecipe): TextureChannel[] {
  return recipe.emissive
    ? ['base-color', 'normal', 'roughness', 'metallic', 'ambient-occlusion', 'metallic-roughness', 'emissive']
    : ['base-color', 'normal', 'roughness', 'metallic', 'ambient-occlusion', 'metallic-roughness'];
}

export function materialInputsForAsset(archetype: string, selection: ProductionSelection): ProductionMaterialInput[] {
  let ids: string[];
  if (archetype === 'axe') {
    if (!('construction' in selection)) throw new Error('Axe materials require a construction selection.');
    ids = selection.construction === 'bound-stone'
      ? ['hardwood', 'binding', 'chipped-stone']
      : ['hardwood', 'binding', selection.construction!];
  } else if (archetype === 'beacon') {
    ids = ['beacon-base', 'beacon-trim', 'beacon-core'];
  } else {
    ids = ['rough-structural-wood'];
  }
  return ids.map((baseMaterialRecipe) => ({ baseMaterialRecipe, selection: structuredClone(selection) }));
}

export function materialIdsForAsset(archetype: string, selection: ProductionSelection): string[] {
  return materialInputsForAsset(archetype, selection).map((input) => productionMaterialInstanceId(input.baseMaterialRecipe, input.selection));
}

export async function buildProductionMaterials(inputs: ProductionMaterialInput[], seed: number, size = PRODUCTION_TEXTURE_SIZE): Promise<ProductionMaterialAsset[]> {
  if (!Number.isInteger(size) || size < 16 || size > 1024) throw new Error('Texture size must remain within the bounded 16-1024 production range.');
  const keyed = new Map(inputs.map((input) => [productionMaterialInstanceId(input.baseMaterialRecipe, input.selection), input]));
  if (keyed.size !== inputs.length) throw new Error('Duplicate material-instance ID requested.');
  return Promise.all([...keyed.entries()].sort(([left], [right]) => left.localeCompare(right)).map(async ([materialId, input]) => {
    const baseRecipe = recipes[input.baseMaterialRecipe];
    if (!baseRecipe) throw new Error(`Unknown production material recipe ${input.baseMaterialRecipe}.`);
    const recipe = resolvedRecipe(baseRecipe, input.selection);
    const densityPolicy = densityPolicies[input.baseMaterialRecipe];
    if (!densityPolicy) throw new Error(`Missing texel-density policy for ${input.baseMaterialRecipe}.`);
    const textures: ProductionTextureAsset[] = [];
    for (const channel of channelsFor(recipe)) {
      const channelSeed = mixSeed(seed, `${materialId}:${channel}:${TEXTURE_RECIPE_VERSION}`);
      const pixels = channelPixels(recipe, channel, channelSeed, size);
      const bytes = await encodeRgbaPng(pixels, size, size);
      const decoded = await decodePngRgbaPortable(bytes);
      if (decoded.width !== size || decoded.height !== size || stableStringify(decoded.pixels) !== stableStringify(pixels)) throw new Error(`Final-byte decode differs for ${materialId}/${channel}.`);
      const record: ProductionTextureRecord = {
        materialId,
        channel,
        path: `textures/${materialId}/${channel}.png`,
        checksum: await sha256Hex(bytes),
        width: size,
        height: size,
        bitDepth: 8,
        colorSpace: channelColorSpace[channel],
        interpretation: channel === 'normal' ? 'OpenGL tangent-space normalized RGB' : channel === 'metallic-roughness' ? 'glTF packed: G=roughness, B=metallic' : channel === 'metallic' ? 'linear scalar in RGB' : channel === 'roughness' ? 'linear perceptual roughness in RGB' : channel === 'ambient-occlusion' ? 'linear occlusion in RGB' : 'RGBA color',
        recipeVersion: TEXTURE_RECIPE_VERSION,
        seed: channelSeed,
        pixelChecksum: await sha256Hex(pixels)
      };
      textures.push({ record, bytes });
    }
    return {
      record: {
        id: materialId,
        baseMaterialRecipe: input.baseMaterialRecipe,
        family: recipe.family,
        selection: structuredClone(input.selection),
        applicableAssetState: input.selection.assetState,
        seed,
        recipeVersion: MATERIAL_RECIPE_VERSION,
        textureRecipeVersion: TEXTURE_RECIPE_VERSION,
        desiredTexelDensityPixelsPerMeter: densityPolicy.target,
        textureResolution: { width: size, height: size },
        oneMeterTilingDeclaration: { worldTileMeters: 1, repeatsPerMeter: 1 },
        texelDensityPolicy: { version: 'material-role-density-v1', allowedTolerance: densityPolicy.tolerance, outsidePolicyDisposition: densityPolicy.disposition },
        channels: textures.map((texture) => texture.record)
      },
      textures
    };
  }));
}

export async function assertProductionMaterialIntegrity(materials: ProductionMaterialAsset[]): Promise<void> {
  const paths = new Set<string>();
  const ids = new Set<string>();
  for (const material of materials) {
    if (ids.has(material.record.id)) throw new Error(`Duplicate material-instance ID ${material.record.id}.`);
    ids.add(material.record.id);
    if (material.record.id !== productionMaterialInstanceId(material.record.baseMaterialRecipe, material.record.selection)) throw new Error(`Material identity is not canonical for ${material.record.id}.`);
    if (material.record.applicableAssetState !== material.record.selection.assetState) throw new Error(`Material state identity differs for ${material.record.id}.`);
    if (material.record.recipeVersion !== MATERIAL_RECIPE_VERSION || material.record.textureRecipeVersion !== TEXTURE_RECIPE_VERSION) throw new Error(`Material recipe version differs for ${material.record.id}.`);
    if (material.record.textureResolution.width < 16 || material.record.textureResolution.height < 16
      || material.record.oneMeterTilingDeclaration.worldTileMeters !== 1
      || material.record.oneMeterTilingDeclaration.repeatsPerMeter !== 1
      || material.record.desiredTexelDensityPixelsPerMeter <= 0) throw new Error(`Texel-density declaration is invalid for ${material.record.id}.`);
    if (stableStringify(material.record.channels) !== stableStringify(material.textures.map((texture) => texture.record))) throw new Error(`Material channel count or inventory differs for ${material.record.id}.`);
    const expectedChannels = channelsFor(recipes[material.record.baseMaterialRecipe]!);
    const actualChannels = material.record.channels.map((channel) => channel.channel);
    if (new Set(actualChannels).size !== actualChannels.length || stableStringify(actualChannels) !== stableStringify(expectedChannels)) throw new Error(`Material channel set differs for ${material.record.id}.`);
    for (const texture of material.textures) {
      if (paths.has(texture.record.path)) throw new Error(`Duplicate texture path ${texture.record.path}.`);
      paths.add(texture.record.path);
      if (texture.record.materialId !== material.record.id) throw new Error(`Foreign material record at ${texture.record.path}.`);
      if (texture.record.path !== `textures/${material.record.id}/${texture.record.channel}.png`) throw new Error(`Texture path is not canonical at ${texture.record.path}.`);
      if (texture.record.recipeVersion !== TEXTURE_RECIPE_VERSION || texture.record.seed !== mixSeed(material.record.seed, `${material.record.id}:${texture.record.channel}:${TEXTURE_RECIPE_VERSION}`)) throw new Error(`Texture recipe identity differs at ${texture.record.path}.`);
      if (await sha256Hex(texture.bytes) !== texture.record.checksum) throw new Error(`Texture bytes changed after manifest creation: ${texture.record.path}.`);
      const decoded = await decodePngRgbaPortable(texture.bytes);
      if (decoded.width !== texture.record.width || decoded.height !== texture.record.height) throw new Error(`Texture dimensions differ at ${texture.record.path}.`);
      if (await sha256Hex(decoded.pixels) !== texture.record.pixelChecksum) throw new Error(`Texture pixels differ at ${texture.record.path}.`);
      if (channelColorSpace[texture.record.channel] !== texture.record.colorSpace) throw new Error(`Texture color space is invalid at ${texture.record.path}.`);
      let grayscalePixels = 0;
      let normalLikePixels = 0;
      const pixelCount = decoded.pixels.length / 4;
      for (let offset = 0; offset < decoded.pixels.length; offset += 4) {
        const [red, green, blue] = [decoded.pixels[offset]!, decoded.pixels[offset + 1]!, decoded.pixels[offset + 2]!];
        if (red === green && green === blue) grayscalePixels += 1;
        const normalLength = Math.hypot(red / 127.5 - 1, green / 127.5 - 1, blue / 127.5 - 1);
        if (blue >= 192 && normalLength >= 0.75 && normalLength <= 1.25) normalLikePixels += 1;
        if (['roughness', 'metallic', 'ambient-occlusion'].includes(texture.record.channel) && (red !== green || green !== blue)) throw new Error(`Scalar texture is not grayscale at ${texture.record.path}.`);
        if (texture.record.channel === 'normal') {
          if (normalLength < 0.75 || normalLength > 1.25 || blue < 128) throw new Error(`Normal texture is not a plausible tangent-space vector field at ${texture.record.path}.`);
        }
      }
      if ((texture.record.channel === 'base-color' || texture.record.channel === 'emissive') && grayscalePixels / pixelCount > 0.98) throw new Error(`Scalar texture masquerades as color at ${texture.record.path}.`);
      if (texture.record.channel === 'base-color' && normalLikePixels / pixelCount > 0.9) throw new Error(`Normal texture masquerades as color at ${texture.record.path}.`);
    }
  }
}
