import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { AssetCandidate, AssetFamilySpec, GeometryMetrics, LodLevel, ProductionAssetState, ProductionSelection, QualityProfile, ResolvedDetailProfile } from '../types';
import { assertSupportedGenerator, assertSupportedLegacyGenerator, generatorCapabilityManifest, legacyGeneratorCapabilityManifest } from './generators';
import { curveSegments, radialSegments, repeatedDetailCount, resolveDetailProfile, resolveLegacyDetailProfile, surfaceSegmentCount } from './lodPolicy';
import { productionMaterialInstanceId, productionVariantKey } from './productionSelection';
import { assertHandheldCandidate } from './handheldGrammar';
import { createGrammarHandheldGeometry } from './handheldGeometry';

interface MaterialSet {
  wood: THREE.MeshStandardMaterial;
  woodDark: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
  stone: THREE.MeshStandardMaterial;
  binding: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  cloth: THREE.MeshStandardMaterial;
  skin: THREE.MeshStandardMaterial;
}

function materialColor(variantKey: string, colorBias: number) {
  const lower = variantKey.toLowerCase();
  if (lower.includes('crystal') || lower.includes('star')) return new THREE.Color().setHSL(0.68 + colorBias * 0.08, 0.62, 0.56);
  if (lower.includes('ember') || lower.includes('fire')) return new THREE.Color().setHSL(0.035, 0.84, 0.48);
  if (lower.includes('steel')) return new THREE.Color(0x9da8ad);
  if (lower.includes('iron')) return new THREE.Color(0x596267);
  if (lower.includes('copper') || lower.includes('bronze')) return new THREE.Color(0x9b5a32);
  if (lower.includes('stone')) return new THREE.Color(0x777b79);
  return new THREE.Color().setHSL(0.08 + colorBias * 0.04, 0.48, 0.35);
}

function bindMaterial(material: THREE.MeshStandardMaterial, materialId: string): THREE.MeshStandardMaterial {
  material.userData = {
    materialRecipeId: materialId,
    textureBindings: {
      baseColor: `textures/${materialId}/base-color.png`,
      normal: `textures/${materialId}/normal.png`,
      roughness: `textures/${materialId}/roughness.png`,
      metallic: `textures/${materialId}/metallic.png`,
      ambientOcclusion: `textures/${materialId}/ambient-occlusion.png`,
      metallicRoughness: `textures/${materialId}/metallic-roughness.png`
    }
  };
  return material;
}

function createMaterials(variantKey: string, candidate: AssetCandidate, archetype: string, selection?: ProductionSelection): MaterialSet {
  const roughness = candidate.parameters.roughness;
  const construction = selection && 'construction' in selection ? selection.construction : undefined;
  const primary = construction === 'forged-steel' ? new THREE.Color(0x9da8ad)
    : construction === 'forged-iron' ? new THREE.Color(0x596267)
      : construction === 'bound-stone' ? new THREE.Color(0x777b79)
        : materialColor(variantKey, candidate.parameters.colorBias);
  const isMetal = construction ? construction !== 'bound-stone' : /iron|steel|copper|bronze|metal|crystal/.test(variantKey.toLowerCase());
  const woodId = archetype === 'axe' ? 'hardwood' : archetype === 'beacon' ? 'beacon-trim' : 'rough-structural-wood';
  const metalId = archetype === 'beacon' ? 'beacon-trim' : construction === 'forged-steel' || (!construction && /steel/.test(variantKey)) ? 'forged-steel' : 'forged-iron';
  const stoneId = archetype === 'beacon' ? 'beacon-base' : 'chipped-stone';
  const instance = (base: string) => selection ? productionMaterialInstanceId(base, selection) : base;
  const accentId = instance(archetype === 'beacon' ? 'beacon-core' : metalId);
  return {
    wood: bindMaterial(new THREE.MeshStandardMaterial({ name: instance(woodId), color: 0x704521, roughness: Math.min(0.92, roughness + 0.16), metalness: 0 }), instance(woodId)),
    woodDark: bindMaterial(new THREE.MeshStandardMaterial({ name: `${instance(woodId)}-dark`, color: 0x3d2515, roughness: 0.82, metalness: 0 }), instance(woodId)),
    metal: bindMaterial(new THREE.MeshStandardMaterial({ name: instance(metalId), color: primary, roughness: isMetal ? Math.max(0.2, roughness - 0.2) : roughness, metalness: isMetal ? 0.78 : 0.08 }), instance(metalId)),
    stone: bindMaterial(new THREE.MeshStandardMaterial({ name: instance(stoneId), color: primary, roughness: Math.max(0.66, roughness), metalness: 0.02, flatShading: true }), instance(stoneId)),
    binding: bindMaterial(new THREE.MeshStandardMaterial({ name: instance('binding'), color: 0x49321f, roughness: 0.86, metalness: 0 }), instance('binding')),
    accent: bindMaterial(new THREE.MeshStandardMaterial({ name: selection ? `${accentId}-accent` : accentId, color: primary.clone().offsetHSL(0.03, 0.08, 0.08), roughness: 0.28, metalness: isMetal ? 0.62 : 0.1, emissive: archetype === 'beacon' ? new THREE.Color(0x1a8bc2) : variantKey.includes('crystal') ? primary.clone().multiplyScalar(0.16) : new THREE.Color(0x000000), emissiveIntensity: archetype === 'beacon' ? 2 : 0 }), accentId),
    cloth: new THREE.MeshStandardMaterial({ name: 'cloth', color: 0xddd2b2, roughness: 0.92, metalness: 0, side: THREE.DoubleSide }),
    skin: new THREE.MeshStandardMaterial({ name: 'skin', color: 0xb98362, roughness: 0.68, metalness: 0 })
  };
}

function socket(group: THREE.Group, name: string, x: number, y: number, z: number): void {
  const point = new THREE.Object3D();
  point.name = `socket_${name}`;
  point.position.set(x, y, z);
  point.userData = { socket: true, purpose: name };
  group.add(point);
}

function collider(
  group: THREE.Group,
  name: string,
  role: string,
  type: 'box' | 'capsule' | 'cylinder',
  position: THREE.Vector3,
  size: THREE.Vector3,
  policy: string,
  sourceState: ProductionAssetState
): void {
  const marker = new THREE.Object3D();
  marker.name = `collider_${name}`;
  marker.position.copy(position);
  marker.userData = {
    collider: true,
    colliderType: type,
    purpose: name,
    role,
    size: { x: Number(size.x.toFixed(5)), y: Number(size.y.toFixed(5)), z: Number(size.z.toFixed(5)) },
    policy,
    sourceState,
    lodIndependent: true
  };
  group.add(marker);
}

function mesh(sourceGeometry: THREE.BufferGeometry, material: THREE.Material, name: string): THREE.Mesh {
  let geometry = sourceGeometry;
  if (!geometry.getIndex()) {
    const indexed = mergeVertices(geometry, 1e-6);
    geometry.dispose();
    geometry = indexed;
  }
  geometry.computeVertexNormals();
  if (geometry.getIndex() && geometry.getAttribute('position') && geometry.getAttribute('normal') && geometry.getAttribute('uv')) {
    geometry.computeTangents();
    const tangents = geometry.getAttribute('tangent');
    const normals = geometry.getAttribute('normal');
    for (let index = 0; index < tangents.count; index += 1) {
      let x = tangents.getX(index); let y = tangents.getY(index); let z = tangents.getZ(index); const sourceW = tangents.getW(index);
      const length = Math.hypot(x, y, z);
      if (![x, y, z].every(Number.isFinite) || length < 1e-8) {
        const normal = new THREE.Vector3(normals.getX(index), normals.getY(index), normals.getZ(index)).normalize();
        const reference = Math.abs(normal.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
        const fallback = reference.cross(normal).normalize();
        x = fallback.x; y = fallback.y; z = fallback.z;
      } else {
        x /= length; y /= length; z /= length;
      }
      tangents.setXYZW(index, x, y, z, sourceW < 0 ? -1 : 1);
    }
  }
  const output = new THREE.Mesh(geometry, material);
  output.name = name;
  output.castShadow = true;
  output.receiveShadow = true;
  return output;
}

function capsuleGeometry(radius: number, length: number, capSegments: number, radialSegments: number): THREE.CapsuleGeometry {
  const geometry = new THREE.CapsuleGeometry(radius, length, capSegments, radialSegments);
  const positions = geometry.getAttribute('position');
  const source = geometry.getIndex();
  if (!positions || !source) return geometry;

  const indices: number[] = [];
  for (let triangle = 0; triangle < source.count / 3; triangle += 1) {
    const a = source.getX(triangle * 3);
    const b = source.getX(triangle * 3 + 1);
    const c = source.getX(triangle * 3 + 2);
    const ax = positions.getX(a); const ay = positions.getY(a); const az = positions.getZ(a);
    const abx = positions.getX(b) - ax; const aby = positions.getY(b) - ay; const abz = positions.getZ(b) - az;
    const acx = positions.getX(c) - ax; const acy = positions.getY(c) - ay; const acz = positions.getZ(c) - az;
    const crossX = aby * acz - abz * acy;
    const crossY = abz * acx - abx * acz;
    const crossZ = abx * acy - aby * acx;
    if (crossX * crossX + crossY * crossY + crossZ * crossZ > 1e-16) indices.push(a, b, c);
  }
  geometry.setIndex(indices);
  return geometry;
}

function extrudedPolygon(points: Array<[number, number]>, depth: number, bevel: number, profile: ResolvedDetailProfile): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (const [x, y] of points.slice(1)) shape.lineTo(x, y);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: bevel > 0 && profile.settings.includeBevel,
    bevelSegments: Math.max(1, profile.settings.bevelSegments),
    bevelSize: Math.min(bevel, depth * 0.35),
    bevelThickness: Math.min(bevel, depth * 0.3),
    curveSegments: curveSegments(profile, 4, 1)
  });
  geometry.center();
  return geometry;
}

function createAxe(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, variantKey: string, profile: ResolvedDetailProfile, selection?: ProductionSelection): void {
  const p = candidate.parameters;
  const length = p.length;
  const headY = length * 0.32;
  const handle = mesh(new THREE.CylinderGeometry(p.handleRadius * 0.86, p.handleRadius * 1.08, length, radialSegments(profile, 14)), materials.wood, 'haft');
  handle.rotation.z = p.curvature * 0.04;
  group.add(handle);

  const width = p.width * p.headScale;
  const height = width * (0.68 + p.silhouetteWeight * 0.18);
  const construction = selection && 'construction' in selection ? selection.construction : undefined;
  const condition = selection && 'construction' in selection ? selection.condition : undefined;
  const isStone = construction ? construction === 'bound-stone' : /stone|bound/.test(variantKey);
  const isSteel = construction ? construction === 'forged-steel' : /steel/.test(variantKey);
  const weathered = condition ? condition === 'weathered' : /weathered/.test(variantKey);
  const used = condition ? condition !== 'new' : /used|weathered/.test(variantKey);
  const chip = isStone ? (weathered ? 0.12 : used ? 0.07 : 0.035) : 0;
  const points: Array<[number, number]> = [
    [-width * 0.34, -height * 0.34],
    [-width * 0.08, -height * 0.4],
    [width * (0.3 - chip), -height * 0.26],
    [width * (0.46 - chip * 0.4), -height * (0.14 + chip)],
    [width * 0.54, height * 0.02],
    [width * (0.38 - chip * 0.35), height * (0.4 - chip)],
    [-width * 0.08, height * 0.34],
    [-width * 0.34, height * 0.2]
  ];
  const headMaterial = isStone ? materials.stone : materials.metal;
  const head = mesh(extrudedPolygon(points, p.thickness * (isStone ? 1.08 : isSteel ? 0.82 : 0.94), p.bevel * (isSteel ? 0.78 : 0.45), profile), headMaterial, isStone ? 'knapped-stone-head' : isSteel ? 'refined-forged-head' : 'rough-forged-head');
  head.position.set(width * 0.08, headY, 0);
  head.rotation.z = (p.symmetry - 0.9) * 0.12;
  group.add(head);

  if (isStone) {
    const seating = mesh(new THREE.BoxGeometry(p.handleRadius * 1.9, height * 0.42, p.thickness * 1.18), materials.woodDark, 'haft-seating-notch');
    seating.position.set(-width * 0.12, headY, 0);
    group.add(seating);
    for (let index = 0; index < repeatedDetailCount(profile, 6); index += 1) {
      const wrap = mesh(new THREE.TorusGeometry(p.handleRadius * 1.42, p.handleRadius * 0.17, radialSegments(profile, 6, 8), radialSegments(profile, 16, 8)), materials.binding, `physical-binding-${index + 1}`);
      wrap.rotation.x = Math.PI / 2;
      wrap.rotation.y = (index % 2 === 0 ? 1 : -1) * 0.12;
      wrap.position.y = headY - 0.14 - index * 0.03;
      group.add(wrap);
    }
  } else {
    const eye = mesh(new THREE.CylinderGeometry(p.handleRadius * (isSteel ? 1.42 : 1.55), p.handleRadius * (isSteel ? 1.42 : 1.62), p.thickness * 1.55, radialSegments(profile, isSteel ? 18 : 12)), materials.metal, 'forged-eye-socket');
    eye.rotation.x = Math.PI / 2;
    eye.position.set(-width * 0.15, headY, 0);
    group.add(eye);
    const wedge = mesh(new THREE.BoxGeometry(p.handleRadius * 1.2, p.handleRadius * 0.36, p.thickness * 0.88), materials.woodDark, 'haft-wedge');
    wedge.position.set(-width * 0.15, headY + height * 0.15, 0);
    group.add(wedge);
    if (profile.settings.includeSupportDetails) {
      const bevel = mesh(new THREE.BoxGeometry(width * 0.11, height * 0.72, p.thickness * 0.92), isSteel ? materials.accent : materials.metal, 'controlled-cutting-bevel');
      bevel.position.set(width * 0.44, headY, 0);
      bevel.rotation.z = -0.06;
      group.add(bevel);
    }
  }
  const grip = mesh(new THREE.CylinderGeometry(p.handleRadius * 1.08, p.handleRadius * 1.08, length * 0.26, radialSegments(profile, 14)), materials.binding, 'grip');
  grip.position.y = -length * 0.32;
  group.add(grip);
  if (p.ornamentation > 0.35 && profile.settings.includeOrnament) {
    const pommel = mesh(new THREE.SphereGeometry(p.handleRadius * 1.35, radialSegments(profile, 12), curveSegments(profile, 8)), materials.accent, 'pommel');
    pommel.position.y = -length * 0.5;
    group.add(pommel);
  }
  socket(group, 'grip-primary', 0, -length * 0.12, 0);
  socket(group, 'impact-edge', width * 0.48, headY, 0);
}

function createSword(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const length = p.length * 1.1;
  const bladeLength = length * 0.72;
  const bladeWidth = p.width * 0.28;
  const blade = mesh(extrudedPolygon([
    [-bladeWidth * 0.52, -bladeLength * 0.5],
    [bladeWidth * 0.52, -bladeLength * 0.5],
    [bladeWidth * 0.36, bladeLength * 0.34],
    [0, bladeLength * 0.5],
    [-bladeWidth * 0.36, bladeLength * 0.34]
  ], p.thickness * 0.42, p.bevel * 0.45, profile), materials.metal, 'blade');
  blade.position.y = length * 0.17;
  group.add(blade);
  const guard = mesh(new THREE.BoxGeometry(p.width * 0.72, p.handleRadius * 0.38, p.thickness * 1.7), materials.accent, 'guard');
  guard.position.y = -length * 0.2;
  group.add(guard);
  const grip = mesh(new THREE.CylinderGeometry(p.handleRadius, p.handleRadius, length * 0.22, radialSegments(profile, 14)), materials.binding, 'grip');
  grip.position.y = -length * 0.34;
  group.add(grip);
  if (profile.settings.includeSecondaryParts) {
    const pommel = mesh(new THREE.SphereGeometry(p.handleRadius * 1.3, radialSegments(profile, 12), curveSegments(profile, 8)), materials.metal, 'pommel');
    pommel.position.y = -length * 0.47;
    group.add(pommel);
  }
  socket(group, 'grip-primary', 0, -length * 0.34, 0);
  socket(group, 'blade-tip', 0, length * 0.67, 0);
}

function createPickaxe(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const length = p.length;
  group.add(mesh(new THREE.CylinderGeometry(p.handleRadius, p.handleRadius * 1.1, length, radialSegments(profile, 14)), materials.wood, 'haft'));
  const center = mesh(new THREE.CylinderGeometry(p.handleRadius * 1.5, p.handleRadius * 1.5, p.width * 0.48, radialSegments(profile, 12)), materials.metal, 'head-center');
  center.rotation.z = Math.PI / 2;
  center.position.y = length * 0.34;
  group.add(center);
  for (const side of [-1, 1]) {
    const point = mesh(new THREE.ConeGeometry(p.thickness * 0.62, p.width * 0.5, radialSegments(profile, 12)), materials.metal, side < 0 ? 'pick-left' : 'pick-right');
    point.rotation.z = side * Math.PI / 2;
    point.position.set(side * p.width * 0.48, length * 0.34, 0);
    group.add(point);
  }
  socket(group, 'grip-primary', 0, -length * 0.14, 0);
}

function createHammer(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  group.add(mesh(new THREE.CylinderGeometry(p.handleRadius, p.handleRadius * 1.08, p.length, radialSegments(profile, 14)), materials.wood, 'haft'));
  const head = mesh(new THREE.BoxGeometry(p.width * 0.84, p.width * 0.3, p.thickness * 1.55), materials.metal, 'hammer-head');
  head.position.y = p.length * 0.35;
  group.add(head);
  const face = mesh(new THREE.CylinderGeometry(p.width * 0.17, p.width * 0.17, p.width * 0.18, radialSegments(profile, 14)), materials.accent, 'impact-face');
  face.rotation.z = Math.PI / 2;
  face.position.set(p.width * 0.48, p.length * 0.35, 0);
  group.add(face);
  socket(group, 'grip-primary', 0, -p.length * 0.14, 0);
  socket(group, 'impact-face', p.width * 0.56, p.length * 0.35, 0);
}

function createSpear(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const length = p.length * 1.75;
  group.add(mesh(new THREE.CylinderGeometry(p.handleRadius * 0.7, p.handleRadius * 0.78, length, radialSegments(profile, 12)), materials.wood, 'shaft'));
  const head = mesh(new THREE.ConeGeometry(p.width * 0.18, p.width * 0.7, 4), materials.metal, 'spear-head');
  head.position.y = length * 0.55;
  head.rotation.y = Math.PI / 4;
  group.add(head);
  if (profile.settings.includeSecondaryParts) {
    const counter = mesh(new THREE.ConeGeometry(p.width * 0.1, p.width * 0.28, radialSegments(profile, 10)), materials.accent, 'counterweight');
    counter.rotation.z = Math.PI;
    counter.position.y = -length * 0.54;
    group.add(counter);
  }
  socket(group, 'grip-primary', 0, -length * 0.08, 0);
  socket(group, 'grip-secondary', 0, length * 0.1, 0);
  socket(group, 'tip', 0, length * 0.75, 0);
}

function createShield(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const radius = p.width * 0.72;
  const body = mesh(new THREE.CylinderGeometry(radius, radius, p.thickness, radialSegments(profile, 32)), materials.wood, 'shield-body');
  body.rotation.x = Math.PI / 2;
  group.add(body);
  if (profile.settings.includeSupportDetails) {
    const rim = mesh(new THREE.TorusGeometry(radius * 0.95, p.thickness * 0.16, radialSegments(profile, 8), radialSegments(profile, 32)), materials.metal, 'rim');
    group.add(rim);
  }
  // The boss defines the shield silhouette and attachment affordance, so retain a
  // progressively simplified version at every LOD instead of treating it as trim.
  const boss = mesh(new THREE.SphereGeometry(radius * 0.24, radialSegments(profile, 20), curveSegments(profile, 12), 0, Math.PI * 2, 0, Math.PI / 2), materials.metal, 'boss');
  boss.position.z = p.thickness * 0.48;
  group.add(boss);
  const grip = mesh(new THREE.CylinderGeometry(p.handleRadius, p.handleRadius, radius * 0.75, radialSegments(profile, 12)), materials.binding, 'grip');
  grip.rotation.z = Math.PI / 2;
  grip.position.z = -p.thickness * 0.65;
  group.add(grip);
  socket(group, 'grip-primary', 0, 0, -p.thickness * 0.65);
  socket(group, 'forearm-anchor', -radius * 0.28, 0, -p.thickness * 0.65);
}

function beam(material: THREE.Material, x: number, y: number, z: number, sx: number, sy: number, sz: number, name: string): THREE.Mesh {
  const output = mesh(new THREE.BoxGeometry(sx, sy, sz), material, name);
  output.position.set(x, y, z);
  return output;
}

function createFoundation(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile, state: ProductionAssetState): void {
  const p = candidate.parameters;
  const size = p.width;
  const frame = 0.14;
  const frameY = p.thickness / 2;
  group.add(beam(materials.woodDark, 0, frameY, -size / 2 + frame / 2, size, p.thickness, frame, 'frame-north'));
  group.add(beam(materials.woodDark, 0, frameY, size / 2 - frame / 2, size, p.thickness, frame, 'frame-south'));
  group.add(beam(materials.woodDark, -size / 2 + frame / 2, frameY, 0, frame, p.thickness, size, 'frame-west'));
  group.add(beam(materials.woodDark, size / 2 - frame / 2, frameY, 0, frame, p.thickness, size, 'frame-east'));
  if (state === 'construction-frame' && profile.lodLevel < 2) {
    const brace = beam(materials.woodDark, 0, frameY + p.thickness * 0.16, 0, frame * 0.72, p.thickness * 0.42, size * 1.18, 'frame-diagonal-a');
    brace.rotation.y = Math.PI / 4;
    group.add(brace);
    if (profile.lodLevel === 0) {
      const secondBrace = beam(materials.woodDark, 0, frameY + p.thickness * 0.16, 0, frame * 0.72, p.thickness * 0.42, size * 1.18, 'frame-diagonal-b');
      secondBrace.rotation.y = -Math.PI / 4;
      group.add(secondBrace);
    }
  }
  const targetBoards = profile.lodLevel === 2 ? 2 : surfaceSegmentCount(profile, 8, 2);
  const boardCount = state === 'construction-frame' ? 0 : state === 'damaged' ? Math.max(1, targetBoards - 2) : targetBoards;
  for (let index = 0; index < boardCount; index += 1) {
    const boardWidth = (size - frame * 2) / boardCount;
    const board = beam(materials.wood, -size / 2 + frame + boardWidth * (index + 0.5), p.thickness * 1.12, 0, boardWidth * 0.9, p.thickness * 0.35, size - frame * 2, `deck-${index + 1}`);
    if (state === 'damaged' && index === boardCount - 1) board.position.z += frame * 0.35;
    group.add(board);
  }
  socket(group, 'snap-north', 0, 0, -size / 2);
  socket(group, 'snap-east', size / 2, 0, 0);
  socket(group, 'snap-south', 0, 0, size / 2);
  socket(group, 'snap-west', -size / 2, 0, 0);
  socket(group, 'support-top', 0, p.thickness, 0);
}

function createWall(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile, variantKey: string, state: ProductionAssetState, selection?: ProductionSelection): void {
  const p = candidate.parameters;
  const width = p.width;
  const height = p.length;
  const post = Math.max(0.12, p.thickness * 0.72);
  group.add(beam(materials.woodDark, -width / 2 + post / 2, height / 2, 0, post, height, p.thickness, 'post-left'));
  group.add(beam(materials.woodDark, width / 2 - post / 2, height / 2, 0, post, height, p.thickness, 'post-right'));
  const targetRows = surfaceSegmentCount(profile, 7, 2);
  const rows = state === 'construction-frame' ? 0 : state === 'damaged' ? Math.max(1, targetRows - 2) : targetRows;
  for (let index = 0; index < rows; index += 1) {
    group.add(beam(materials.wood, 0, (index + 0.55) * (height / rows), 0, width - post * 1.5, height / rows * 0.82, p.thickness * 0.72, `infill-${index + 1}`));
  }
  if (profile.settings.includeSupportDetails) {
    const brace = beam(materials.woodDark, 0, height / 2, p.thickness * 0.5, width * 0.08, height * 0.94, p.thickness * 0.24, 'brace');
    brace.rotation.z = -Math.atan2(width * 0.8, height);
    group.add(brace);
  }
  const configuration = selection && 'configuration' in selection ? selection.configuration : undefined;
  if (configuration ? configuration === 'supported-wall' : /supported/.test(variantKey)) {
    for (const direction of [-1, 1]) {
      const support = beam(materials.woodDark, direction * width * 0.36, height * 0.28, p.thickness * 1.05, post * 0.78, height * 0.62, post * 0.78, `ground-support-${direction < 0 ? 'left' : 'right'}`);
      support.rotation.z = direction * 0.42;
      group.add(support);
    }
  }
  if (configuration ? configuration === 'corner-assembly' : /corner/.test(variantKey)) {
    const returnPost = beam(materials.woodDark, width / 2 - post / 2, height / 2, width * 0.34, post, height, width * 0.68, 'corner-return-post');
    group.add(returnPost);
    const returnRail = beam(materials.wood, width * 0.33, height * 0.55, width * 0.34, width * 0.66, post, p.thickness * 0.72, 'corner-return-rail');
    returnRail.rotation.y = Math.PI / 2;
    group.add(returnRail);
    socket(group, 'snap-corner-return', width / 2, height / 2, width * 0.68);
  }
  socket(group, 'snap-left', -width / 2, height / 2, 0);
  socket(group, 'snap-right', width / 2, height / 2, 0);
  socket(group, 'support-bottom', 0, 0, 0);
  socket(group, 'support-top', 0, height, 0);
}

function createBeacon(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, variantKey: string, profile: ResolvedDetailProfile, selection?: ProductionSelection): void {
  const p = candidate.parameters;
  const baseRadius = p.width * 0.42;
  const signalBeacon = selection && 'configuration' in selection ? selection.configuration === 'signal-beacon' : /crystal/.test(variantKey);
  const base = mesh(new THREE.CylinderGeometry(baseRadius, baseRadius * 1.12, p.thickness * 1.5, radialSegments(profile, 20)), signalBeacon ? materials.stone : materials.stone, 'base');
  base.position.y = p.thickness * 0.75;
  group.add(base);
  const pole = mesh(new THREE.CylinderGeometry(p.handleRadius * 1.25, p.handleRadius * 1.45, p.length * 0.72, radialSegments(profile, 14)), materials.woodDark, 'support');
  pole.position.y = p.thickness * 1.5 + p.length * 0.36;
  group.add(pole);
  if (profile.settings.includeSupportDetails) {
    const cage = mesh(new THREE.TorusGeometry(baseRadius * 0.58, p.thickness * 0.12, radialSegments(profile, 8), radialSegments(profile, 20)), materials.metal, 'crown');
    cage.rotation.x = Math.PI / 2;
    cage.position.y = p.thickness * 1.5 + p.length * 0.75;
    group.add(cage);
  }
  const signal = signalBeacon
    ? mesh(new THREE.OctahedronGeometry(baseRadius * 0.42, profile.lodLevel === 0 ? 1 : 0), materials.accent, 'signal-core')
    : mesh(new THREE.ConeGeometry(baseRadius * 0.34, baseRadius * 0.9, radialSegments(profile, 12)), materials.accent, 'signal-core');
  signal.position.y = p.thickness * 1.5 + p.length * 0.82;
  group.add(signal);
  socket(group, 'placement-root', 0, 0, 0);
  socket(group, 'effect-origin', 0, p.thickness * 1.5 + p.length * 0.82, 0);
}

function createCrate(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const w = p.width * 1.4;
  const h = p.length * 0.6;
  const d = p.thickness * 5;
  group.add(beam(materials.wood, 0, h / 2, 0, w, h, d, 'crate-body'));
  const frame = Math.max(0.06, w * 0.07);
  const xValues = profile.lodLevel === 2 ? [-w / 2 + frame / 2] : [-w / 2 + frame / 2, w / 2 - frame / 2];
  const zValues = profile.lodLevel === 0 ? [-d / 2 - frame * 0.12, d / 2 + frame * 0.12] : [d / 2 + frame * 0.12];
  for (const [xIndex, x] of xValues.entries()) {
    for (const [zIndex, z] of zValues.entries()) group.add(beam(materials.woodDark, x, h / 2, z, frame, h * 1.04, frame, `frame-post-${xIndex}-${zIndex}`));
  }
  const yValues = profile.lodLevel === 2 ? [h - frame / 2] : [frame / 2, h - frame / 2];
  for (const [index, y] of yValues.entries()) group.add(beam(materials.woodDark, 0, y, d / 2 + frame * 0.12, w, frame, frame, `frame-rail-${index}`));
  socket(group, 'placement-root', 0, 0, 0);
  socket(group, 'stack-top', 0, h, 0);
}

function createHumanoid(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const h = candidate.parameters.length;
  const torso = mesh(capsuleGeometry(h * 0.13, h * 0.28, curveSegments(profile, 6, 2), radialSegments(profile, 12, 4)), materials.cloth, 'torso');
  torso.position.y = h * 0.56;
  group.add(torso);
  const head = mesh(new THREE.SphereGeometry(h * 0.095, radialSegments(profile, 20, 5), curveSegments(profile, 14, 4)), materials.skin, 'head');
  head.scale.y = 1.12;
  head.position.y = h * 0.86;
  group.add(head);
  for (const side of [-1, 1]) {
    const arm = mesh(capsuleGeometry(h * 0.037, h * 0.26, curveSegments(profile, 5, 2), radialSegments(profile, 10, 4)), materials.skin, side < 0 ? 'arm-left' : 'arm-right');
    arm.position.set(side * h * 0.17, h * 0.56, 0);
    arm.rotation.z = side * 0.12;
    group.add(arm);
    const leg = mesh(capsuleGeometry(h * 0.047, h * 0.35, curveSegments(profile, 5, 2), radialSegments(profile, 10, 4)), materials.cloth, side < 0 ? 'leg-left' : 'leg-right');
    leg.position.set(side * h * 0.07, h * 0.22, 0);
    group.add(leg);
  }
  socket(group, 'hand-right', h * 0.17, h * 0.4, 0);
  socket(group, 'hand-left', -h * 0.17, h * 0.4, 0);
  socket(group, 'back', 0, h * 0.63, -h * 0.1);
  socket(group, 'hip', 0, h * 0.43, 0);
  socket(group, 'head', 0, h * 0.92, 0);
}

function createCanid(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const body = mesh(capsuleGeometry(p.thickness * 0.46, p.length * 0.42, curveSegments(profile, 6, 2), radialSegments(profile, 12, 4)), materials.cloth, 'body');
  body.rotation.z = Math.PI / 2;
  body.position.y = p.width * 0.5;
  group.add(body);
  const head = mesh(capsuleGeometry(p.thickness * 0.25, p.length * 0.14, curveSegments(profile, 5, 2), radialSegments(profile, 10, 4)), materials.cloth, 'head');
  head.rotation.z = Math.PI / 2;
  head.position.set(p.length * 0.34, p.width * 0.58, 0);
  group.add(head);
  for (const [xIndex, x] of [-p.length * 0.25, p.length * 0.23].entries()) {
    for (const [zIndex, z] of [-p.thickness * 0.23, p.thickness * 0.23].entries()) {
      const leg = mesh(capsuleGeometry(p.thickness * 0.1, p.width * 0.35, curveSegments(profile, 4, 2), radialSegments(profile, 8, 4)), materials.cloth, `leg-${xIndex}-${zIndex}`);
      leg.position.set(x, p.width * 0.2, z);
      group.add(leg);
    }
  }
  if (profile.settings.includeSecondaryParts) {
    const tail = mesh(new THREE.ConeGeometry(p.thickness * 0.13, p.length * 0.38, radialSegments(profile, 10)), materials.cloth, 'tail');
    tail.rotation.z = -Math.PI / 2.5;
    tail.position.set(-p.length * 0.48, p.width * 0.58, 0);
    group.add(tail);
  }
  socket(group, 'jaw', p.length * 0.48, p.width * 0.55, 0);
  socket(group, 'back', 0, p.width * 0.72, 0);
  socket(group, 'effect-origin', p.length * 0.34, p.width * 0.72, 0);
}

function createSloop(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const l = p.length;
  const h = p.thickness * 2.2;
  const w = p.width;
  const hull = mesh(extrudedPolygon([
    [-l * 0.5, h * 0.18],
    [-l * 0.38, -h * 0.45],
    [l * 0.28, -h * 0.48],
    [l * 0.5, h * 0.04],
    [l * 0.32, h * 0.38],
    [-l * 0.4, h * 0.36]
  ], w, p.bevel, profile), materials.woodDark, 'hull');
  hull.rotation.x = -Math.PI / 2;
  group.add(hull);
  const deck = beam(materials.wood, 0, h * 0.35, 0, l * 0.72, h * 0.12, w * 0.78, 'deck');
  group.add(deck);
  const mast = mesh(new THREE.CylinderGeometry(p.handleRadius * 1.2, p.handleRadius * 1.5, l * 0.72, radialSegments(profile, 14)), materials.woodDark, 'mast');
  mast.position.y = l * 0.38;
  group.add(mast);
  if (profile.settings.includeSecondaryParts) {
    const sailGeometry = new THREE.PlaneGeometry(l * 0.36, l * 0.48, profile.settings.surfaceSegments, profile.settings.structuralSegments);
    const sail = mesh(sailGeometry, materials.cloth, 'sail');
    sail.position.set(l * 0.18, l * 0.42, 0);
    group.add(sail);
  }
  socket(group, 'helm', -l * 0.28, h * 0.58, 0);
  socket(group, 'mast-base', 0, h * 0.4, 0);
  socket(group, 'rudder', -l * 0.48, 0, 0);
  socket(group, 'weapon-port', 0, h * 0.44, -w * 0.45);
  socket(group, 'weapon-starboard', 0, h * 0.44, w * 0.45);
}

function createCannon(group: THREE.Group, candidate: AssetCandidate, materials: MaterialSet, profile: ResolvedDetailProfile): void {
  const p = candidate.parameters;
  const barrel = mesh(new THREE.CylinderGeometry(p.thickness * 0.7, p.thickness * 0.9, p.length * 0.72, radialSegments(profile, 18)), materials.metal, 'barrel');
  barrel.rotation.z = Math.PI / 2;
  barrel.position.y = p.width * 0.42;
  group.add(barrel);
  const carriage = beam(materials.woodDark, 0, p.width * 0.18, 0, p.length * 0.48, p.width * 0.2, p.width * 0.52, 'carriage');
  group.add(carriage);
  for (const [xIndex, x] of [-p.length * 0.16, p.length * 0.16].entries()) {
    for (const [zIndex, z] of [-p.width * 0.34, p.width * 0.34].entries()) {
      const wheel = mesh(new THREE.CylinderGeometry(p.width * 0.13, p.width * 0.13, p.thickness * 0.34, radialSegments(profile, 16)), materials.wood, `wheel-${xIndex}-${zIndex}`);
      wheel.rotation.x = Math.PI / 2;
      wheel.position.set(x, p.width * 0.12, z);
      group.add(wheel);
    }
  }
  socket(group, 'muzzle', p.length * 0.4, p.width * 0.42, 0);
  socket(group, 'mount', 0, 0, 0);
  socket(group, 'crew-load', -p.length * 0.42, p.width * 0.32, 0);
  socket(group, 'crew-fire', -p.length * 0.2, p.width * 0.32, p.width * 0.5);
}

function buildRenderableGroup(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  variantKey: string,
  profile: ResolvedDetailProfile,
  state: ProductionAssetState,
  selection?: ProductionSelection
): THREE.Group {
  const group = new THREE.Group();
  group.name = `${spec.family.familySlug}__${variantKey}`;
  const materials = createMaterials(variantKey, candidate, spec.family.classification.archetype, selection);
  const archetype = spec.family.classification.archetype;
  if (candidate.grammar) {
    createGrammarHandheldGeometry({ group, candidate, materials, profile, variantKey, selection, mesh, socket,
      legacyAxe: () => createAxe(group, candidate, materials, variantKey, profile, selection) });
  } else switch (archetype) {
    case 'axe': createAxe(group, candidate, materials, variantKey, profile, selection); break;
    case 'sword': createSword(group, candidate, materials, profile); break;
    case 'pickaxe': createPickaxe(group, candidate, materials, profile); break;
    case 'hammer': createHammer(group, candidate, materials, profile); break;
    case 'spear': createSpear(group, candidate, materials, profile); break;
    case 'shield': createShield(group, candidate, materials, profile); break;
    case 'foundation': createFoundation(group, candidate, materials, profile, state); break;
    case 'wall': createWall(group, candidate, materials, profile, variantKey, state, selection); break;
    case 'beacon': createBeacon(group, candidate, materials, variantKey, profile, selection); break;
    case 'crate': createCrate(group, candidate, materials, profile); break;
    case 'humanoid': createHumanoid(group, candidate, materials, profile); break;
    case 'canid': createCanid(group, candidate, materials, profile); break;
    case 'sloop': createSloop(group, candidate, materials, profile); break;
    case 'cannon': createCannon(group, candidate, materials, profile); break;
    default: throw new Error(`Generator capability ${profile.physicalClass} has no geometry implementation for ${archetype}.`);
  }
  const usedMaterials = new Set<THREE.Material>();
  group.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    const childMaterials = Array.isArray(child.material) ? child.material : [child.material];
    childMaterials.forEach((material) => usedMaterials.add(material));
  });
  Object.values(materials).forEach((material) => {
    if (!usedMaterials.has(material)) material.dispose();
  });
  return group;
}

function shiftChildren(group: THREE.Group, offset: THREE.Vector3): void {
  for (const child of group.children) child.position.add(offset);
}

export function resolveProductionPivotPolicy(archetype: string): 'bounds-center' | 'handheld-grip-origin-v1' | 'modular-lower-grid-v1' | 'placeable-ground-origin-v1' {
  const capability = assertSupportedGenerator(archetype);
  if (capability.stage !== 'realtime-production') return 'bounds-center';
  if (archetype === 'axe') return 'handheld-grip-origin-v1';
  if (archetype === 'foundation' || archetype === 'wall') return 'modular-lower-grid-v1';
  return 'placeable-ground-origin-v1';
}

function attachProductionColliders(group: THREE.Group, candidate: AssetCandidate, archetype: string, state: ProductionAssetState): string {
  const p = candidate.parameters;
  if (archetype === 'axe') {
    const gripOffset = p.length * 0.12;
    collider(group, 'haft', 'gameplay-haft', 'capsule', new THREE.Vector3(0, gripOffset, 0), new THREE.Vector3(p.handleRadius * 2.2, p.length, p.handleRadius * 2.2), 'handheld-compound-collider-v1', state);
    collider(group, 'head', 'gameplay-head', 'box', new THREE.Vector3(p.width * 0.08, p.length * 0.44, 0), new THREE.Vector3(p.width * p.headScale, p.width * 0.8, p.thickness * 1.35), 'handheld-compound-collider-v1', state);
    return 'handheld-compound-collider-v1';
  }
  if (archetype === 'foundation') {
    const size = p.width;
    const frame = 0.14;
    collider(group, 'frame-north', 'structural-frame', 'box', new THREE.Vector3(0, p.thickness / 2, -size / 2 + frame / 2), new THREE.Vector3(size, p.thickness, frame), 'modular-compound-collider-v1', state);
    collider(group, 'frame-south', 'structural-frame', 'box', new THREE.Vector3(0, p.thickness / 2, size / 2 - frame / 2), new THREE.Vector3(size, p.thickness, frame), 'modular-compound-collider-v1', state);
    collider(group, 'frame-west', 'structural-frame', 'box', new THREE.Vector3(-size / 2 + frame / 2, p.thickness / 2, 0), new THREE.Vector3(frame, p.thickness, size), 'modular-compound-collider-v1', state);
    collider(group, 'frame-east', 'structural-frame', 'box', new THREE.Vector3(size / 2 - frame / 2, p.thickness / 2, 0), new THREE.Vector3(frame, p.thickness, size), 'modular-compound-collider-v1', state);
    return 'modular-compound-collider-v1';
  }
  if (archetype === 'wall') {
    const post = Math.max(0.12, p.thickness * 0.72);
    collider(group, 'post-left', 'structural-post', 'box', new THREE.Vector3(-p.width / 2 + post / 2, p.length / 2, 0), new THREE.Vector3(post, p.length, p.thickness), 'modular-compound-collider-v1', state);
    collider(group, 'post-right', 'structural-post', 'box', new THREE.Vector3(p.width / 2 - post / 2, p.length / 2, 0), new THREE.Vector3(post, p.length, p.thickness), 'modular-compound-collider-v1', state);
    collider(group, 'infill', 'structural-infill', 'box', new THREE.Vector3(0, p.length / 2, 0), new THREE.Vector3(p.width - post * 2, p.length * 0.92, p.thickness * 0.72), 'modular-compound-collider-v1', state);
    return 'modular-compound-collider-v1';
  }
  const baseRadius = p.width * 0.42;
  collider(group, 'base', 'placement-base', 'cylinder', new THREE.Vector3(0, p.thickness * 0.75, 0), new THREE.Vector3(baseRadius * 2.24, p.thickness * 1.5, baseRadius * 2.24), 'beacon-base-support-collider-v1', state);
  collider(group, 'support', 'physical-support', 'capsule', new THREE.Vector3(0, p.thickness * 1.5 + p.length * 0.36, 0), new THREE.Vector3(p.handleRadius * 2.9, p.length * 0.72, p.handleRadius * 2.9), 'beacon-base-support-collider-v1', state);
  return 'beacon-base-support-collider-v1';
}

function attachGrammarAxeColliders(group: THREE.Group, canonical: THREE.Group, state: ProductionAssetState): string {
  const policy = 'handheld-grammar-compound-collider-v1';
  // Expand measured LOD0 dimensions by 4% to cover radial discretization at lower LODs.
  if (canonical !== group) {
    const grip = canonical.getObjectByName('socket_grip-primary');
    if (!grip) throw new Error('Grammar axe requires a canonical grip marker.');
    shiftChildren(canonical, grip.position.clone().multiplyScalar(-1));
  }
  canonical.updateMatrixWorld(true);
  for (const [name, roles] of [['haft', ['haft', 'grip', 'pommel']], ['head', ['head', 'support']]] as const) {
    const bounds = new THREE.Box3();
    canonical.traverse((child) => {
      if (!(child instanceof THREE.Mesh) || !(roles as readonly string[]).includes(String(child.userData.structuralRole))) return;
      bounds.union(new THREE.Box3().setFromObject(child));
    });
    if (bounds.isEmpty()) throw new Error(`Grammar axe is missing physical ${name} geometry.`);
    collider(group, name, `gameplay-${name}`, 'box', bounds.getCenter(new THREE.Vector3()), bounds.getSize(new THREE.Vector3()).multiplyScalar(1.04), policy, state);
  }
  return policy;
}

export function createAssetObject(
  spec: AssetFamilySpec,
  candidate: AssetCandidate,
  requestedVariantKey?: string,
  lodLevel: LodLevel = 0,
  detailProfile?: ResolvedDetailProfile,
  assetState?: ProductionAssetState,
  productionSelection?: ProductionSelection
): THREE.Group {
  assertHandheldCandidate(spec, candidate);
  const variantKey = requestedVariantKey ?? spec.generation.representativeVariants[0];
  if (!variantKey) throw new Error('A declared representative variant is required to generate geometry.');
  if (productionSelection && productionVariantKey(productionSelection) !== variantKey) throw new Error('Production variant key does not match its typed selection.');
  if (productionSelection && productionSelection.assetState !== assetState) throw new Error('Production asset state does not match its typed selection.');
  const historicalV2 = detailProfile?.generatorVersion === legacyGeneratorCapabilityManifest.generatorVersion
    && detailProfile.generatorStage !== 'realtime-production';
  const capability = historicalV2
    ? assertSupportedLegacyGenerator(spec.family.classification.archetype)
    : assertSupportedGenerator(spec.family.classification.archetype);
  const enabledTarget = spec.targets.find((target) => target.enabled);
  const targetProfile = detailProfile?.targetProfile ?? enabledTarget?.profile ?? 'engine-neutral-glb';
  const quality = detailProfile?.quality ?? enabledTarget?.quality ?? ('draft' satisfies QualityProfile);
  const resolvedProfile = detailProfile ?? resolveDetailProfile(capability.archetype, targetProfile, quality, lodLevel);
  if (resolvedProfile.lodLevel !== lodLevel
    || resolvedProfile.generatorVersion !== (historicalV2 ? legacyGeneratorCapabilityManifest.generatorVersion : generatorCapabilityManifest.generatorVersion)
    || resolvedProfile.generatorStage !== capability.stage
    || resolvedProfile.physicalClass !== capability.physicalClass) {
    throw new Error('Resolved detail profile does not match the requested generator and LOD identity.');
  }
  const resolvedState = assetState ?? 'complete';
  const group = buildRenderableGroup(spec, candidate, variantKey, resolvedProfile, resolvedState, productionSelection);

  const canonical = lodLevel === 0
    ? group
    : buildRenderableGroup(
      spec,
      candidate,
      variantKey,
      historicalV2
        ? resolveLegacyDetailProfile(capability.archetype, targetProfile, quality, 0)
        : resolveDetailProfile(capability.archetype, targetProfile, quality, 0),
      resolvedState,
      productionSelection
    );
  canonical.updateMatrixWorld(true);
  const canonicalBounds = new THREE.Box3().setFromObject(canonical);
  const canonicalCenter = canonicalBounds.getCenter(new THREE.Vector3());
  const canonicalSize = canonicalBounds.getSize(new THREE.Vector3());
  const isProduction = resolvedProfile.generatorStage === 'realtime-production';
  let pivotPolicy: 'bounds-center' | 'handheld-grip-origin-v1' | 'modular-lower-grid-v1' | 'placeable-ground-origin-v1' = 'bounds-center';
  let colliderPolicy = candidate.grammar ? 'handheld-grammar-canonical-bounds-v1' : 'canonical-lod0-bounds-box-v1';
  if (isProduction) {
    pivotPolicy = resolveProductionPivotPolicy(capability.archetype);
    if (capability.archetype === 'axe') {
      const grip = group.getObjectByName('socket_grip-primary');
      if (!grip) throw new Error('Production handheld geometry requires grip-primary before pivot resolution.');
      shiftChildren(group, grip.position.clone().multiplyScalar(-1));
    }
    colliderPolicy = candidate.grammar && capability.archetype === 'axe'
      ? attachGrammarAxeColliders(group, canonical, resolvedState)
      : attachProductionColliders(group, candidate, capability.archetype, resolvedState);
  } else {
    group.position.sub(canonicalCenter);
    collider(group, 'primary', 'prototype-bounds', 'box', canonicalCenter, candidate.grammar ? canonicalSize.clone().multiplyScalar(1.04) : canonicalSize, colliderPolicy, resolvedState);
  }
  if (canonical !== group) disposeAssetObject(canonical);

  group.userData = {
    assetForge: true,
    schemaVersion: spec.schemaVersion,
    units: 'meters',
    metersPerUnit: 1,
    upAxis: '+Y',
    forwardAxis: '+Z',
    pivotPolicy,
    familyId: spec.family.familyId,
    familySlug: spec.family.familySlug,
    candidateId: candidate.id,
    ...(candidate.grammar ? { candidateContractVersion: candidate.candidateContractVersion, grammar: structuredClone(candidate.grammar), structuralReviewRequired: true, candidateQualityCeiling: 'prototype-ready', colliderEnvelopeScale: 1.04 } : {}),
    variantKey,
    ...(isProduction ? { assetState: resolvedState } : {}),
    ...(productionSelection ? { productionSelection } : {}),
    generatorVersion: resolvedProfile.generatorVersion,
    generatorStage: resolvedProfile.generatorStage,
    supportedQualityCeiling: resolvedProfile.supportedQualityCeiling,
    resolvedDetailProfile: resolvedProfile,
    lodLevel,
    requiredSockets: spec.family.familyDna.requiredSockets,
    materialSlots: spec.family.familyDna.materialSlots,
    socketPolicy: isProduction ? `${capability.physicalClass}-socket-policy-v1` : 'prototype-socket-policy-v1',
    colliderPolicy,
    uvPolicy: isProduction ? `${capability.archetype}-semantic-uv-v1` : 'prototype-generated-uv-v1',
    tangentPolicy: isProduction ? 'three-buffergeometry-compute-tangents-v1' : 'generated-tangent-v1',
    ...(isProduction ? { targetNativeTangentPolicy: 'regenerate-mikktspace-in-approved-adapter' } : {})
  };
  group.updateMatrixWorld(true);
  return group;
}

export function collectGeometryMetrics(object: THREE.Object3D): GeometryMetrics {
  let meshCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let totalIndexCount = 0;
  let incompleteIndexTriangleRemainder = 0;
  let invalidIndexCount = 0;
  let nonFinitePositions = 0;
  let degenerateTriangles = 0;
  let uvVertices = 0;
  let normalVertices = 0;
  let tangentVertices = 0;
  let nonFiniteUvs = 0;
  let nonFiniteTangents = 0;
  let invalidTangentHandedness = 0;
  const socketNames = new Set<string>();
  const colliderNames = new Set<string>();
  const materials = new Set<string>();
  const meshMaterialBindings: GeometryMetrics['meshMaterialBindings'] = [];

  object.traverse((child) => {
    if (child.name.startsWith('socket_') || child.userData.socket === true) {
      socketNames.add(String(child.userData.purpose ?? child.name.replace(/^socket_/, '')));
    }
    if (child.name.startsWith('collider_') || child.userData.collider === true) {
      colliderNames.add(String(child.userData.purpose ?? child.name.replace(/^collider_/, '')));
    }
    if (!(child instanceof THREE.Mesh)) return;

    meshCount += 1;
    const geometry = child.geometry;
    const positions = geometry.getAttribute('position');
    const normals = geometry.getAttribute('normal');
    const uvs = geometry.getAttribute('uv');
    const tangents = geometry.getAttribute('tangent');
    const positionCount = positions?.count ?? 0;
    vertexCount += positionCount;
    normalVertices += Math.min(normals?.count ?? 0, positionCount);
    uvVertices += Math.min(uvs?.count ?? 0, positionCount);
    tangentVertices += Math.min(tangents?.count ?? 0, positionCount);
    if (uvs) {
      for (let index = 0; index < uvs.count; index += 1) {
        if (![uvs.getX(index), uvs.getY(index)].every(Number.isFinite)) nonFiniteUvs += 1;
      }
    }
    if (tangents) {
      for (let index = 0; index < tangents.count; index += 1) {
        const values = [tangents.getX(index), tangents.getY(index), tangents.getZ(index), tangents.getW(index)];
        if (!values.every(Number.isFinite)) nonFiniteTangents += 1;
        if (Math.abs(Math.abs(values[3]!) - 1) > 1e-6) invalidTangentHandedness += 1;
      }
    }

    if (positions) {
      for (let index = 0; index < positions.count; index += 1) {
        if (![positions.getX(index), positions.getY(index), positions.getZ(index)].every(Number.isFinite)) nonFinitePositions += 1;
      }
      const indices = geometry.index;
      const localIndexCount = indices?.count ?? positionCount;
      totalIndexCount += localIndexCount;
      incompleteIndexTriangleRemainder += localIndexCount % 3;
      if (indices) {
        for (let offset = 0; offset < indices.count; offset += 1) {
          const value = indices.getX(offset);
          if (!Number.isInteger(value) || value < 0 || value >= positionCount) invalidIndexCount += 1;
        }
      }
      const localTriangleCount = Math.floor(localIndexCount / 3);
      triangleCount += localTriangleCount;
      for (let triangle = 0; triangle < localTriangleCount; triangle += 1) {
        const a = indices ? indices.getX(triangle * 3) : triangle * 3;
        const b = indices ? indices.getX(triangle * 3 + 1) : triangle * 3 + 1;
        const c = indices ? indices.getX(triangle * 3 + 2) : triangle * 3 + 2;
        if (![a, b, c].every((value) => Number.isInteger(value) && value >= 0 && value < positionCount)) continue;
        const ax = positions.getX(a); const ay = positions.getY(a); const az = positions.getZ(a);
        const abx = positions.getX(b) - ax; const aby = positions.getY(b) - ay; const abz = positions.getZ(b) - az;
        const acx = positions.getX(c) - ax; const acy = positions.getY(c) - ay; const acz = positions.getZ(c) - az;
        const crossX = aby * acz - abz * acy;
        const crossY = abz * acx - abx * acz;
        const crossZ = abx * acy - aby * acx;
        if (crossX * crossX + crossY * crossY + crossZ * crossZ <= 1e-16) degenerateTriangles += 1;
      }
    }

    const childMaterials = Array.isArray(child.material) ? child.material : [child.material];
    const materialNames = childMaterials.map((material) => material.name || `material-${material.id}`);
    for (const materialName of materialNames) materials.add(materialName);
    meshMaterialBindings.push({ meshName: child.name, materialNames: [...materialNames].sort() });
  });

  const bounds = new THREE.Box3().setFromObject(object);
  const size = bounds.getSize(new THREE.Vector3());
  return {
    meshCount,
    vertexCount: Math.round(vertexCount),
    triangleCount: Math.round(triangleCount),
    totalIndexCount,
    incompleteIndexTriangleRemainder,
    invalidIndexCount,
    materialCount: materials.size,
    socketCount: socketNames.size,
    colliderCount: colliderNames.size,
    socketNames: [...socketNames].sort(),
    colliderNames: [...colliderNames].sort(),
    materialNames: [...materials].sort(),
    meshMaterialBindings: meshMaterialBindings.sort((left, right) => left.meshName.localeCompare(right.meshName)),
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
}

export function disposeAssetObject(object: THREE.Object3D): void {
  const disposedMaterials = new Set<THREE.Material>();
  object.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    child.geometry.dispose();
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if (disposedMaterials.has(material)) continue;
      material.dispose();
      disposedMaterials.add(material);
    }
  });
}
