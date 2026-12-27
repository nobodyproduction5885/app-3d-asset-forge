import type { CatalogIntakeState, CatalogPhysicalRelationship } from '../types';
import { canonicalJsonSha256 } from '../workspace/contracts';
import { validateCatalogVariantVariationOutput } from './catalogContracts';
import { latestCatalogDisposition } from './catalogIntake';

interface VariationDefinition {
  id: string;
  label: string;
  pattern: RegExp;
  separateFamilies: string[];
  childFamilies: string[];
  structuralDirections: string[];
  constructionMaterialVariants: string[];
  conditionStates: string[];
  projectOnlyDataAliases: string[];
}

const definitions: VariationDefinition[] = [
  {
    id: 'axes',
    label: 'Axes',
    pattern: /\b(?:axe|axes|hatchet|hatchets)\b/i,
    separateFamilies: ['single-bit utility axe', 'double-bit battle axe'],
    childFamilies: ['throwing axe when topology and handling contract diverge'],
    structuralDirections: ['single-bit head', 'double-bit head', 'compact hatchet proportion'],
    constructionMaterialVariants: ['head and haft construction only; not family identity'],
    conditionStates: ['new', 'used', 'weathered', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'gameplay role', 'crafting cost', 'consumer ID']
  },
  {
    id: 'swords',
    label: 'Swords',
    pattern: /\b(?:sword|swords|flameblade|cutlass)\b/i,
    separateFamilies: ['straight one-handed sword', 'curved cutlass when silhouette and construction differ'],
    childFamilies: ['faction blade only when topology or assembly contract diverges'],
    structuralDirections: ['blade profile', 'guard construction', 'one-handed proportion'],
    constructionMaterialVariants: ['metal, crystal, magical treatment, and faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'quest status', 'consumer ID']
  },
  {
    id: 'daggers',
    label: 'Daggers',
    pattern: /\b(?:dagger|daggers)\b/i,
    separateFamilies: ['single-edged dagger', 'double-edged dagger when blade construction differs'],
    childFamilies: ['ritual or mechanical dagger only with distinct topology'],
    structuralDirections: ['single edge', 'double edge', 'guardless compact blade'],
    constructionMaterialVariants: ['material, ornament, faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'poison data', 'consumer ID']
  },
  {
    id: 'greatswords',
    label: 'Greatswords',
    pattern: /\b(?:greatsword|greatswords|two-hander|two-handers)\b/i,
    separateFamilies: ['two-handed greatsword'],
    childFamilies: ['legendary silhouette only when topology exceeds the parent family contract'],
    structuralDirections: ['two-handed grip', 'extended blade', 'counterweighted guard and pommel'],
    constructionMaterialVariants: ['metal, magical material, faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'quest reward', 'consumer ID']
  },
  {
    id: 'spears-javelins',
    label: 'Spears and javelins',
    pattern: /\b(?:spear|spears|javelin|javelins)\b/i,
    separateFamilies: ['shafted spear', 'throwing javelin when length, balance, and socket contract diverge'],
    childFamilies: ['specialized thrusting or throwing child'],
    structuralDirections: ['shaft length', 'head profile', 'counterweight', 'throwing balance'],
    constructionMaterialVariants: ['head, shaft, binding, and faction material'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'range and damage statistics', 'consumer ID']
  },
  {
    id: 'halberds-poleaxes',
    label: 'Halberds and poleaxes',
    pattern: /\b(?:halberd|halberds|poleaxe|poleaxes|polearm|polearms)\b/i,
    separateFamilies: ['compound-head polearm'],
    childFamilies: ['halberd and poleaxe children when head assembly contracts differ'],
    structuralDirections: ['axe blade plus thrusting point', 'hammer or hook secondary feature', 'long shaft'],
    constructionMaterialVariants: ['head and shaft material, faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'combat statistics', 'consumer ID']
  },
  {
    id: 'hammers',
    label: 'Hammers',
    pattern: /\b(?:hammer|hammers|mallet|mallets)\b/i,
    separateFamilies: ['hafted work hammer', 'war hammer when head and handling contract diverge'],
    childFamilies: ['smithing hammer', 'building mallet'],
    structuralDirections: ['single face', 'opposed peen', 'war pick or spike'],
    constructionMaterialVariants: ['head and haft construction'],
    conditionStates: ['new', 'used', 'weathered', 'damaged'],
    projectOnlyDataAliases: ['tier', 'profession', 'rarity', 'repair statistic', 'consumer ID']
  },
  {
    id: 'pickaxes',
    label: 'Pickaxes',
    pattern: /\b(?:pickaxe|pickaxes|mining pick|mining picks)\b/i,
    separateFamilies: ['hafted mining pickaxe'],
    childFamilies: ['specialized dual-purpose mining child only with distinct head topology'],
    structuralDirections: ['opposed point and adze', 'single point', 'head-to-haft proportion'],
    constructionMaterialVariants: ['head and haft construction'],
    conditionStates: ['new', 'used', 'weathered', 'damaged'],
    projectOnlyDataAliases: ['tier', 'resource efficiency', 'durability', 'consumer ID']
  },
  {
    id: 'shields',
    label: 'Shields',
    pattern: /\b(?:shield|shields|buckler|bucklers)\b/i,
    separateFamilies: ['round shield', 'tower or kite shield'],
    childFamilies: ['buckler under round shield when grip and scale remain compatible'],
    structuralDirections: ['round', 'kite', 'tower', 'boss and rim construction'],
    constructionMaterialVariants: ['body, facing, rim, boss, and faction finish'],
    conditionStates: ['intact', 'worn', 'damaged', 'broken'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'block statistics', 'consumer ID']
  },
  {
    id: 'bows-crossbows',
    label: 'Bows and crossbows',
    pattern: /\b(?:bow|bows|longbow|longbows|shortbow|shortbows|crossbow|crossbows)\b/i,
    separateFamilies: ['tension bow', 'mechanical crossbow'],
    childFamilies: ['shortbow and longbow proportions', 'light, heavy, and repeating crossbow mechanisms'],
    structuralDirections: ['limb profile', 'draw length', 'stock and prod mechanism', 'repeating feed assembly'],
    constructionMaterialVariants: ['wood, composite, metal, string, and faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'range and reload statistics', 'consumer ID']
  },
  {
    id: 'staves',
    label: 'Staves',
    pattern: /\b(?:staff|staves)\b/i,
    separateFamilies: ['focus staff'],
    childFamilies: ['ritual or combat staff only with distinct assembly contract'],
    structuralDirections: ['single focus', 'forked focus', 'ornamental head assembly'],
    constructionMaterialVariants: ['wood, crystal, metal, magical treatment, faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'spell school', 'rarity', 'faction', 'consumer ID']
  },
  {
    id: 'firearms',
    label: 'Firearms',
    pattern: /\b(?:firearm|firearms|musket|muskets|pistol|pistols|gunpowder)\b/i,
    separateFamilies: ['black-powder long gun', 'black-powder sidearm'],
    childFamilies: ['mechanism-specific child when lock, barrel, and stock contracts diverge'],
    structuralDirections: ['long gun', 'sidearm', 'lock mechanism', 'barrel and stock proportion'],
    constructionMaterialVariants: ['wood, metal, ornament, and faction finish'],
    conditionStates: ['intact', 'worn', 'damaged'],
    projectOnlyDataAliases: ['tier', 'rarity', 'faction', 'ammo and reload statistics', 'consumer ID']
  },
  {
    id: 'repair-building-tools',
    label: 'Repair and building tools',
    pattern: /\b(?:repair kit|repair kits|builder tool|builder tools|building tool|building tools|chisel|chisels|tongs|smithing tool|smithing tools)\b/i,
    separateFamilies: ['repair tool kit', 'builder tool kit', 'smithing hand-tool kit'],
    childFamilies: ['individual hand tool when it has an independent geometry and grip contract'],
    structuralDirections: ['hammer', 'chisel', 'tongs', 'wrench or clamp', 'multi-tool assembly'],
    constructionMaterialVariants: ['tool-head, handle, case, and material treatment'],
    conditionStates: ['complete kit', 'used', 'damaged', 'depleted project state'],
    projectOnlyDataAliases: ['tier', 'profession', 'repair amount', 'crafting cost', 'consumer ID']
  }
];

export interface CatalogVariantVariationOutput {
  schemaVersion: '2.0';
  evidence: { sourceObservations: string; proposedVariationGuidance: string; acceptedDecisions: Array<{ decisionId: string; proposalId: string; proposalHash: string }> };
  kind: 'asset-forge-catalog-handheld-variation-output';
  sourceSnapshotId: string;
  policy: {
    archetypeGrammarImplemented: false;
    excludedFromStructuralDiversity: string[];
  };
  categories: Array<{
    id: string;
    label: string;
    sourceRecordCounts: { total: number; primary: number; derived: number; secondaryHint: number };
    mappingRelationshipCounts: Partial<Record<CatalogPhysicalRelationship, number>>;
    determination: Omit<VariationDefinition, 'id' | 'label' | 'pattern'>;
  }>;
  semanticHash: string;
}

export async function buildCatalogVariantVariationOutput(intake: CatalogIntakeState): Promise<CatalogVariantVariationOutput> {
  if (!intake.activeSnapshotId) throw new Error('catalog variation output requires an active Catalog Intake snapshot.');
  const activeRecords = intake.records.filter((record) => record.snapshotId === intake.activeSnapshotId && record.presence === 'current');
  const supersededProposalIds = new Set(intake.mappings
    .filter((mapping) => mapping.snapshotId === intake.activeSnapshotId && mapping.supersedesMappingId)
    .map((mapping) => mapping.supersedesMappingId!));
  const activeProposals = intake.mappings.filter((mapping) =>
    mapping.snapshotId === intake.activeSnapshotId && !supersededProposalIds.has(mapping.id));
  const categories = definitions.map((definition) => {
    const records = activeRecords.filter((record) => definition.pattern.test([
      record.displayName,
      record.sourceKey,
      record.rawFields['display-name'],
      record.rawFields.name,
      record.rawFields.type,
      record.rawFields.subtype,
      record.rawFields['category-path']
    ].filter(Boolean).join(' ')));
    const ids = new Set(records.map((record) => record.id));
    const relationships: Partial<Record<CatalogPhysicalRelationship, number>> = {};
    for (const mapping of activeProposals.filter((item) => item.recordIds.some((id) => ids.has(id)))) {
      relationships[mapping.relationship] = (relationships[mapping.relationship] ?? 0) + 1;
    }
    return {
      id: definition.id,
      label: definition.label,
      sourceRecordCounts: {
        total: records.length,
        primary: records.filter((record) => record.sourceKind === 'primary').length,
        derived: records.filter((record) => record.sourceKind === 'derived').length,
        secondaryHint: records.filter((record) => record.sourceKind === 'secondary-hint').length
      },
      mappingRelationshipCounts: relationships,
      determination: {
        separateFamilies: definition.separateFamilies,
        childFamilies: definition.childFamilies,
        structuralDirections: definition.structuralDirections,
        constructionMaterialVariants: definition.constructionMaterialVariants,
        conditionStates: definition.conditionStates,
        projectOnlyDataAliases: definition.projectOnlyDataAliases
      }
    };
  });
  const payload = {
    schemaVersion: '2.0' as const,
    kind: 'asset-forge-catalog-handheld-variation-output' as const,
    sourceSnapshotId: intake.activeSnapshotId,
    evidence: {
      sourceObservations: 'Category source counts describe observations, not physical eligibility or reviewer acceptance.',
      proposedVariationGuidance: 'Category determinations are proposed variation guidance, not accepted family decisions or an implemented archetype grammar.',
      acceptedDecisions: activeProposals.filter((mapping) => latestCatalogDisposition(intake, mapping.id) === 'accepted').map((mapping) => {
        const decision = intake.ledgers.flatMap((ledger) => ledger.decisions).filter((item) => item.mappingId === mapping.id).sort((left, right) => right.sequence - left.sequence)[0]!;
        return { decisionId: decision.id, proposalId: mapping.id, proposalHash: mapping.canonicalHash };
      }).sort((left, right) => left.proposalId.localeCompare(right.proposalId))
    },
    policy: {
      archetypeGrammarImplemented: false as const,
      excludedFromStructuralDiversity: ['recolor', 'tier', 'rarity', 'faction', 'wear', 'material name', 'minor uniform scaling']
    },
    categories
  };
  const output = { ...payload, semanticHash: await canonicalJsonSha256(payload) };
  const validation = validateCatalogVariantVariationOutput(output);
  if (!validation.valid) throw new Error('catalog variation output validation failed: ' + validation.issues.join('; '));
  return output;
}
