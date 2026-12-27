import type { AppState, AssetFamilySpec, FamilyRecord } from '../types';
import type { FamilyAssistanceHistory } from '../core/assistanceHistory';
import { generateCandidates, generateLegacyCandidates } from '../core/candidates';
import { parseCatalogText } from '../core/catalog';
import { createEmptyCatalogIntake } from '../core/catalogContracts';
import { createFamilySpecFromDescription } from '../core/spec';
import { sampleCatalogDemandText } from '../data/sampleCatalogPlan';

export function createFamilyRecord(spec: AssetFamilySpec, candidates = generateCandidates(spec), assistance?: FamilyAssistanceHistory, selectedCandidateId?: string): FamilyRecord {
  const now = new Date().toISOString();
  if (selectedCandidateId && !candidates.some((candidate) => candidate.id === selectedCandidateId)) throw new Error('Selected candidate is not present in the family direction set.');
  const normalizedCandidates = selectedCandidateId ? candidates.map((candidate) => ({ ...candidate, selected: candidate.id === selectedCandidateId })) : candidates;
  return {
    id: spec.family.familyId,
    spec,
    candidates: normalizedCandidates,
    ...(selectedCandidateId ? { selectedCandidateId } : {}),
    buildIds: [],
    status: selectedCandidateId ? 'family-selected' : candidates.length > 0 ? 'directions-ready' : 'draft',
    createdAt: now,
    updatedAt: now,
    ...(assistance ? { assistance: structuredClone(assistance) } : {})
  };
}

export function createInitialState(): AppState {
  const axe = createFamilySpecFromDescription(
    'Create a grounded fantasy family of single-bit utility axes with bound-stone, forged-iron, and forged-steel construction. Keep the grip and proportions consistent. Target third-person Unity HDRP and Unreal gameplay.',
    'single-bit-utility-axe'
  );
  axe.projectBindings = [
    {
      projectId: 'game-sample-catalog',
      externalAssetIds: ['DEMO-OFFLINE-STONE-AXE', 'EQP-IRON-AXE', 'EQP-STEEL-AXE'],
      displayName: 'Stone / Iron / Steel Axe progression',
      gameplayRole: 'harvesting-tool',
      notes: 'Project IDs are aliases only; Asset Forge taxonomy remains canonical.'
    }
  ];
  const foundation = createFamilySpecFromDescription('A modular timber foundation with fixed 2.5 meter grid dimensions and structural snap points for Unity HDRP and Unreal.', 'modular-foundation');
  const wall = createFamilySpecFromDescription('A modular timber defensive wall for Unity HDRP and Unreal with left/right snap points, support sockets, construction states, and damage states.', 'modular-wall');
  const beacon = createFamilySpecFromDescription('A grounded signal beacon family for Unity HDRP and Unreal with wood-fire, iron-lantern, and crystal-core variants.', 'signal-beacon');
  foundation.generation.representativeVariants = ['modular-foundation'];
  wall.generation.representativeVariants = ['straight', 'supported-wall', 'corner-assembly'];
  beacon.generation.representativeVariants = ['signal-beacon'];
  // Keep the built-in production baseline accepted; new user families use the grammar default.
  const families = [createFamilyRecord(axe, generateLegacyCandidates(axe)), createFamilyRecord(foundation), createFamilyRecord(wall), createFamilyRecord(beacon)];
  const legacyCatalogRecords = parseCatalogText(sampleCatalogDemandText, 'game-sample-catalog');
  return {
    schemaVersion: 1,
    families,
    builds: [],
    ratings: [],
    pairwiseEvents: [],
    catalogRecords: legacyCatalogRecords,
    catalogIntake: createEmptyCatalogIntake(legacyCatalogRecords),
    activeFamilyId: axe.family.familyId,
    settings: {
      workspaceName: 'Asset Forge Local Workspace',
      activeProject: 'game-sample-catalog',
      defaultTarget: 'unity-hdrp-realtime',
      defaultQuality: 'prototype-ready',
      autosave: true,
      reduceMotion: false,
      aiMode: 'manual-schema'
    }
  };
}
