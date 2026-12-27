import capabilityDocument from '../data/generator-capabilities-v3.json';
import legacyCapabilityDocument from '../data/generator-capabilities-v2.json';
import type { GeneratorStage, LodPhysicalClass, QualityProfile } from '../types';

export type { GeneratorStage } from '../types';

export interface GeneratorCapabilityEntry {
  templateId: string;
  archetype: string;
  stage: GeneratorStage;
  supportedQualityCeiling: QualityProfile;
  physicalClass: LodPhysicalClass;
  lodPolicyId: string;
}

export interface GeneratorCapabilityManifest {
  schemaVersion: '3.0';
  generatorVersion: string;
  capabilities: GeneratorCapabilityEntry[];
}

export const generatorCapabilityManifest = capabilityDocument as GeneratorCapabilityManifest;

export interface GeneratorCapabilityManifestV2 {
  schemaVersion: '2.0';
  generatorVersion: string;
  capabilities: Array<GeneratorCapabilityEntry & {
    stage: 'blockout' | 'procedural-baseline';
    supportedQualityCeiling: 'draft' | 'prototype-ready';
  }>;
}

/** Frozen generator capabilities used only when reading or rebuilding v2 records. */
export const legacyGeneratorCapabilityManifest = legacyCapabilityDocument as GeneratorCapabilityManifestV2;

export const GENERATOR_STAGE_COMPATIBILITY: Readonly<Record<GeneratorStage, readonly QualityProfile[]>> = {
  blockout: ['concept-direction', 'draft'],
  'procedural-baseline': ['concept-direction', 'draft', 'prototype-ready'],
  'realtime-production': ['concept-direction', 'draft', 'prototype-ready', 'game-ready']
};

export const QUALITY_ORDER: readonly QualityProfile[] = [
  'concept-direction',
  'draft',
  'prototype-ready',
  'game-ready',
  'project-ready',
  'production-candidate',
  'hero-candidate'
];

const capabilityByArchetype = new Map(
  generatorCapabilityManifest.capabilities.map((entry) => [entry.archetype, entry])
);
const legacyCapabilityByArchetype = new Map(
  legacyGeneratorCapabilityManifest.capabilities.map((entry) => [entry.archetype, entry])
);

export class UnsupportedGeneratorError extends Error {
  readonly code = 'UNSUPPORTED_GENERATOR';

  constructor(readonly archetype: string) {
    super(`No declared generator capability exists for archetype "${archetype}".`);
    this.name = 'UnsupportedGeneratorError';
  }
}

export function getGeneratorCapability(archetype: string): GeneratorCapabilityEntry | undefined {
  return capabilityByArchetype.get(archetype);
}

export function assertSupportedGenerator(archetype: string): GeneratorCapabilityEntry {
  const capability = getGeneratorCapability(archetype);
  if (!capability) throw new UnsupportedGeneratorError(archetype);
  return capability;
}

export function assertSupportedLegacyGenerator(archetype: string): GeneratorCapabilityManifestV2['capabilities'][number] {
  const capability = legacyCapabilityByArchetype.get(archetype);
  if (!capability) throw new UnsupportedGeneratorError(archetype);
  return capability;
}

export interface GeneratorQualityCompatibility {
  supported: boolean;
  requestedQuality: QualityProfile;
  ceiling: QualityProfile;
  stage: GeneratorStage;
  explanation: string;
}

export function resolveGeneratorQualityCompatibility(
  archetype: string,
  quality: QualityProfile
): GeneratorQualityCompatibility {
  const capability = assertSupportedGenerator(archetype);
  const declared = GENERATOR_STAGE_COMPATIBILITY[capability.stage];
  const supported = declared.includes(quality)
    && QUALITY_ORDER.indexOf(quality) <= QUALITY_ORDER.indexOf(capability.supportedQualityCeiling);
  return {
    supported,
    requestedQuality: quality,
    ceiling: capability.supportedQualityCeiling,
    stage: capability.stage,
    explanation: supported
      ? `${capability.stage} supports the ${quality} declaration.`
      : `${capability.stage} supports quality claims only through ${capability.supportedQualityCeiling}; ${quality} requires a future generator stage.`
  };
}

export function resolveLegacyGeneratorQualityCompatibility(
  archetype: string,
  quality: QualityProfile
): GeneratorQualityCompatibility {
  const capability = assertSupportedLegacyGenerator(archetype);
  const declared = GENERATOR_STAGE_COMPATIBILITY[capability.stage];
  const supported = declared.includes(quality)
    && QUALITY_ORDER.indexOf(quality) <= QUALITY_ORDER.indexOf(capability.supportedQualityCeiling);
  return {
    supported,
    requestedQuality: quality,
    ceiling: capability.supportedQualityCeiling,
    stage: capability.stage,
    explanation: supported
      ? `${capability.stage} supports the ${quality} declaration.`
      : `${capability.stage} supports quality claims only through ${capability.supportedQualityCeiling}; ${quality} requires a future generator stage.`
  };
}
