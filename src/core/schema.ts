import type { AssetFamilySpec, AssetForm, AssetKind, QualityProfile } from '../types';

export interface SchemaIssue {
  path: string;
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  issues: SchemaIssue[];
}

const assetKinds = new Set<AssetKind>([
  'static-prop',
  'skeletal-asset',
  'wearable',
  'modular-structure',
  'vehicle',
  'effect',
  'derived-media'
]);

const assetForms = new Set<AssetForm>([
  'handheld',
  'placeable',
  'modular-kit',
  'humanoid',
  'creature',
  'watercraft',
  'mounted-weapon',
  'inventory-prop',
  'architectural-set',
  'effect-system'
]);

const qualities = new Set<QualityProfile>([
  'concept-direction',
  'draft',
  'prototype-ready',
  'game-ready',
  'project-ready',
  'production-candidate',
  'hero-candidate'
]);

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const variantKeyPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function push(issues: SchemaIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], path: string, issues: SchemaIssue[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) push(issues, path === '$' ? key : `${path}.${key}`, 'Unknown property is not allowed.');
  }
}

function requireRecord(value: unknown, path: string, issues: SchemaIssue[]): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    push(issues, path, 'Must be an object.');
    return undefined;
  }
  return value;
}

function requireString(value: unknown, path: string, issues: SchemaIssue[], minimumLength = 1): value is string {
  if (typeof value !== 'string' || value.trim().length < minimumLength) {
    push(issues, path, `Must be a string with at least ${minimumLength} non-whitespace character${minimumLength === 1 ? '' : 's'}.`);
    return false;
  }
  return true;
}

function requireBoolean(value: unknown, path: string, issues: SchemaIssue[]): value is boolean {
  if (typeof value !== 'boolean') {
    push(issues, path, 'Must be a boolean.');
    return false;
  }
  return true;
}

function requireFiniteNumber(value: unknown, path: string, issues: SchemaIssue[], minimum?: number, maximum?: number, integer = false): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    push(issues, path, 'Must be a finite number.');
    return false;
  }
  if (integer && !Number.isInteger(value)) push(issues, path, 'Must be an integer.');
  if (minimum !== undefined && value < minimum) push(issues, path, `Must be at least ${minimum}.`);
  if (maximum !== undefined && value > maximum) push(issues, path, `Must be at most ${maximum}.`);
  return true;
}

function requireStringList(value: unknown, path: string, issues: SchemaIssue[], minimumLength = 0): string[] | undefined {
  if (!Array.isArray(value)) {
    push(issues, path, 'Must be an array of strings.');
    return undefined;
  }
  const result: string[] = [];
  value.forEach((item, index) => {
    if (requireString(item, `${path}[${index}]`, issues)) result.push(item.trim());
  });
  if (result.length < minimumLength) push(issues, path, `Must contain at least ${minimumLength} value${minimumLength === 1 ? '' : 's'}.`);
  if (new Set(result).size !== result.length) push(issues, path, 'Must not contain duplicate values.');
  return result;
}

function requireVariantKeyList(value: unknown, path: string, issues: SchemaIssue[]): string[] | undefined {
  const keys = requireStringList(value, path, issues, 1);
  if (!keys) return undefined;
  keys.forEach((key, index) => {
    if (!variantKeyPattern.test(key)) push(issues, `${path}[${index}]`, 'Must be a safe lowercase portable variant key.');
  });
  return keys;
}

function requireDateTime(value: unknown, path: string, issues: SchemaIssue[]): void {
  if (!requireString(value, path, issues)) return;
  const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
  if (!rfc3339.test(value) || Number.isNaN(Date.parse(value))) push(issues, path, 'Must be a valid RFC 3339 date-time string.');
}

function validateProjectBinding(value: unknown, index: number, issues: SchemaIssue[]): void {
  const path = `projectBindings[${index}]`;
  const binding = requireRecord(value, path, issues);
  if (!binding) return;
  rejectUnknownKeys(binding, ['projectId', 'externalAssetIds', 'displayName', 'gameplayRole', 'gameplayTier', 'rarity', 'faction', 'notes'], path, issues);
  requireString(binding.projectId, `${path}.projectId`, issues);
  requireStringList(binding.externalAssetIds, `${path}.externalAssetIds`, issues);
  for (const key of ['displayName', 'gameplayRole', 'gameplayTier', 'rarity', 'faction', 'notes']) {
    if (binding[key] !== undefined && typeof binding[key] !== 'string') push(issues, `${path}.${key}`, 'Must be a string when provided.');
  }
}

export function validateAssetFamilySpec(value: unknown): SchemaValidationResult {
  const issues: SchemaIssue[] = [];
  const spec = requireRecord(value, '$', issues);
  if (!spec) return { valid: false, issues };
  rejectUnknownKeys(spec, ['schemaVersion', 'family', 'styleProfile', 'generation', 'targets', 'validationProfile', 'projectBindings', 'createdAt', 'updatedAt'], '$', issues);

  if (spec.schemaVersion !== '1.0') push(issues, 'schemaVersion', 'Only schema version "1.0" is supported.');

  const family = requireRecord(spec.family, 'family', issues);
  if (family) {
    rejectUnknownKeys(family, ['familyId', 'familySlug', 'displayName', 'summary', 'classification', 'familyDna', 'variantAxes'], 'family', issues);
    requireString(family.familyId, 'family.familyId', issues, 3);
    if (requireString(family.familySlug, 'family.familySlug', issues) && !slugPattern.test(family.familySlug)) {
      push(issues, 'family.familySlug', 'Must use lowercase kebab-case.');
    }
    requireString(family.displayName, 'family.displayName', issues, 3);
    requireString(family.summary, 'family.summary', issues, 3);

    const classification = requireRecord(family.classification, 'family.classification', issues);
    if (classification) {
      rejectUnknownKeys(classification, ['kind', 'form', 'archetype', 'capabilities'], 'family.classification', issues);
      if (!assetKinds.has(classification.kind as AssetKind)) push(issues, 'family.classification.kind', 'Contains an unsupported asset kind.');
      if (!assetForms.has(classification.form as AssetForm)) push(issues, 'family.classification.form', 'Contains an unsupported asset form.');
      requireString(classification.archetype, 'family.classification.archetype', issues);
      requireStringList(classification.capabilities, 'family.classification.capabilities', issues);
    }

    const dna = requireRecord(family.familyDna, 'family.familyDna', issues);
    if (dna) {
      rejectUnknownKeys(dna, ['parts', 'requiredSockets', 'materialSlots', 'silhouetteRules', 'lockedProperties', 'mutationBudget'], 'family.familyDna', issues);
      requireStringList(dna.parts, 'family.familyDna.parts', issues, 1);
      requireStringList(dna.requiredSockets, 'family.familyDna.requiredSockets', issues);
      requireStringList(dna.materialSlots, 'family.familyDna.materialSlots', issues, 1);
      requireStringList(dna.silhouetteRules, 'family.familyDna.silhouetteRules', issues, 1);
      requireStringList(dna.lockedProperties, 'family.familyDna.lockedProperties', issues, 1);
      requireFiniteNumber(dna.mutationBudget, 'family.familyDna.mutationBudget', issues, 0, 1);
    }

    if (!Array.isArray(family.variantAxes)) {
      push(issues, 'family.variantAxes', 'Must be an array.');
    } else {
      const axisKeys = new Set<string>();
      family.variantAxes.forEach((value, index) => {
        const path = `family.variantAxes[${index}]`;
        const axis = requireRecord(value, path, issues);
        if (!axis) return;
        rejectUnknownKeys(axis, ['key', 'label', 'values', 'selectedValues', 'required'], path, issues);
        if (requireString(axis.key, `${path}.key`, issues)) {
          if (!slugPattern.test(axis.key)) push(issues, `${path}.key`, 'Must use lowercase kebab-case.');
          if (axisKeys.has(axis.key)) push(issues, `${path}.key`, 'Must be unique across variant axes.');
          axisKeys.add(axis.key);
        }
        requireString(axis.label, `${path}.label`, issues);
        const values = requireStringList(axis.values, `${path}.values`, issues, 1);
        const selected = requireStringList(axis.selectedValues, `${path}.selectedValues`, issues);
        requireBoolean(axis.required, `${path}.required`, issues);
        if (values && selected) {
          for (const selectedValue of selected) {
            if (!values.includes(selectedValue)) push(issues, `${path}.selectedValues`, `Selected value "${selectedValue}" is not declared in values.`);
          }
          if (axis.required === true && selected.length === 0) push(issues, `${path}.selectedValues`, 'A required axis must select at least one value.');
        }
      });
    }
  }

  const style = requireRecord(spec.styleProfile, 'styleProfile', issues);
  if (style) {
    rejectUnknownKeys(style, ['name', 'realism', 'ornamentation', 'wear', 'asymmetry', 'groundedConstruction', 'notes'], 'styleProfile', issues);
    requireString(style.name, 'styleProfile.name', issues);
    for (const key of ['realism', 'ornamentation', 'wear', 'asymmetry', 'groundedConstruction']) {
      requireFiniteNumber(style[key], `styleProfile.${key}`, issues, 0, 1);
    }
    requireStringList(style.notes, 'styleProfile.notes', issues);
  }

  const generation = requireRecord(spec.generation, 'generation', issues);
  if (generation) {
    rejectUnknownKeys(generation, ['directionCandidateCount', 'representativeVariants', 'seedPolicy', 'baseSeed'], 'generation', issues);
    requireFiniteNumber(generation.directionCandidateCount, 'generation.directionCandidateCount', issues, 2, 8, true);
    requireVariantKeyList(generation.representativeVariants, 'generation.representativeVariants', issues);
    if (generation.seedPolicy !== 'fixed-per-candidate') push(issues, 'generation.seedPolicy', 'Must be "fixed-per-candidate".');
    requireFiniteNumber(generation.baseSeed, 'generation.baseSeed', issues, 0, 4_294_967_295, true);
  }

  if (!Array.isArray(spec.targets) || spec.targets.length === 0) {
    push(issues, 'targets', 'Must contain at least one target profile.');
  } else {
    spec.targets.forEach((value, index) => {
      const path = `targets[${index}]`;
      const target = requireRecord(value, path, issues);
      if (!target) return;
      rejectUnknownKeys(target, ['profile', 'quality', 'enabled'], path, issues);
      requireString(target.profile, `${path}.profile`, issues);
      if (!qualities.has(target.quality as QualityProfile)) push(issues, `${path}.quality`, 'Contains an unsupported quality profile.');
      requireBoolean(target.enabled, `${path}.enabled`, issues);
    });
    if (!spec.targets.some((value) => isRecord(value) && value.enabled === true)) push(issues, 'targets', 'At least one target profile must be enabled.');
  }

  requireString(spec.validationProfile, 'validationProfile', issues);
  if (!Array.isArray(spec.projectBindings)) {
    push(issues, 'projectBindings', 'Must be an array.');
  } else {
    spec.projectBindings.forEach((value, index) => validateProjectBinding(value, index, issues));
  }
  requireDateTime(spec.createdAt, 'createdAt', issues);
  requireDateTime(spec.updatedAt, 'updatedAt', issues);

  return { valid: issues.length === 0, issues };
}

export function assertAssetFamilySpec(value: unknown): asserts value is AssetFamilySpec {
  const result = validateAssetFamilySpec(value);
  if (!result.valid) {
    const summary = result.issues.slice(0, 8).map((issue) => `${issue.path}: ${issue.message}`).join('\n');
    const remainder = result.issues.length > 8 ? `\n…plus ${result.issues.length - 8} more issue(s).` : '';
    throw new Error(`Invalid AssetFamilySpec:\n${summary}${remainder}`);
  }
}
