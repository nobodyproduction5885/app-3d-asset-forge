import type { AppState, FamilyRecord, ProjectSettings } from '../types';
import { assertCatalogIntake, createEmptyCatalogIntake } from './catalogContracts';
import { isCatalogIntakeV2, migrateCatalogIntakeV2 } from './catalogMigration';
import { assertCollections } from './collections';
import { assertAssetFamilySpec } from './schema';
import { assertHandheldCandidate } from './handheldGrammar';
import type { AssetCandidate, AssetFamilySpec } from '../types';
import { assertFamilyAssistanceHistory } from './assistanceHistory';

const defaultSettings: ProjectSettings = {
  workspaceName: 'Asset Forge Local Workspace',
  activeProject: 'game-sample-catalog',
  defaultTarget: 'unity-hdrp-realtime',
  defaultQuality: 'game-ready',
  autosave: true,
  reduceMotion: false,
  aiMode: 'manual-schema'
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array.`);
  return value;
}

function migrateCanonicalProductionFamily(family: FamilyRecord): FamilyRecord {
  const next = structuredClone(family);
  const archetype = next.spec.family.classification.archetype;
  if (next.spec.family.familySlug === 'hafted-axe-single-bit-utility') {
    const aliases: Record<string, string> = {
      stone: 'bound-stone',
      iron: 'forged-iron',
      steel: 'forged-steel'
    };
    const construction = next.spec.family.variantAxes.find((axis) => axis.key === 'construction');
    if (construction) {
      construction.values = [...new Set(construction.values.map((value) => aliases[value] ?? value))];
      construction.selectedValues = [...new Set(construction.selectedValues.map((value) => aliases[value] ?? value))];
    }
    next.spec.generation.representativeVariants = ['bound-stone-used', 'forged-iron-used', 'forged-steel-new'];
    if (!next.spec.family.familyDna.requiredSockets.includes('impact-edge')) next.spec.family.familyDna.requiredSockets.push('impact-edge');
  } else if (archetype === 'foundation' && next.spec.family.familySlug === 'structure-foundation-modular') {
    next.spec.generation.representativeVariants = ['modular-foundation'];
  } else if (archetype === 'wall' && next.spec.family.familySlug === 'structure-wall-modular') {
    next.spec.generation.representativeVariants = ['straight', 'supported-wall', 'corner-assembly'];
  } else if (archetype === 'beacon' && next.spec.family.familySlug === 'placeable-signal-beacon') {
    next.spec.generation.representativeVariants = ['signal-beacon'];
  }
  return next;
}

export function normalizeWorkspace(value: unknown): AppState {
  if (!isRecord(value)) throw new Error('Workspace import must be a JSON object.');
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2) throw new Error('Only workspace schema versions 1 and 2 are supported.');
  const collections = value.collections ?? [];
  assertCollections(collections);
  if (value.schemaVersion === 1 && collections.length) throw new Error('Collections require workspace schema version 2; v1 is immutable.');

  const rawFamilies = requireArray(value.families, 'families');
  const families = rawFamilies.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`families[${index}] must be an object.`);
    assertAssetFamilySpec(entry.spec);
    const candidates = requireArray(entry.candidates, `families[${index}].candidates`);
    for (const [candidateIndex, candidate] of candidates.entries()) {
      if (!isRecord(candidate) || typeof candidate.id !== 'string' || !isRecord(candidate.parameters)) {
        throw new Error(`families[${index}].candidates[${candidateIndex}] is not a valid candidate record.`);
      }
      // Loading never assigns grammar to an unversioned historical candidate.
      // Unsupported versions fail closed, retaining the original recovery/source bytes.
      assertHandheldCandidate(entry.spec as AssetFamilySpec, candidate as unknown as AssetCandidate);
    }
    if (entry.assistance !== undefined) assertFamilyAssistanceHistory(entry.assistance);
    return migrateCanonicalProductionFamily(entry as unknown as FamilyRecord);
  });

  const settings = isRecord(value.settings) ? { ...defaultSettings, ...value.settings } : defaultSettings;
  if (typeof settings.workspaceName !== 'string' || typeof settings.activeProject !== 'string') throw new Error('Workspace settings are invalid.');

  const catalogRecords = requireArray(value.catalogRecords ?? [], 'catalogRecords') as AppState['catalogRecords'];
  const catalogCandidate = value.catalogIntake === undefined
    ? createEmptyCatalogIntake(catalogRecords)
    : structuredClone(value.catalogIntake);
  const catalogIntake = isCatalogIntakeV2(catalogCandidate) ? migrateCatalogIntakeV2(catalogCandidate) : catalogCandidate;
  assertCatalogIntake(catalogIntake);

  const normalized: AppState = {
    schemaVersion: value.schemaVersion,
    ...(value.schemaVersion === 2 ? { collections: structuredClone(collections) } : {}),
    families,
    builds: requireArray(value.builds ?? [], 'builds') as AppState['builds'],
    ratings: requireArray(value.ratings ?? [], 'ratings') as AppState['ratings'],
    pairwiseEvents: requireArray(value.pairwiseEvents ?? [], 'pairwiseEvents') as AppState['pairwiseEvents'],
    catalogRecords,
    catalogIntake,
    settings: settings as ProjectSettings,
    activeFamilyId: typeof value.activeFamilyId === 'string' ? value.activeFamilyId : undefined,
    lastSavedAt: typeof value.lastSavedAt === 'string' ? value.lastSavedAt : undefined
  };

  if (normalized.activeFamilyId && !normalized.families.some((family) => family.id === normalized.activeFamilyId)) {
    normalized.activeFamilyId = normalized.families[0]?.id;
  }
  return normalized;
}
