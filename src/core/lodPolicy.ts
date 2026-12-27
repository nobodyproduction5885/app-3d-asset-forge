import type { LodLevel, LodPhysicalClass, LodPolicySnapshot, LodPolicySnapshotV2, QualityProfile, ResolvedDetailProfile, ResolvedDetailProfileV2 } from '../types';
import { assertSupportedGenerator, assertSupportedLegacyGenerator, generatorCapabilityManifest, legacyGeneratorCapabilityManifest, QUALITY_ORDER } from './generators';

export const LOD_POLICY_VERSION = '2.0.0';
export const DETAIL_PROFILE_VERSION = '1.0.0';

const classRatios: Record<LodPhysicalClass, [number, number, number]> = {
  handheld: [1, 0.58, 0.28],
  'modular-structure': [1, 0.62, 0.34],
  'inventory-placeable': [1, 0.55, 0.26],
  mounted: [1, 0.6, 0.3],
  humanoid: [1, 0.64, 0.36],
  creature: [1, 0.62, 0.34],
  ship: [1, 0.66, 0.38]
};

const classDetail: Record<LodPhysicalClass, {
  radialSegments: number;
  curveSegments: number;
  repeatedDetailCount: number;
  surfaceSegments: number;
  structuralSegments: number;
}> = {
  handheld: { radialSegments: 24, curveSegments: 8, repeatedDetailCount: 5, surfaceSegments: 6, structuralSegments: 4 },
  'modular-structure': { radialSegments: 12, curveSegments: 4, repeatedDetailCount: 8, surfaceSegments: 9, structuralSegments: 7 },
  'inventory-placeable': { radialSegments: 22, curveSegments: 7, repeatedDetailCount: 6, surfaceSegments: 7, structuralSegments: 5 },
  mounted: { radialSegments: 26, curveSegments: 8, repeatedDetailCount: 6, surfaceSegments: 7, structuralSegments: 6 },
  humanoid: { radialSegments: 22, curveSegments: 10, repeatedDetailCount: 5, surfaceSegments: 8, structuralSegments: 5 },
  creature: { radialSegments: 20, curveSegments: 9, repeatedDetailCount: 6, surfaceSegments: 8, structuralSegments: 6 },
  ship: { radialSegments: 18, curveSegments: 8, repeatedDetailCount: 7, surfaceSegments: 10, structuralSegments: 8 }
};

const qualityMultiplier: Record<QualityProfile, number> = {
  'concept-direction': 0.72,
  draft: 0.84,
  'prototype-ready': 1,
  'game-ready': 1.08,
  'project-ready': 1.14,
  'production-candidate': 1.22,
  'hero-candidate': 1.3
};

function targetMultiplier(targetProfile: string): number {
  if (/cinematic|usd/i.test(targetProfile)) return 1.16;
  if (/web/i.test(targetProfile)) return 0.82;
  if (/unreal/i.test(targetProfile)) return 0.96;
  if (/engine-neutral/i.test(targetProfile)) return 0.92;
  return 1;
}

function scaleInteger(value: number, multiplier: number, minimum: number): number {
  return Math.max(minimum, Math.round(value * multiplier));
}

function resolveDetailProfileWithCapability(
  archetype: string,
  targetProfile: string,
  quality: QualityProfile,
  lodLevel: LodLevel,
  historicalV2: boolean
): ResolvedDetailProfile {
  const capability = historicalV2 ? assertSupportedLegacyGenerator(archetype) : assertSupportedGenerator(archetype);
  const generatorVersion = historicalV2 ? legacyGeneratorCapabilityManifest.generatorVersion : generatorCapabilityManifest.generatorVersion;
  const base = classDetail[capability.physicalClass];
  const multiplier = targetMultiplier(targetProfile) * qualityMultiplier[quality] * classRatios[capability.physicalClass][lodLevel];
  const qualityIndex = QUALITY_ORDER.indexOf(quality);
  return {
    schemaVersion: '1.0',
    profileVersion: DETAIL_PROFILE_VERSION,
    generatorVersion,
    generatorStage: capability.stage,
    supportedQualityCeiling: capability.supportedQualityCeiling,
    physicalClass: capability.physicalClass,
    targetProfile,
    quality,
    lodLevel,
    settings: {
      radialSegments: scaleInteger(base.radialSegments, multiplier, 4),
      curveSegments: scaleInteger(base.curveSegments, multiplier, 1),
      bevelSegments: lodLevel === 2 ? 1 : scaleInteger(3, multiplier, 1),
      includeBevel: qualityIndex >= QUALITY_ORDER.indexOf('draft'),
      repeatedDetailCount: scaleInteger(base.repeatedDetailCount, multiplier, 1),
      includeSecondaryParts: lodLevel < 2 || multiplier >= 0.75,
      includeOrnament: qualityIndex >= QUALITY_ORDER.indexOf('prototype-ready'),
      includeSupportDetails: lodLevel < 2 && multiplier >= 0.55,
      surfaceSegments: scaleInteger(base.surfaceSegments, multiplier, 2),
      structuralSegments: scaleInteger(base.structuralSegments, multiplier, 2)
    }
  };
}

export function resolveDetailProfile(
  archetype: string,
  targetProfile: string,
  quality: QualityProfile,
  lodLevel: LodLevel
): ResolvedDetailProfile {
  return resolveDetailProfileWithCapability(archetype, targetProfile, quality, lodLevel, false);
}

export function resolveLegacyDetailProfile(
  archetype: string,
  targetProfile: string,
  quality: QualityProfile,
  lodLevel: LodLevel
): ResolvedDetailProfileV2 {
  return resolveDetailProfileWithCapability(archetype, targetProfile, quality, lodLevel, true) as ResolvedDetailProfileV2;
}

export function resolveLodPolicy(archetype: string, targetProfile: string, quality: QualityProfile): LodPolicySnapshot {
  const capability = assertSupportedGenerator(archetype);
  const ratios = classRatios[capability.physicalClass];
  return {
    schemaVersion: '1.0',
    policyVersion: LOD_POLICY_VERSION,
    policyId: `${capability.lodPolicyId}:${targetProfile}:${quality}`,
    physicalClass: capability.physicalClass,
    targetProfile,
    quality,
    levels: ratios.map((ratio, level) => ({
      level: level as LodLevel,
      detailRatio: Number(Math.min(1, ratio * targetMultiplier(targetProfile) * qualityMultiplier[quality]).toFixed(3)),
      minimumTriangleRatio: level === 0 ? 1 : level === 1 ? 0.18 : 0.06,
      maximumTriangleRatio: level === 0 ? 1 : level === 1 ? 0.9 : 0.68,
      transitionScreenCoverage: level === 0
        ? { minimum: 0.45, maximum: 1 }
        : level === 1
          ? { minimum: 0.18, maximum: 0.45 }
          : { minimum: 0, maximum: 0.18 },
      detailProfile: resolveDetailProfile(archetype, targetProfile, quality, level as LodLevel)
    }))
  };
}

export function resolveLegacyLodPolicy(archetype: string, targetProfile: string, quality: QualityProfile): LodPolicySnapshotV2 {
  const capability = assertSupportedLegacyGenerator(archetype);
  const ratios = classRatios[capability.physicalClass];
  return {
    schemaVersion: '1.0',
    policyVersion: LOD_POLICY_VERSION,
    policyId: `${capability.lodPolicyId}:${targetProfile}:${quality}`,
    physicalClass: capability.physicalClass,
    targetProfile,
    quality,
    levels: ratios.map((ratio, level) => ({
      level: level as LodLevel,
      detailRatio: Number(Math.min(1, ratio * targetMultiplier(targetProfile) * qualityMultiplier[quality]).toFixed(3)),
      minimumTriangleRatio: level === 0 ? 1 : level === 1 ? 0.18 : 0.06,
      maximumTriangleRatio: level === 0 ? 1 : level === 1 ? 0.9 : 0.68,
      transitionScreenCoverage: level === 0
        ? { minimum: 0.45, maximum: 1 }
        : level === 1
          ? { minimum: 0.18, maximum: 0.45 }
          : { minimum: 0, maximum: 0.18 },
      detailProfile: resolveLegacyDetailProfile(archetype, targetProfile, quality, level as LodLevel)
    }))
  };
}

export function radialSegments(profile: ResolvedDetailProfile, requested: number, minimum = 4): number {
  const base = classDetail[profile.physicalClass].radialSegments;
  return Math.max(minimum, Math.round(requested * profile.settings.radialSegments / base));
}

export function curveSegments(profile: ResolvedDetailProfile, requested: number, minimum = 1): number {
  const base = classDetail[profile.physicalClass].curveSegments;
  return Math.max(minimum, Math.round(requested * profile.settings.curveSegments / base));
}

export function repeatedDetailCount(profile: ResolvedDetailProfile, requested: number, minimum = 1): number {
  const base = classDetail[profile.physicalClass].repeatedDetailCount;
  return Math.max(minimum, Math.min(requested, Math.round(requested * profile.settings.repeatedDetailCount / base)));
}

export function surfaceSegmentCount(profile: ResolvedDetailProfile, requested: number, minimum = 2): number {
  const base = classDetail[profile.physicalClass].surfaceSegments;
  return Math.max(minimum, Math.round(requested * profile.settings.surfaceSegments / base));
}
