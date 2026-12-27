import type { AssetClassification, FamilyDna } from '../types';

export interface ArchetypeTemplate {
  id: string;
  label: string;
  description: string;
  keywords: string[];
  classification: AssetClassification;
  familySlug: string;
  familyDna: FamilyDna;
  defaultMaterials: string[];
  validationProfile: string;
  icon: string;
}

const commonLocks = ['unit-scale', 'pivot-policy', 'lod-policy', 'preview-camera'];

export const archetypeTemplates: ArchetypeTemplate[] = [
  {
    id: 'single-bit-utility-axe',
    label: 'Single-Bit Utility Axe',
    description: 'A family of hafted axes for gathering and combat.',
    keywords: ['axe', 'hatchet', 'wood axe', 'felling axe'],
    classification: { kind: 'static-prop', form: 'handheld', archetype: 'axe', capabilities: ['woodcutting', 'melee', 'harvesting'] },
    familySlug: 'hafted-axe-single-bit-utility',
    familyDna: {
      parts: ['head', 'haft', 'binding', 'grip'],
      requiredSockets: ['grip-primary', 'impact-edge'],
      materialSlots: ['head', 'haft', 'binding', 'grip'],
      silhouetteRules: ['one readable cutting edge', 'clear head-to-haft transition', 'balanced third-person silhouette'],
      lockedProperties: [...commonLocks, 'grip-position', 'part-names'],
      mutationBudget: 0.28
    },
    defaultMaterials: ['bound-stone', 'forged-iron', 'forged-steel'],
    validationProfile: 'handheld-prop-v1',
    icon: 'Axe'
  },
  {
    id: 'straight-blade-sword',
    label: 'Straight-Blade Sword',
    description: 'Straight blade family with shared grip and guard logic.',
    keywords: ['sword', 'blade', 'cutlass', 'greatsword'],
    classification: { kind: 'static-prop', form: 'handheld', archetype: 'sword', capabilities: ['melee', 'slashing', 'parrying'] },
    familySlug: 'sword-straight-blade',
    familyDna: {
      parts: ['blade', 'guard', 'grip', 'pommel'],
      requiredSockets: ['grip-primary', 'blade-tip'],
      materialSlots: ['blade', 'guard', 'grip', 'pommel'],
      silhouetteRules: ['continuous blade centerline', 'readable guard', 'balanced grip-to-blade ratio'],
      lockedProperties: [...commonLocks, 'grip-position', 'blade-axis'],
      mutationBudget: 0.32
    },
    defaultMaterials: ['copper', 'iron', 'steel'],
    validationProfile: 'handheld-prop-v1',
    icon: 'Sword'
  },
  {
    id: 'hafted-pickaxe',
    label: 'Hafted Pickaxe',
    description: 'Mining tool family with a shared haft and opposed striking points.',
    keywords: ['pickaxe', 'mining pick'],
    classification: { kind: 'static-prop', form: 'handheld', archetype: 'pickaxe', capabilities: ['mining', 'harvesting', 'melee'] },
    familySlug: 'hafted-pickaxe',
    familyDna: {
      parts: ['head', 'haft', 'grip'],
      requiredSockets: ['grip-primary'],
      materialSlots: ['head', 'haft', 'grip'],
      silhouetteRules: ['opposed head profile', 'centered haft', 'readable mining silhouette'],
      lockedProperties: [...commonLocks, 'grip-position'],
      mutationBudget: 0.25
    },
    defaultMaterials: ['stone', 'iron', 'steel'],
    validationProfile: 'handheld-prop-v1',
    icon: 'Pickaxe'
  },
  {
    id: 'hafted-hammer',
    label: 'Hafted Hammer',
    description: 'Tool and weapon hammer family with modular heads and grips.',
    keywords: ['hammer', 'mallet', 'smith hammer'],
    classification: { kind: 'static-prop', form: 'handheld', archetype: 'hammer', capabilities: ['building', 'smithing', 'repair', 'melee'] },
    familySlug: 'hafted-hammer',
    familyDna: {
      parts: ['head', 'haft', 'grip'],
      requiredSockets: ['grip-primary', 'impact-face'],
      materialSlots: ['head', 'haft', 'grip'],
      silhouetteRules: ['readable impact face', 'centered head', 'weight-balanced proportions'],
      lockedProperties: [...commonLocks, 'grip-position'],
      mutationBudget: 0.3
    },
    defaultMaterials: ['stone', 'iron', 'steel'],
    validationProfile: 'handheld-prop-v1',
    icon: 'Hammer'
  },
  {
    id: 'shafted-spear',
    label: 'Shafted Spear',
    description: 'Long shafted weapon family with replaceable heads and counterweights.',
    keywords: ['spear', 'javelin', 'polearm', 'halberd'],
    classification: { kind: 'static-prop', form: 'handheld', archetype: 'spear', capabilities: ['melee', 'thrusting', 'throwing'] },
    familySlug: 'shafted-spear',
    familyDna: {
      parts: ['head', 'shaft', 'binding', 'counterweight'],
      requiredSockets: ['grip-primary', 'grip-secondary', 'tip'],
      materialSlots: ['head', 'shaft', 'binding'],
      silhouetteRules: ['long uninterrupted shaft', 'readable point', 'stable centerline'],
      lockedProperties: [...commonLocks, 'shaft-axis'],
      mutationBudget: 0.3
    },
    defaultMaterials: ['stone', 'iron', 'steel'],
    validationProfile: 'handheld-prop-v1',
    icon: 'Spear'
  },
  {
    id: 'round-shield',
    label: 'Round Shield',
    description: 'Round shield family with shared grip, boss, rim, and damage-state conventions.',
    keywords: ['shield', 'buckler', 'round shield'],
    classification: { kind: 'static-prop', form: 'handheld', archetype: 'shield', capabilities: ['blocking', 'parrying', 'melee'] },
    familySlug: 'shield-round',
    familyDna: {
      parts: ['body', 'rim', 'boss', 'grip'],
      requiredSockets: ['grip-primary', 'forearm-anchor'],
      materialSlots: ['body', 'rim', 'boss', 'grip'],
      silhouetteRules: ['circular primary silhouette', 'centered boss', 'readable rim'],
      lockedProperties: [...commonLocks, 'grip-position'],
      mutationBudget: 0.25
    },
    defaultMaterials: ['wood-bound', 'iron-reinforced', 'steel-faced'],
    validationProfile: 'handheld-prop-v1',
    icon: 'Shield'
  },
  {
    id: 'modular-foundation',
    label: 'Modular Foundation',
    description: 'Grid-aligned foundation family for construction kits.',
    keywords: ['foundation', 'floor tile', 'platform'],
    classification: { kind: 'modular-structure', form: 'modular-kit', archetype: 'foundation', capabilities: ['building', 'structural-support', 'snapping'] },
    familySlug: 'structure-foundation-modular',
    familyDna: {
      parts: ['frame', 'surface', 'supports'],
      requiredSockets: ['snap-north', 'snap-east', 'snap-south', 'snap-west', 'support-top'],
      materialSlots: ['structure', 'surface', 'trim'],
      silhouetteRules: ['square modular footprint', 'clear load-bearing frame', 'flush snap edges'],
      lockedProperties: [...commonLocks, 'grid-size', 'socket-layout', 'footprint'],
      mutationBudget: 0.18
    },
    defaultMaterials: ['rough-wood', 'stone', 'reinforced-wood'],
    validationProfile: 'modular-structure-v1',
    icon: 'Foundation'
  },
  {
    id: 'modular-wall',
    label: 'Modular Wall',
    description: 'Grid-aligned wall segment family with construction and damage states.',
    keywords: ['wall', 'wall segment', 'fort wall'],
    classification: { kind: 'modular-structure', form: 'modular-kit', archetype: 'wall', capabilities: ['building', 'defense', 'snapping'] },
    familySlug: 'structure-wall-modular',
    familyDna: {
      parts: ['posts', 'infill', 'bracing', 'trim'],
      requiredSockets: ['snap-left', 'snap-right', 'support-bottom', 'support-top'],
      materialSlots: ['structure', 'infill', 'trim'],
      silhouetteRules: ['flush side seams', 'stable support base', 'readable defensive height'],
      lockedProperties: [...commonLocks, 'grid-size', 'socket-layout', 'width', 'height'],
      mutationBudget: 0.2
    },
    defaultMaterials: ['rough-wood', 'stone', 'reinforced-wood'],
    validationProfile: 'modular-structure-v1',
    icon: 'Wall'
  },
  {
    id: 'signal-beacon',
    label: 'Signal Beacon',
    description: 'Placeable landmark family with a stable base and emissive focal element.',
    keywords: ['beacon', 'signal tower', 'crystal beacon'],
    classification: { kind: 'static-prop', form: 'placeable', archetype: 'beacon', capabilities: ['signaling', 'landmark', 'objective'] },
    familySlug: 'placeable-signal-beacon',
    familyDna: {
      parts: ['base', 'support', 'signal-core', 'trim'],
      requiredSockets: ['placement-root', 'effect-origin'],
      materialSlots: ['base', 'support', 'signal-core', 'trim'],
      silhouetteRules: ['strong vertical read', 'stable base', 'clear signal focal point'],
      lockedProperties: [...commonLocks, 'placement-footprint', 'effect-origin'],
      mutationBudget: 0.32
    },
    defaultMaterials: ['wood-fire', 'iron-lantern', 'crystal-core'],
    validationProfile: 'placeable-prop-v1',
    icon: 'Beacon'
  },
  {
    id: 'storage-crate',
    label: 'Storage Crate',
    description: 'Stackable container family for settlements, ships, and inventory props.',
    keywords: ['crate', 'storage box', 'chest'],
    classification: { kind: 'static-prop', form: 'placeable', archetype: 'crate', capabilities: ['storage', 'stacking', 'set-dressing'] },
    familySlug: 'container-crate',
    familyDna: {
      parts: ['body', 'frame', 'lid', 'hardware'],
      requiredSockets: ['placement-root', 'stack-top'],
      materialSlots: ['body', 'frame', 'hardware'],
      silhouetteRules: ['rectangular stackable volume', 'readable reinforced frame'],
      lockedProperties: [...commonLocks, 'stack-footprint'],
      mutationBudget: 0.25
    },
    defaultMaterials: ['rough-wood', 'reinforced-wood', 'iron-bound'],
    validationProfile: 'placeable-prop-v1',
    icon: 'Crate'
  },
  {
    id: 'humanoid-base',
    label: 'Humanoid Base',
    description: 'Shared deformable humanoid base for players, workers, troops, and wearables.',
    keywords: ['human', 'humanoid', 'worker', 'guard', 'npc', 'troop', 'character'],
    classification: { kind: 'skeletal-asset', form: 'humanoid', archetype: 'humanoid', capabilities: ['locomotion', 'interaction', 'equipment', 'animation-retargeting'] },
    familySlug: 'humanoid-base',
    familyDna: {
      parts: ['body', 'head', 'hands', 'feet', 'skeleton'],
      requiredSockets: ['hand-right', 'hand-left', 'back', 'hip', 'head'],
      materialSlots: ['skin', 'eyes', 'hair'],
      silhouetteRules: ['anatomically coherent proportions', 'stable joint placement'],
      lockedProperties: [...commonLocks, 'skeleton', 'bind-pose', 'socket-layout'],
      mutationBudget: 0.16
    },
    defaultMaterials: ['neutral-base'],
    validationProfile: 'humanoid-v1',
    icon: 'Humanoid'
  },
  {
    id: 'quadruped-canid',
    label: 'Canid Quadruped',
    description: 'Shared morphology for wolves, foxes, dire wolves, and fantasy derivatives.',
    keywords: ['wolf', 'fox', 'canid', 'dire wolf'],
    classification: { kind: 'skeletal-asset', form: 'creature', archetype: 'canid', capabilities: ['locomotion', 'combat', 'creature-animation'] },
    familySlug: 'creature-quadruped-canid',
    familyDna: {
      parts: ['body', 'head', 'legs', 'paws', 'tail', 'skeleton'],
      requiredSockets: ['jaw', 'back', 'effect-origin'],
      materialSlots: ['body', 'eyes', 'claws'],
      silhouetteRules: ['recognizable canid posture', 'functional leg proportions'],
      lockedProperties: [...commonLocks, 'skeleton', 'joint-layout'],
      mutationBudget: 0.2
    },
    defaultMaterials: ['natural', 'frost-touched', 'shadow-touched'],
    validationProfile: 'quadruped-v1',
    icon: 'Canid'
  },
  {
    id: 'single-mast-sloop',
    label: 'Single-Mast Sloop',
    description: 'Modular small sailing vessel with hull, mast, sail, rudder, and weapon sockets.',
    keywords: ['sloop', 'ship', 'boat', 'watercraft'],
    classification: { kind: 'vehicle', form: 'watercraft', archetype: 'sloop', capabilities: ['sailing', 'crew-stations', 'modular-damage', 'naval-combat'] },
    familySlug: 'watercraft-sloop-single-mast',
    familyDna: {
      parts: ['hull', 'deck', 'mast', 'sail', 'rudder', 'rigging'],
      requiredSockets: ['helm', 'mast-base', 'rudder', 'weapon-port', 'weapon-starboard'],
      materialSlots: ['hull', 'deck', 'trim', 'sail', 'rigging'],
      silhouetteRules: ['single dominant mast', 'readable bow and stern', 'functional waterline'],
      lockedProperties: [...commonLocks, 'section-boundaries', 'crew-station-layout', 'waterline'],
      mutationBudget: 0.22
    },
    defaultMaterials: ['wooden-basic', 'reinforced', 'faction-styled'],
    validationProfile: 'watercraft-v1',
    icon: 'Sloop'
  },
  {
    id: 'deck-cannon',
    label: 'Deck Cannon',
    description: 'Mounted cannon family with barrel, carriage, recoil axis, and crew points.',
    keywords: ['cannon', 'carronade', 'swivel gun', 'naval gun'],
    classification: { kind: 'static-prop', form: 'mounted-weapon', archetype: 'cannon', capabilities: ['naval-combat', 'siege', 'recoil', 'crew-operation'] },
    familySlug: 'mounted-weapon-deck-cannon',
    familyDna: {
      parts: ['barrel', 'carriage', 'wheels', 'rigging'],
      requiredSockets: ['muzzle', 'mount', 'crew-load', 'crew-fire'],
      materialSlots: ['barrel', 'carriage', 'hardware', 'rigging'],
      silhouetteRules: ['clear barrel axis', 'stable carriage', 'readable muzzle'],
      lockedProperties: [...commonLocks, 'recoil-axis', 'mount-socket'],
      mutationBudget: 0.25
    },
    defaultMaterials: ['bronze-wood', 'iron-reinforced', 'crystal-tech'],
    validationProfile: 'mounted-weapon-v1',
    icon: 'Cannon'
  }
];

export const templateById = new Map(archetypeTemplates.map((template) => [template.id, template]));
