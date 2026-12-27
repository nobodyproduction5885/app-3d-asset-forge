import { findTemplateById, inferTemplate } from './taxonomy';
import { createId, slugify } from './ids';
import { mixSeed } from './random';
import { assertAssetFamilySpec } from './schema';
import { UnsupportedGeneratorError } from './generators';
import { assertFamilySpecJsonSchema } from './jsonSchemaContracts';
import type { AssetFamilySpec, TargetProfile, VariantAxis } from '../types';

const materialKeywords = ['stone', 'wood', 'copper', 'bronze', 'iron', 'steel', 'leather', 'cloth', 'crystal', 'mythrill', 'dragon steel', 'starshard', 'celestial alloy'];

function inferMaterials(description: string, fallback: string[]): string[] {
  const lower = description.toLowerCase();
  const found = materialKeywords.filter((material) => lower.includes(material));
  return found.length > 0 ? found.map(slugify) : fallback;
}

function inferTargets(description: string): TargetProfile[] {
  const lower = description.toLowerCase();
  const targets: TargetProfile[] = [];
  if (lower.includes('unreal')) targets.push({ profile: 'unreal-realtime', quality: 'game-ready', enabled: true });
  if (lower.includes('cinematic') || lower.includes('animation')) targets.push({ profile: 'cinematic-usd', quality: 'production-candidate', enabled: true });
  if (lower.includes('unity') || targets.length === 0) targets.unshift({ profile: 'unity-hdrp-realtime', quality: 'game-ready', enabled: true });
  return targets;
}

function inferStyle(description: string) {
  const lower = description.toLowerCase();
  const realistic = /realistic|grounded|aaa|pbr/.test(lower);
  const stylized = /stylized|cartoon|exaggerated/.test(lower);
  const ornate = /ornate|legendary|decorative/.test(lower);
  const weathered = /weathered|worn|used|damaged/.test(lower);
  return {
    name: realistic ? 'grounded-fantasy' : stylized ? 'stylized-fantasy' : 'balanced-fantasy',
    realism: realistic ? 0.86 : stylized ? 0.45 : 0.68,
    ornamentation: ornate ? 0.72 : 0.28,
    wear: weathered ? 0.7 : 0.32,
    asymmetry: stylized ? 0.36 : 0.14,
    groundedConstruction: realistic ? 0.9 : 0.72,
    notes: [realistic ? 'Prioritize believable construction and PBR response.' : 'Balance readability and production realism.', 'Preserve family coherence across all selected variants.']
  };
}

function descriptionSeed(description: string): number {
  let seed = 2166136261;
  for (let index = 0; index < description.length; index += 1) {
    seed ^= description.charCodeAt(index);
    seed = Math.imul(seed, 16777619);
  }
  return mixSeed(seed >>> 0, 'asset-family-spec');
}

export function createFamilySpecFromDescription(description: string, templateId?: string): AssetFamilySpec {
  const template = templateId ? findTemplateById(templateId) : inferTemplate(description);
  if (!template) throw new UnsupportedGeneratorError(templateId ?? description.trim());
  const now = new Date().toISOString();
  const familyId = createId('fam');
  const materials = template.id === 'single-bit-utility-axe'
    ? [...template.defaultMaterials]
    : inferMaterials(description, template.defaultMaterials);
  const conditionValues = /condition|weathered|used|worn/.test(description.toLowerCase()) ? ['new', 'used', 'weathered'] : ['new', 'used'];
  const productionAxes: Partial<Record<string, VariantAxis[]>> = {
    'modular-foundation': [{ key: 'configuration', label: 'Configuration', values: ['modular-foundation'], selectedValues: ['modular-foundation'], required: true }],
    'modular-wall': [{ key: 'configuration', label: 'Configuration', values: ['straight', 'supported-wall', 'corner-assembly'], selectedValues: ['straight', 'supported-wall', 'corner-assembly'], required: true }],
    'signal-beacon': [{ key: 'configuration', label: 'Configuration', values: ['signal-beacon'], selectedValues: ['signal-beacon'], required: true }]
  };
  const variantAxes: VariantAxis[] = productionAxes[template.id] ?? [
    { key: 'construction', label: 'Construction', values: materials, selectedValues: materials.slice(0, 3), required: true },
    { key: 'condition', label: 'Condition', values: conditionValues, selectedValues: conditionValues, required: false }
  ];
  const productionRepresentatives: Partial<Record<string, string[]>> = {
    'single-bit-utility-axe': ['bound-stone-used', 'forged-iron-used', 'forged-steel-new'].filter((key) => materials.some((material) => key.startsWith(`${material}-`))),
    'modular-foundation': ['modular-foundation'],
    'modular-wall': ['straight', 'supported-wall', 'corner-assembly'],
    'signal-beacon': ['signal-beacon']
  };
  const representativeVariants = productionRepresentatives[template.id]
    ?? variantAxes[0].selectedValues.map((material, index) => `${material}-${conditionValues[Math.min(index, conditionValues.length - 1)]}`);
  const spec: AssetFamilySpec = {
    schemaVersion: '1.0',
    family: {
      familyId,
      familySlug: template.familySlug,
      displayName: template.label,
      summary: description.trim() || template.description,
      classification: structuredClone(template.classification),
      familyDna: structuredClone(template.familyDna),
      variantAxes
    },
    styleProfile: inferStyle(description),
    generation: { directionCandidateCount: 4, representativeVariants, seedPolicy: 'fixed-per-candidate', baseSeed: descriptionSeed(`${template.familySlug}:${description}`) },
    targets: inferTargets(description),
    validationProfile: template.validationProfile,
    projectBindings: [],
    createdAt: now,
    updatedAt: now
  };
  assertAssetFamilySpec(spec);
  assertFamilySpecJsonSchema(spec);
  return spec;
}

export function normalizeImportedSpec(value: unknown): AssetFamilySpec {
  if (!value || typeof value !== 'object') throw new Error('The imported schema must be a JSON object.');
  const container = value as { spec?: unknown };
  const source = container.spec && typeof container.spec === 'object' ? container.spec : value;
  const raw = source as Partial<AssetFamilySpec>;
  const importedFamilySlug = (raw.family as { familySlug?: unknown } | undefined)?.familySlug;
  const now = new Date().toISOString();
  const normalized = {
    ...raw,
    schemaVersion: raw.schemaVersion ?? '1.0',
    family: raw.family ? {
      ...raw.family,
      familyId: raw.family.familyId || createId('fam'),
      familySlug: typeof importedFamilySlug === 'string' ? slugify(importedFamilySlug) : importedFamilySlug
    } : raw.family,
    createdAt: raw.createdAt || now,
    updatedAt: now
  };
  assertAssetFamilySpec(normalized);
  assertFamilySpecJsonSchema(normalized);
  return normalized;
}
