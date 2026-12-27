import * as THREE from 'three';
import type { AssetCandidate, ProductionSelection, ResolvedDetailProfile } from '../types';
import { curveSegments, radialSegments } from './lodPolicy';

/** Geometry generation for bounded-handheld 1.0.0. Legacy builders remain isolated. */
interface Materials {
  wood: THREE.MeshStandardMaterial;
  woodDark: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
  stone: THREE.MeshStandardMaterial;
  binding: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
}

interface GrammarGeometryContext {
  group: THREE.Group;
  candidate: AssetCandidate;
  materials: Materials;
  profile: ResolvedDetailProfile;
  variantKey: string;
  selection?: ProductionSelection;
  mesh: (geometry: THREE.BufferGeometry, material: THREE.Material, name: string) => THREE.Mesh;
  socket: (group: THREE.Group, name: string, x: number, y: number, z: number) => void;
  legacyAxe: () => void;
}

type Point = [number, number];
type Role = 'haft' | 'shaft' | 'grip' | 'head' | 'blade' | 'guard' | 'pommel' | 'body' | 'rim' | 'boss' | 'support';

function plate(points: Point[], depth: number, profile: ResolvedDetailProfile): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(...points[0]);
  for (const point of points.slice(1)) shape.lineTo(...point);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth, bevelEnabled: profile.settings.includeBevel, bevelSegments: Math.max(1, profile.settings.bevelSegments),
    bevelSize: depth * 0.07, bevelThickness: depth * 0.07, steps: 1,
    curveSegments: curveSegments(profile, 4, 1)
  });
  geometry.translate(0, 0, -depth / 2);
  return geometry;
}

function add(context: GrammarGeometryContext, geometry: THREE.BufferGeometry, material: THREE.Material, name: string, role: Role, position: [number, number, number] = [0, 0, 0]): THREE.Mesh {
  const output = context.mesh(geometry, material, name);
  output.position.set(...position);
  // Roles describe physical function, never the candidate's direction label.
  output.userData.structuralRole = role;
  context.group.add(output);
  return output;
}

function rod(context: GrammarGeometryContext, radius: number, length: number, name: string, role: Role, material = context.materials.wood, position: [number, number, number] = [0, 0, 0]): THREE.Mesh {
  return add(context, new THREE.CylinderGeometry(radius * 0.92, radius, length, radialSegments(context.profile, 16)), material, name, role, position);
}

function box(context: GrammarGeometryContext, size: [number, number, number], position: [number, number, number], name: string, role: Role, material = context.materials.metal): THREE.Mesh {
  return add(context, new THREE.BoxGeometry(...size), material, name, role, position);
}

function grip(context: GrammarGeometryContext, length: number, radius: number, centerY: number): void {
  rod(context, radius, length, 'grip', 'grip', context.materials.binding, [0, centerY, 0]);
}

function headPlate(context: GrammarGeometryContext, points: Point[], depth: number, name: string, y: number, role: Role = 'head'): THREE.Mesh {
  return add(context, plate(points, depth, context.profile), context.materials.metal, name, role, [0, y, 0]);
}

function createAxe(context: GrammarGeometryContext): void {
  const { candidate, group, profile, materials, variantKey, selection } = context;
  const p = candidate.parameters;
  const direction = candidate.grammar!.directionId;
  // Start with the accepted construction/state semantics, including physical stone
  // bindings versus a forged eye/wedge. Only this explicit grammar path alters form.
  context.legacyAxe();
  group.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    child.userData.structuralRole = /head|bevel/.test(child.name) ? 'head' : child.name === 'haft' ? 'haft' : child.name === 'grip' ? 'grip' : child.name === 'pommel' ? 'pommel' : 'support';
  });
  const construction = selection && 'construction' in selection ? selection.construction : undefined;
  const condition = selection && 'construction' in selection ? selection.condition : undefined;
  const stone = construction ? construction === 'bound-stone' : /stone|bound/.test(variantKey);
  const steel = construction ? construction === 'forged-steel' : /steel/.test(variantKey);
  const weathered = condition ? condition === 'weathered' : /weathered/.test(variantKey);
  const used = condition ? condition !== 'new' : /used|weathered/.test(variantKey);
  const chip = stone ? weathered ? 0.12 : used ? 0.07 : 0.035 : 0;
  const w = p.width * p.headScale;
  const headY = p.length * 0.32;
  const outlines: Record<string, Point[]> = {
    'compact-wedge': [[-.24,-.18],[.14,-.22],[.58,-.31],[.63,.3],[.1,.2],[-.24,.17]],
    'deep-beard': [[-.24,-.14],[.02,-.12],[.06,-.64],[.5,-.72],[.61,.33],[.1,.25],[-.24,.18]],
    'broad-felling': [[-.26,-.17],[.13,-.27],[.59,-.59],[.73,-.25],[.73,.29],[.57,.62],[.1,.28],[-.26,.17]],
    'narrow-splitter': [[-.28,-.14],[.1,-.21],[.77,-.18],[.84,.18],[.1,.21],[-.28,.14]],
    'swept-haft': [[-.27,-.14],[.12,-.34],[.67,-.52],[.8,-.2],[.63,.29],[.13,.21],[-.27,.16]],
    'long-socket': [[-.22,-.21],[.1,-.37],[.48,-.36],[.57,.43],[.11,.3],[-.22,.21]]
  };
  const points = outlines[direction].map(([x, y]): Point => [w * (x > .4 ? x - chip * .4 : x), w * (y > .1 && x > .4 ? y - chip : y)]);
  const oldHead = group.children.find((child) => child instanceof THREE.Mesh && /^(knapped-stone|refined-forged|rough-forged)-head$/.test(child.name)) as THREE.Mesh;
  const depth = p.thickness * (stone ? 1.08 : steel ? .82 : .94) * (direction === 'narrow-splitter' ? 1.2 : direction === 'broad-felling' ? .75 : 1);
  const headGeometry = plate(points, depth, profile);
  const headPositions = headGeometry.getAttribute('position');
  const edgeX = Math.max(...points.map(([x]) => x));
  for (let index = 0; index < headPositions.count; index += 1) {
    const bitFraction = THREE.MathUtils.clamp((headPositions.getX(index) - w * .08) / (edgeX - w * .08), 0, 1);
    headPositions.setZ(index, headPositions.getZ(index) * (1 - bitFraction * .94));
  }
  const newHead = add(context, headGeometry, oldHead.material as THREE.Material, oldHead.name, 'head', [0, headY, 0]);
  newHead.rotation.z = oldHead.rotation.z;
  oldHead.geometry.dispose();
  group.remove(oldHead);
  const edge = group.getObjectByName('controlled-cutting-bevel') as THREE.Mesh | undefined;
  if (edge) {
    edge.geometry.dispose();
    edge.geometry = context.mesh(new THREE.BoxGeometry(w * .06, w * (direction === 'narrow-splitter' ? .32 : direction === 'broad-felling' ? .79 : .48), depth * .09), edge.material as THREE.Material, edge.name).geometry;
    edge.position.set(w * (direction === 'narrow-splitter' ? .79 : direction === 'broad-felling' ? .68 : .55), headY, 0);
  }
  if (direction === 'swept-haft') {
    const oldHaft = group.getObjectByName('haft') as THREE.Mesh;
    oldHaft.geometry.dispose();
    group.remove(oldHaft);
    const path = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -p.length * .5, 0), new THREE.Vector3(-p.length * .12, -p.length * .17, 0),
      new THREE.Vector3(-p.length * .08, p.length * .1, 0), new THREE.Vector3(0, p.length * .5, 0)
    ]);
    add(context, new THREE.TubeGeometry(path, curveSegments(profile, 16, 8), p.handleRadius, radialSegments(profile, 12), false), materials.wood, 'swept-haft', 'haft');
    // The sleeve follows the exact same continuous centerline as the wood beneath
    // it; rotating a straight grip would cross and detach from this swept haft.
    class GripPath extends THREE.Curve<THREE.Vector3> {
      constructor() { super(); }
      override getPoint(t: number, target = new THREE.Vector3()): THREE.Vector3 {
        return path.getPoint(.025 + t * .275, target);
      }
    }
    const gripPath = new GripPath();
    const oldGrip = group.getObjectByName('grip') as THREE.Mesh;
    oldGrip.geometry.dispose();
    group.remove(oldGrip);
    add(context, new THREE.TubeGeometry(gripPath, curveSegments(profile, 16, 8), p.handleRadius * 1.14, radialSegments(profile, 12), false), materials.binding, 'grip', 'grip');
    const marker = group.getObjectByName('socket_grip-primary')!;
    marker.position.copy(gripPath.getPoint(.5));
    // Stone lashings remain perpendicular to, and centered on, the actual haft.
    for (const wrap of group.children.filter((child) => child.name.startsWith('physical-binding-'))) {
      const desiredY = wrap.position.y;
      let low = 0, high = 1;
      for (let step = 0; step < 24; step += 1) {
        const middle = (low + high) / 2;
        if (path.getPoint(middle).y < desiredY) low = middle; else high = middle;
      }
      const t = (low + high) / 2;
      wrap.position.copy(path.getPoint(t));
      wrap.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), path.getTangent(t).normalize());
    }
  }
  if (direction === 'deep-beard') box(context, [p.handleRadius * 1.8, w * .36, depth * 1.12], [0, headY - w * .3, 0], 'beard-root-support', 'support', materials.woodDark);
  if (direction === 'long-socket') rod(context, p.handleRadius * 1.65, p.length * .31, 'extended-haft-socket', 'support', stone ? materials.binding : materials.metal, [0, headY - p.length * .16, 0]);
  const impact = group.getObjectByName('socket_impact-edge')!;
  impact.position.set(w * (direction === 'narrow-splitter' ? .82 : direction === 'broad-felling' ? .72 : .59), headY, 0);
}

function createSword(context: GrammarGeometryContext): void {
  const { candidate, materials, profile } = context;
  const p = candidate.parameters;
  const direction = candidate.grammar!.directionId;
  const bladeLength = p.length * .77;
  const w = p.width;
  const bladeWidth = w * ({ 'broad-taper': .58, 'parallel-fuller': .4, 'diamond-thrust': .21, 'clipped-shoulder': .51, 'raised-ricasso': .32, 'disc-guard': .26 }[direction] ?? .4);
  const outlines: Record<string, Point[]> = {
    'broad-taper': [[-.5,0],[.5,0],[.3,.75],[0,1],[-.3,.75]],
    'parallel-fuller': [[-.5,0],[.5,0],[.5,.83],[0,1],[-.5,.83]],
    'diamond-thrust': [[-.5,0],[.5,0],[.24,.65],[0,1],[-.24,.65]],
    'clipped-shoulder': [[-.32,0],[.32,0],[.5,.18],[.5,.52],[.21,.83],[0,1],[-.21,.83],[-.5,.52],[-.5,.18]],
    'raised-ricasso': [[-.5,0],[.5,0],[.5,.23],[.34,.28],[.34,.83],[0,1],[-.34,.83],[-.34,.28],[-.5,.23]],
    'disc-guard': [[-.5,0],[.5,0],[.36,.83],[0,1],[-.36,.83]]
  };
  const outline = outlines[direction].map(([x, y]): Point => [x * bladeWidth, y * bladeLength]);
  if (direction === 'parallel-fuller') {
    // Two raised edge sections leave a real lower central channel on both faces.
    headPlate(context, outline, p.thickness * .19, 'blade-web', 0, 'blade');
    for (const side of [-1, 1]) {
      headPlate(context, [[side * bladeWidth * .18,0],[side * bladeWidth * .5,0],[side * bladeWidth * .5,bladeLength*.82],[0,bladeLength],[side*bladeWidth*.18,bladeLength*.8]], p.thickness * .4, `blade-edge-${side < 0 ? 'left' : 'right'}`, 0, 'blade');
    }
  } else if (direction === 'diamond-thrust') {
    const blade = add(context, new THREE.ConeGeometry(bladeWidth * .55, bladeLength, 4), materials.metal, 'diamond-section-blade', 'blade', [0, bladeLength / 2, 0]);
    blade.rotation.y = Math.PI / 4;
    blade.scale.z = p.thickness * .48 / bladeWidth;
  } else headPlate(context, outline, p.thickness * (direction === 'raised-ricasso' ? .48 : .32), 'blade', 0, 'blade');
  if (direction === 'disc-guard') {
    rod(context, w * .43, p.handleRadius * .65, 'disc-guard', 'guard', materials.metal);
    const bowl = add(context, new THREE.SphereGeometry(w * .39, radialSegments(profile, 24), curveSegments(profile, 12), 0, Math.PI * 2, 0, Math.PI / 2), materials.metal, 'guard-cup', 'guard');
    bowl.rotation.x = Math.PI;
    bowl.scale.y = .32;
  } else if (direction === 'clipped-shoulder') {
    headPlate(context, [[-w*.56,-.035],[-w*.5,.11],[-w*.36,.13],[-w*.38,.01],[w*.38,.01],[w*.36,.13],[w*.5,.11],[w*.56,-.035]], p.thickness * .8, 'upturned-quillons', 0, 'guard');
  } else {
    box(context, [w * (direction === 'diamond-thrust' || direction === 'parallel-fuller' ? .72 : direction === 'raised-ricasso' ? 1.3 : .95), p.handleRadius * .58, p.thickness * .9], [0, 0, 0], 'crossguard', 'guard');
  }
  if (direction === 'raised-ricasso') box(context, [bladeWidth * 1.26, bladeLength * .21, p.thickness * .65], [0, bladeLength * .105, 0], 'ricasso-collar', 'support');
  const gripLength = p.length * .19;
  grip(context, gripLength, p.handleRadius, -gripLength * .55);
  if (direction === 'broad-taper' || direction === 'disc-guard') {
    const pommel = rod(context, p.handleRadius * 1.85, p.handleRadius * .82, 'wheel-pommel', 'pommel', materials.metal, [0, -gripLength * 1.15, 0]);
    pommel.rotation.x = Math.PI / 2;
  } else if (direction === 'parallel-fuller' || direction === 'clipped-shoulder') box(context, [p.handleRadius * 2.8, p.handleRadius * 1.45, p.handleRadius * 1.7], [0, -gripLength * 1.15, 0], 'bar-pommel', 'pommel');
  else add(context, new THREE.OctahedronGeometry(p.handleRadius * 1.5, 0), materials.metal, 'faceted-pommel', 'pommel', [0, -gripLength * 1.18, 0]);
  context.socket(context.group, 'grip-primary', 0, -gripLength * .55, 0);
  context.socket(context.group, 'blade-tip', 0, bladeLength, 0);
}

function createPickaxe(context: GrammarGeometryContext): void {
  const { candidate, materials } = context;
  const p = candidate.parameters;
  const direction = candidate.grammar!.directionId;
  const length = p.length;
  const w = p.width * p.headScale;
  const y = length * .33;
  rod(context, p.handleRadius, length, 'haft', 'haft');
  grip(context, length * .24, p.handleRadius * 1.1, -length * .3);
  rod(context, p.handleRadius * 1.7, w * .28, 'head-eye', 'support', materials.metal, [0, y, 0]);
  const depth = p.thickness * .63;
  if (direction === 'twin-point') {
    headPlate(context, [[-w*.89,-w*.1],[-w*.38,w*.13],[0,w*.18],[w*.38,w*.13],[w*.89,-w*.1],[w*.31,0],[0,-w*.1],[-w*.31,0]], depth, 'twin-point-head', y);
  } else if (direction === 'arched-pick') {
    headPlate(context, [[-w*.7,-w*.5],[-w*.59,-w*.12],[-w*.33,w*.15],[0,w*.22],[w*.33,w*.15],[w*.59,-w*.12],[w*.7,-w*.5],[w*.36,-w*.07],[0,w*.05],[-w*.36,-w*.07]], depth, 'arched-pick-head', y);
  } else {
    headPlate(context, [[0,-w*.1],[w*.3,-w*.05],[w*.9,-w*.28],[w*.67,w*.04],[w*.18,w*.17],[-w*.05,w*.12]], depth, 'mining-point', y);
    if (direction === 'chisel-poll') headPlate(context, [[-w*.55,-w*.14],[0,-w*.09],[0,w*.1],[-w*.55,w*.22]], depth * 1.4, 'chisel-poll', y);
    if (direction === 'adze-poll') {
      const adze = headPlate(context, [[-w*.64,-w*.36],[-w*.15,-w*.13],[0,-w*.1],[0,w*.1],[-w*.15,w*.13],[-w*.64,w*.36]], p.thickness * .4, 'adze-poll', 0);
      adze.rotation.x = Math.PI / 2;
      adze.position.y = y;
    }
    if (direction === 'long-socket') {
      rod(context, p.handleRadius * 1.8, length * .36, 'extended-haft-socket', 'support', materials.metal, [0, y - length * .14, 0]);
      box(context, [w * .3, w * .32, depth * 1.6], [-w * .18, y, 0], 'flat-poll', 'head');
    }
    if (direction === 'reinforced-pick') {
      headPlate(context, [[-w*.42,-w*.08],[0,-w*.11],[0,w*.15],[-w*.42,w*.19]], depth * 1.7, 'short-poll', y);
      for (const side of [-1, 1]) headPlate(context, [[0,0],[w*.62,-w*.13],[w*.32,w*.21],[0,w*.25]], depth * .35, `head-rib-${side < 0 ? 'back' : 'front'}`, y).position.z = side * depth * .66;
      for (const side of [-1, 1]) box(context, [p.handleRadius * 2.7, length * .22, depth * .32], [0, y - length * .13, side * depth * .82], `eye-cheek-strap-${side < 0 ? 'back' : 'front'}`, 'support');
    }
  }
  context.socket(context.group, 'grip-primary', 0, -length * .14, 0);
}

function createHammer(context: GrammarGeometryContext): void {
  const { candidate, materials, profile } = context;
  const p = candidate.parameters;
  const direction = candidate.grammar!.directionId;
  const w = p.width * p.headScale;
  const y = p.length * .34;
  rod(context, p.handleRadius, p.length, 'haft', 'haft');
  grip(context, p.length * .25, p.handleRadius * 1.1, -p.length * .31);
  let faceX = w * .55;
  if (direction === 'cube-face') box(context, [w, w * .55, w * .52], [0,y,0], 'square-striking-head', 'head');
  if (direction === 'barrel-face') {
    const head = rod(context, w * .29, w * 1.16, 'barrel-striking-head', 'head', materials.metal, [0,y,0]);
    head.rotation.z = Math.PI / 2;
    for (const side of [-1,1]) {
      const ring = add(context, new THREE.TorusGeometry(w * .29, w * .05, radialSegments(profile, 8), radialSegments(profile, 20)), materials.metal, `face-collar-${side < 0 ? 'back' : 'front'}`, 'support', [side*w*.48,y,0]);
      ring.rotation.y = Math.PI / 2;
    }
    rod(context,p.handleRadius*1.6,p.length*.16,'neck-collar','support',materials.metal,[0,y-w*.25,0]);
    faceX = w * .59;
  }
  if (direction === 'cross-peen' || direction === 'ball-peen') {
    box(context, [w*.42,w*.3,w*.32], [0,y,0], 'head-eye-block', 'head');
    if (direction === 'cross-peen') box(context,[w*.34,w*.45,w*.45],[w*.36,y,0],'square-striking-face','head');
    else {
      const face = rod(context, w*.24, w*.34, 'striking-face', 'head', materials.metal, [w*.36,y,0]);
      face.rotation.z = Math.PI / 2;
    }
    if (direction === 'cross-peen') headPlate(context, [[-w*.69,-w*.05],[-w*.69,w*.05],[-w*.15,w*.19],[-w*.15,-w*.19]], w*.55, 'cross-peen', y);
    else add(context, new THREE.SphereGeometry(w*.24, radialSegments(profile, 20), curveSegments(profile, 14)), materials.metal, 'ball-peen', 'head', [-w*.39,y,0]);
    faceX = w*.53;
  }
  if (direction === 'long-driver') {
    box(context, [w*1.47,w*.27,w*.29], [0,y,0], 'long-driving-head', 'head');
    for (const side of [-1,1]) box(context, [w*.13,w*.4,w*.42], [side*w*.74,y,0], `square-face-${side < 0 ? 'back' : 'front'}`, 'head');
    faceX = w*.8;
  }
  if (direction === 'broad-mallet') {
    // The work mallet remains a striking tool with a haft and opposed flat faces.
    box(context, [w*1.2,w*.8,w*.72], [0,y,0], 'broad-mallet-block', 'head', materials.wood);
    for (const side of [-1,1]) box(context, [w*.12,w*.82,w*.74], [side*w*.55,y,0], `mallet-face-${side < 0 ? 'back' : 'front'}`, 'head', materials.woodDark);
    rod(context, p.handleRadius*1.7, p.length*.14, 'mallet-neck', 'support', materials.woodDark, [0,y-w*.43,0]);
    faceX = w*.61;
  }
  context.socket(context.group, 'grip-primary', 0, -p.length*.14, 0);
  context.socket(context.group, 'impact-face', faceX, y, 0);
}

function createSpear(context: GrammarGeometryContext): void {
  const { candidate, materials } = context;
  const p = candidate.parameters;
  const direction = candidate.grammar!.directionId;
  // A load-bearing shaft and two hand positions are invariant: no thrown-javelin
  // shortening and no lateral blades, hooks or compound polearm appendages.
  const length = p.length;
  const w = p.width * p.headScale;
  const baseY = length * .45;
  const headLength = w * ({'leaf-blade':2.0,'diamond-lance':1.6,'broad-socket':.95,'long-blade':3.4,'triangular-point':1.05,'reinforced-rib':1.48}[direction] ?? 1.2);
  const headWidth = w * ({'leaf-blade':1.0,'diamond-lance':.27,'broad-socket':.54,'long-blade':.37,'triangular-point':1.2,'reinforced-rib':.47}[direction] ?? .5);
  rod(context, p.handleRadius*.76, length, 'shaft', 'shaft');
  const socketLength = direction === 'broad-socket' ? w*.62 : direction === 'long-blade' ? w*.4 : w*.28;
  rod(context, p.handleRadius*(direction === 'broad-socket' ? 2.1 : 1.35), socketLength, 'blade-socket', 'support', materials.metal, [0,baseY-socketLength*.32,0]);
  const outlines: Record<string, Point[]> = {
    'leaf-blade': [[-.14,0],[.14,0],[.46,.35],[.5,.52],[.3,.8],[0,1],[-.3,.8],[-.5,.52],[-.46,.35]],
    'diamond-lance': [[0,0],[.5,.28],[0,1],[-.5,.28]],
    'broad-socket': [[-.5,0],[.5,0],[.42,.62],[0,1],[-.42,.62]],
    'long-blade': [[-.32,0],[.32,0],[.5,.12],[.42,.73],[0,1],[-.42,.73],[-.5,.12]],
    'triangular-point': [[-.5,0],[.5,0],[0,1]],
    'reinforced-rib': [[-.2,0],[.2,0],[.5,.2],[.28,.78],[0,1],[-.28,.78],[-.5,.2]]
  };
  if (direction === 'diamond-lance') {
    const diamond=add(context,new THREE.ConeGeometry(headWidth*.72,headLength,4),materials.metal,'diamond-section-point','blade',[0,baseY+headLength*.5,0]);
    diamond.rotation.y=Math.PI/4;
    diamond.scale.z=p.thickness*.62/headWidth;
  } else headPlate(context, outlines[direction].map(([x,y]): Point => [x*headWidth,y*headLength]), p.thickness*.32, 'spear-blade', baseY, 'blade');
  if (direction === 'reinforced-rib') {
    const rib = add(context, new THREE.ConeGeometry(headWidth*.2,headLength*.9,4),materials.metal,'blade-mid-rib','support',[0,baseY+headLength*.45,0]);
    rib.rotation.y = Math.PI/4;
  }
  if (direction === 'broad-socket') rod(context,p.handleRadius*2.55,p.handleRadius*1.1,'socket-collar','support',materials.metal,[0,baseY-socketLength*.75,0]);
  if (direction === 'long-blade' || direction === 'reinforced-rib') grip(context, length*.28,p.handleRadius*.88,0);
  const footLength = w*(direction === 'diamond-lance' ? .55 : .22);
  const foot = add(context,new THREE.ConeGeometry(p.handleRadius*1.13,footLength,radialSegments(context.profile,12)),materials.metal,'butt-ferrule','support',[0,-length*.5-footLength*.36,0]);
  foot.rotation.z = Math.PI;
  context.socket(context.group,'grip-primary',0,-length*.08,0);
  context.socket(context.group,'grip-secondary',0,length*.1,0);
  context.socket(context.group,'tip',0,baseY+headLength,0);
}

function disk(context: GrammarGeometryContext, radius: number, depth: number, z: number, name: string, role: Role, material = context.materials.wood): THREE.Mesh {
  const output = rod(context,radius,depth,name,role,material,[0,0,z]);
  // A round shield has parallel circular faces, not the tapered rod used for hafts.
  output.geometry.dispose();
  output.geometry = context.mesh(new THREE.CylinderGeometry(radius,radius,depth,radialSegments(context.profile,40)),material,name).geometry;
  output.rotation.x = Math.PI/2;
  return output;
}

function rim(context: GrammarGeometryContext, radius: number, tube: number, z: number): void {
  add(context,new THREE.TorusGeometry(radius,tube,radialSegments(context.profile,10),radialSegments(context.profile,40)),context.materials.metal,'rim','rim',[0,0,z]);
}

function dome(context: GrammarGeometryContext, radius: number, rise: number, z: number, name: string, role: Role): void {
  const output = add(context,new THREE.SphereGeometry(radius,radialSegments(context.profile,40),curveSegments(context.profile,20),0,Math.PI*2,0,Math.PI/2),context.materials.metal,name,role,[0,0,z]);
  output.rotation.x = Math.PI/2;
  output.scale.y = rise/radius;
  // The dome is a closed solid with a deterministic disk backing; no open shell.
  disk(context,radius,Math.min(radius*.025,rise*.1),z,`${name}-backing`,role,context.materials.metal);
}

function createShield(context: GrammarGeometryContext): void {
  const { candidate, materials, profile } = context;
  const p = candidate.parameters;
  const direction = candidate.grammar!.directionId;
  const radius = p.width*.72;
  let backZ = -p.thickness*.75;
  if (direction === 'flat-planked') {
    for (let index=0;index<7;index+=1) {
      const left = -radius + index*radius*2/7 + radius*.008;
      const right = -radius + (index+1)*radius*2/7 - radius*.008;
      const points: Point[] = [];
      for (let step=0;step<=6;step+=1) {
        const x=left+(right-left)*step/6;
        points.push([x,Math.sqrt(Math.max(0,radius*radius-x*x))]);
      }
      for (let step=6;step>=0;step-=1) {
        const x=left+(right-left)*step/6;
        points.push([x,-Math.sqrt(Math.max(0,radius*radius-x*x))]);
      }
      add(context,plate(points,p.thickness*.58,profile),materials.wood,`shield-plank-${index+1}`,'body');
    }
    for (const side of [-1,1]) box(context,[radius*1.65,radius*.12,p.thickness*.35],[0,side*radius*.38,-p.thickness*.45],`back-brace-${side<0?'lower':'upper'}`,'support',materials.woodDark);
    dome(context,radius*.17,radius*.09,p.thickness*.3,'low-boss','boss');
    rim(context,radius*.985,p.thickness*.12,0);
  } else if (direction === 'dished-boss') {
    dome(context,radius,radius*.18,0,'dished-body','body');
    dome(context,radius*.42,radius*.44,radius*.16,'raised-boss','boss');
    rim(context,radius*.97,p.thickness*.18,0);
  } else if (direction === 'deep-rim') {
    disk(context,radius,p.thickness*.62,0,'shield-body','body');
    const wall = add(context,new THREE.CylinderGeometry(radius,radius,radius*.4,radialSegments(profile,40),1,true),materials.metal,'deep-rim-wall','rim',[0,0,radius*.12]);
    wall.rotation.x=Math.PI/2;
    rim(context,radius,p.thickness*.3,radius*.32);
    rim(context,radius,p.thickness*.3,-radius*.08);
    dome(context,radius*.23,radius*.15,p.thickness*.31,'boss','boss');
    backZ=-Math.max(radius*.11,p.thickness*.75);
  } else if (direction === 'radial-ribs') {
    disk(context,radius,p.thickness*.55,0,'shield-body','body');
    for(let index=0;index<8;index+=1) {
      const rib=headPlate(context,[[-radius*.045,radius*.14],[radius*.045,radius*.14],[radius*.075,radius*.83],[0,radius*.97],[-radius*.075,radius*.83]],p.thickness*.75,`radial-rib-${index+1}`,0,'support');
      rib.position.z=p.thickness*.59;
      rib.rotation.z=index*Math.PI/4;
    }
    dome(context,radius*.26,radius*.22,p.thickness*.42,'boss','boss');
    rim(context,radius*.985,p.thickness*.1,0);
    for(let index=0;index<4;index+=1) {
      const brace=box(context,[radius*1.74,radius*.085,p.thickness*.35],[0,0,-p.thickness*.45],`back-radial-brace-${index+1}`,'support',materials.woodDark);
      brace.rotation.z=index*Math.PI/4;
    }
  } else if (direction === 'laminated-bands') {
    disk(context,radius,p.thickness*.64,0,'outer-lamination','body');
    disk(context,radius*.79,p.thickness*.9,p.thickness*.45,'middle-lamination','body',materials.woodDark);
    disk(context,radius*.56,p.thickness*1.2,p.thickness*1.2,'inner-lamination','body');
    for(const side of [-1,1]) {
      const band=box(context,[radius*1.82,radius*.15,p.thickness*.4],[0,0,p.thickness*1.8],`laminate-band-${side<0?'left':'right'}`,'support');
      band.rotation.z=side*Math.PI/4;
    }
    dome(context,radius*.18,radius*.16,p.thickness*1.84,'boss','boss');
    rim(context,radius,p.thickness*.13,0);
  } else if(direction==='convex-shell') {
    dome(context,radius,radius*.59,0,'convex-shell','body');
    rim(context,radius*.99,p.thickness*.15,0);
    dome(context,radius*.16,radius*.1,radius*.57,'apex-boss','boss');
    backZ=-p.thickness*.65;
  }
  const handle=rod(context,p.handleRadius,radius*.72,'grip','grip',materials.binding,[0,0,backZ]);
  handle.rotation.z=Math.PI/2;
  // Back standoffs physically connect the hand grip to the shield structure.
  for(const side of [-1,1]) box(context,[p.handleRadius*1.3,p.handleRadius*1.5,Math.abs(backZ)],[side*radius*.31,0,backZ*.5],`grip-standoff-${side<0?'left':'right'}`,'support',materials.woodDark);
  context.socket(context.group,'grip-primary',0,0,backZ);
  context.socket(context.group,'forearm-anchor',-radius*.28,0,backZ);
}

export function createGrammarHandheldGeometry(context: GrammarGeometryContext): void {
  switch(context.candidate.grammar!.archetype) {
    case 'axe': createAxe(context); break;
    case 'sword': createSword(context); break;
    case 'pickaxe': createPickaxe(context); break;
    case 'hammer': createHammer(context); break;
    case 'spear': createSpear(context); break;
    case 'shield': createShield(context); break;
  }
}
