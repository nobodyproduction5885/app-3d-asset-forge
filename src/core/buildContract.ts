import type { AssetCandidate, AssetFamilySpec } from '../types';

export type BuildContractErrorCode =
  | 'EMPTY_VARIANT_LIST'
  | 'UNSAFE_VARIANT_KEY'
  | 'RESERVED_VARIANT_KEY'
  | 'DUPLICATE_VARIANT_KEY'
  | 'UNDECLARED_VARIANT_KEY'
  | 'FOREIGN_CANDIDATE'
  | 'UNDECLARED_TARGET'
  | 'LEGACY_REBUILD_REQUIRED'
  | 'BUILD_IDENTITY_MISMATCH'
  | 'INVALID_PRODUCTION_SELECTION';

export class BuildContractError extends Error {
  constructor(readonly code: BuildContractErrorCode, message: string) {
    super(message);
    this.name = 'BuildContractError';
  }
}

const portableVariantKey = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const windowsReservedNames = /^(?:con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])$/i;

export function assertCandidateBelongsToFamily(spec: AssetFamilySpec, candidate: AssetCandidate): void {
  if (candidate.familyId !== spec.family.familyId) {
    throw new BuildContractError(
      'FOREIGN_CANDIDATE',
      `Candidate ${candidate.id} belongs to ${candidate.familyId}, not ${spec.family.familyId}.`
    );
  }
}

export function assertEnabledTarget(spec: AssetFamilySpec, targetProfile: string): void {
  if (!spec.targets.some((target) => target.enabled && target.profile === targetProfile)) {
    throw new BuildContractError('UNDECLARED_TARGET', `Target profile "${targetProfile}" is not enabled by the family specification.`);
  }
}

export function assertSafeDeclaredVariantKeys(spec: AssetFamilySpec, variantKeys: string[]): void {
  if (variantKeys.length === 0) {
    throw new BuildContractError('EMPTY_VARIANT_LIST', 'At least one declared representative variant is required.');
  }

  const declared = new Set(spec.generation.representativeVariants);
  const seenKeys = new Set<string>();
  const seenPaths = new Set<string>();
  for (const key of variantKeys) {
    if (!portableVariantKey.test(key) || key.includes('/') || key.includes('\\') || key.includes('..') || /^[A-Za-z]:/.test(key)) {
      throw new BuildContractError('UNSAFE_VARIANT_KEY', `Variant key "${key}" is not a safe portable key.`);
    }
    if (windowsReservedNames.test(key)) {
      throw new BuildContractError('RESERVED_VARIANT_KEY', `Variant key "${key}" is reserved on Windows.`);
    }
    const foldedKey = key.toLowerCase();
    if (seenKeys.has(foldedKey)) {
      throw new BuildContractError('DUPLICATE_VARIANT_KEY', `Variant key "${key}" is duplicated.`);
    }
    seenKeys.add(foldedKey);
    if (!declared.has(key)) {
      throw new BuildContractError('UNDECLARED_VARIANT_KEY', `Variant key "${key}" is not declared by the family specification.`);
    }
    const path = `${spec.family.familySlug}__${key}.glb`.toLowerCase();
    if (seenPaths.has(path)) {
      throw new BuildContractError('DUPLICATE_VARIANT_KEY', `Variant key "${key}" collides with another generated filename.`);
    }
    seenPaths.add(path);
  }
}
