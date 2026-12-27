import type { RoadmapPhase } from '../types';

export const assetForgeRoadmap: RoadmapPhase[] = [
  {
    id: 'phase-0',
    order: 0,
    title: 'Catalog intake and independent taxonomy',
    objective: 'Normalize consumer-project demand without adopting project-specific IDs, tiers, rarity, or category mistakes as Asset Forge identity.',
    capabilities: ['Markdown/CSV intake', 'scope classification', 'domain normalization', 'alias detection', 'taxonomy flags', 'project bindings'],
    benchmarks: [
      { name: 'Sample Workshop demand ledger', familySlug: 'project-demand-ledger', examples: ['weapons', 'structures', 'workers', 'creatures', 'ships'], proves: ['source preservation', 'independent classification', 'terrain exclusion'], status: 'available' }
    ],
    exitGate: ['Every source row has a scope lane', 'Project IDs remain aliases only', 'Duplicates and conflicts are visible', 'Unique family candidates can be counted truthfully']
  },
  {
    id: 'phase-1',
    order: 1,
    title: 'Static asset-family forge',
    objective: 'Create deterministic hard-surface families with PBR materials, sockets, preview directions, GLB output, validation, and rebuild evidence.',
    capabilities: ['family schema', 'candidate gallery', 'ratings', 'procedural geometry', 'PBR materials', 'GLB export', 'forge package'],
    benchmarks: [
      { name: 'Single-bit utility axe', familySlug: 'hafted-axe-single-bit-utility', examples: ['bound-stone', 'forged-iron', 'forged-steel'], proves: ['family DNA', 'construction variants', 'grip socket', 'deterministic rebuild'], status: 'active' },
      { name: 'Hard-surface starter pack', familySlug: 'hard-surface-starter-pack', examples: ['sword', 'pickaxe', 'hammer', 'spear', 'shield', 'crate'], proves: ['shared material system', 'multiple archetypes', 'bounded variation'], status: 'available' }
    ],
    exitGate: ['Prompt to schema works', 'Four directions render consistently', 'Selected variants compile to GLB', 'Validation and provenance are packaged', 'Rebuild uses the same fixed seed']
  },
  {
    id: 'phase-2',
    order: 2,
    title: 'Modular structure forge',
    objective: 'Produce grid-aligned, socket-aware construction kits rather than disconnected building models.',
    capabilities: ['snap sockets', 'modular dimensions', 'structural metadata', 'construction states', 'damage states', 'collider policy'],
    benchmarks: [
      { name: 'Offline foothold kit', familySlug: 'offline-foothold-kit', examples: ['foundation', 'wall', 'corner', 'beacon'], proves: ['snap compatibility', 'stable pivots', 'modular seams', 'Unity staging'], status: 'active' },
      { name: 'Fortification starter kit', familySlug: 'fortification-starter-kit', examples: ['gate', 'tower', 'bridge', 'battlement', 'damaged wall'], proves: ['child families', 'destruction states', 'assembly validation'], status: 'planned' }
    ],
    exitGate: ['Modules connect without visible gaps', 'Pivots and dimensions are stable', 'Required sockets survive export', 'Construction and damage states share footprint']
  },
  {
    id: 'phase-3',
    order: 3,
    title: 'Settlement starter pack',
    objective: 'Apply reusable architectural grammar to functional buildings and their working props.',
    capabilities: ['architectural grammar', 'upgrade states', 'interior/exterior split', 'production sockets', 'prop dressing rules'],
    benchmarks: [
      { name: 'Settlement automation pack', familySlug: 'settlement-automation-pack', examples: ['shelter', 'storage', 'workshop', 'farm', 'mine', 'sawmill', 'blacksmith'], proves: ['shared modules without obvious repetition', 'working-state hooks', 'project-ready prefabs'], status: 'planned' }
    ],
    exitGate: ['Six buildings share a coherent style', 'Modules remain reusable', 'Upgrade states preserve footprint', 'Staging scene stays within target profile']
  },
  {
    id: 'phase-4',
    order: 4,
    title: 'Material, style, and variation system',
    objective: 'Make family variation controllable, comparable, and grounded in reusable surface systems.',
    capabilities: ['material library', 'wear masks', 'faction style kits', 'texel density', 'channel packing', 'derived icons'],
    benchmarks: [
      { name: 'Grounded fantasy material library', familySlug: 'grounded-fantasy-material-library', examples: ['wood', 'stone', 'iron', 'steel', 'leather', 'cloth', 'crystal', 'glass', 'rope'], proves: ['PBR consistency', 'bounded style changes', 'model-to-icon match'], status: 'planned' }
    ],
    exitGate: ['Icons derive from authoritative 3D', 'Family variants remain visibly related', 'Material changes do not alter locked geometry', 'Target lighting previews agree']
  },
  {
    id: 'phase-5',
    order: 5,
    title: 'Humanoid foundation',
    objective: 'Establish one reusable deformable human production base before creating many professions and troops.',
    capabilities: ['body parameters', 'production skeleton', 'skinning', 'twist bones', 'equipment sockets', 'retargeting', 'deformation tests'],
    benchmarks: [
      { name: 'Neutral human base', familySlug: 'humanoid-base', examples: ['survivor', 'worker', 'guard'], proves: ['shared skeleton', 'locomotion', 'equipment compatibility', 'LOD skeleton policy'], status: 'future' }
    ],
    exitGate: ['No unweighted vertices', 'Stress poses pass', 'Equipment sockets remain stable', 'Unity and Unreal retarget profiles import']
  },
  {
    id: 'phase-6',
    order: 6,
    title: 'Wearables, professions, and troops',
    objective: 'Build armor and occupational identity as modular layers over the shared humanoid foundation.',
    capabilities: ['wearable slots', 'skin transfer', 'clipping checks', 'cloth proxies', 'loadout assembly', 'animation layering'],
    benchmarks: [
      { name: 'Worker profession family', familySlug: 'humanoid-worker-professions', examples: ['miner', 'cook', 'builder', 'blacksmith', 'farmer', 'shipwright'], proves: ['modular clothing', 'tool bindings', 'shared animation'], status: 'future' },
      { name: 'Armor weight families', familySlug: 'humanoid-armor-weight-families', examples: ['light', 'medium', 'heavy'], proves: ['body compatibility', 'deformation', 'combinable slots'], status: 'future' }
    ],
    exitGate: ['Representative motion suite has no unacceptable clipping', 'Profession variants share the base rig', 'Armor can recombine without remaking the body']
  },
  {
    id: 'phase-7',
    order: 7,
    title: 'Creature family forge',
    objective: 'Progress from reusable natural morphologies to fantasy derivatives and hero creatures.',
    capabilities: ['morphology templates', 'creature skeletons', 'skinning', 'locomotion', 'combat clips', 'fantasy mutations'],
    benchmarks: [
      { name: 'Canid family', familySlug: 'creature-quadruped-canid', examples: ['wolf', 'fox', 'dire wolf', 'frostfang'], proves: ['natural base inheritance', 'bounded fantasy mutation', 'quadruped animation'], status: 'future' },
      { name: 'MVP creature ladder', familySlug: 'mvp-creature-ladder', examples: ['boar', 'deer', 'bear', 'crab', 'fire elemental', 'crystal golem'], proves: ['multiple morphologies', 'constructs', 'effect-heavy bodies'], status: 'future' }
    ],
    exitGate: ['Each morphology has three variants', 'Idle/locomotion/attack/hit/death pass', 'Fantasy forms inherit where anatomy permits', 'LODs and colliders validate']
  },
  {
    id: 'phase-8',
    order: 8,
    title: 'Naval and vehicle forge',
    objective: 'Generate ships as modular assemblies with stable sections, crew stations, weapons, and damage regions.',
    capabilities: ['hull lofts', 'deck sections', 'mast and sail assemblies', 'crew sockets', 'damage zones', 'repair panels'],
    benchmarks: [
      { name: 'Single-mast sloop', familySlug: 'watercraft-sloop-single-mast', examples: ['basic', 'reinforced', 'faction-styled'], proves: ['sectioned hull', 'mast/sail/rudder', 'weapon sockets', 'crew stations'], status: 'available' },
      { name: 'Naval complexity ladder', familySlug: 'naval-complexity-ladder', examples: ['rowboat', 'fishing boat', 'sloop', 'brig', 'galleon', 'dreadnought'], proves: ['child-family boundaries', 'assembly reuse', 'hero vehicle progression'], status: 'future' }
    ],
    exitGate: ['Sloop assembles from replaceable sections', 'Damage regions are stable', 'Crew and weapon sockets survive rebuilds', 'Engine hierarchy is preserved']
  },
  {
    id: 'phase-9',
    order: 9,
    title: 'Animation, VFX, cloth, and destruction',
    objective: 'Package motion and effects with families without confusing them with the geometry source.',
    capabilities: ['retargeting', 'cloth proxies', 'work cycles', 'crew sequences', 'fracture sources', 'particle templates', 'repair effects'],
    benchmarks: [
      { name: 'Combat and destruction pack', familySlug: 'combat-destruction-pack', examples: ['weapon sparks', 'cannon fire', 'wall collapse', 'ship fire', 'water ingress', 'repair'], proves: ['cross-domain packaging', 'timed sockets', 'damage feedback'], status: 'future' }
    ],
    exitGate: ['Effects are separately versioned', 'Geometry recipes remain deterministic', 'Timed events bind to stable sockets', 'Representative runtime stress passes']
  },
  {
    id: 'phase-10',
    order: 10,
    title: 'Production-candidate and hero pipeline',
    objective: 'Add the source detail, retopology, baking, corrective deformation, hair, cloth, and cinematic outputs required for high-end assets.',
    capabilities: ['high-resolution source', 'retopology', 'texture baking', 'corrective shapes', 'facial rigs', 'hair', 'advanced cloth', 'USD/Alembic'],
    benchmarks: [
      { name: 'Hero benchmark suite', familySlug: 'hero-benchmark-suite', examples: ['hero character', 'commander armor', 'dragon', 'leviathan', 'crystal dreadnought'], proves: ['production-candidate review', 'game/cinematic variants', 'advanced deformation'], status: 'future' }
    ],
    exitGate: ['Technical, performance, engine, art, and provenance gates pass independently', 'Game and cinematic variants share traceable lineage', 'Human art approval is recorded']
  },
  {
    id: 'phase-11',
    order: 11,
    title: 'Catalog-scale production system',
    objective: 'Turn accepted generators into a reliable production queue with coverage, ranking, rollback, and provenance controls.',
    capabilities: ['batch queues', 'dependency graph', 'coverage dashboard', 'preference retrieval', 'pairwise ranking', 'rollback', 'publishing history'],
    benchmarks: [
      { name: 'Sample Workshop production coverage', familySlug: 'sample-workshop-production-coverage', examples: ['all normalized non-terrain demand'], proves: ['catalog scale', 'measurable progress', 'replacement history', 'release evidence'], status: 'future' }
    ],
    exitGate: ['Every demand record maps to a family or explicit exclusion', 'Published assets retain rebuild and provenance evidence', 'Preference learning is inspectable and resettable']
  }
];
