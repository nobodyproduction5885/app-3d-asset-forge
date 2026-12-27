import type {
  AssetFamilySpec,
  AxeConstruction,
  BeaconConfiguration,
  FoundationConfiguration,
  ProductionAssetState,
  ProductionCondition,
  ProductionSelection,
  WallConfiguration
} from '../types';
import { BuildContractError } from './buildContract';

const AXE_CONSTRUCTIONS = new Set<AxeConstruction>(['bound-stone', 'forged-iron', 'forged-steel']);
const CONDITIONS = new Set<ProductionCondition>(['new', 'used', 'weathered']);
const FOUNDATION_CONFIGURATIONS = new Set<FoundationConfiguration>(['modular-foundation']);
const WALL_CONFIGURATIONS = new Set<WallConfiguration>(['straight', 'supported-wall', 'corner-assembly']);
const BEACON_CONFIGURATIONS = new Set<BeaconConfiguration>(['signal-beacon']);
const STRUCTURAL_STATES = new Set<ProductionAssetState>(['complete', 'construction-frame', 'damaged']);

function fail(detail: string): never {
  throw new BuildContractError('INVALID_PRODUCTION_SELECTION', detail);
}

function axisValues(spec: AssetFamilySpec, key: string): Set<string> {
  const axis = spec.family.variantAxes.find((entry) => entry.key === key);
  if (!axis) fail(`Production family ${spec.family.familySlug} does not declare the ${key} axis.`);
  return new Set(axis.values);
}

/** Stable structural/configuration identity. Asset state is deliberately excluded. */
export function productionVariantKey(selection: ProductionSelection): string {
  return 'construction' in selection && selection.construction
    ? `${selection.construction}-${selection.condition}`
    : selection.configuration;
}

/** Complete typed request identity used for deduplication and state-sensitive recipes. */
export function productionSelectionKey(selection: ProductionSelection): string {
  return `${productionVariantKey(selection)}:${selection.assetState}`;
}

export function productionOutputPath(selection: ProductionSelection, lod: 0 | 1 | 2): string {
  return `models/${productionVariantKey(selection)}/${selection.assetState}/lod${lod}.glb`;
}

export function productionMaterialInstanceId(baseMaterialRecipe: string, selection: ProductionSelection): string {
  return `${baseMaterialRecipe}-${productionVariantKey(selection)}-${selection.assetState}`;
}

export function productionSelectionForRepresentative(archetype: string, representative: string, assetState: ProductionAssetState = 'complete'): ProductionSelection {
  if (archetype === 'axe') {
    const known: Record<string, ProductionSelection> = {
      'bound-stone-new': { construction: 'bound-stone', condition: 'new', assetState: 'complete' },
      'bound-stone-used': { construction: 'bound-stone', condition: 'used', assetState: 'complete' },
      'bound-stone-weathered': { construction: 'bound-stone', condition: 'weathered', assetState: 'complete' },
      'forged-iron-new': { construction: 'forged-iron', condition: 'new', assetState: 'complete' },
      'forged-iron-used': { construction: 'forged-iron', condition: 'used', assetState: 'complete' },
      'forged-iron-weathered': { construction: 'forged-iron', condition: 'weathered', assetState: 'complete' },
      'forged-steel-new': { construction: 'forged-steel', condition: 'new', assetState: 'complete' },
      'forged-steel-used': { construction: 'forged-steel', condition: 'used', assetState: 'complete' },
      'forged-steel-weathered': { construction: 'forged-steel', condition: 'weathered', assetState: 'complete' }
    };
    const selection = known[representative];
    if (!selection) fail(`Unknown axe representative ${representative}.`);
    return structuredClone(selection);
  }
  if (archetype === 'foundation' && representative === 'modular-foundation') return { configuration: 'modular-foundation', assetState };
  if (archetype === 'wall' && ['straight', 'supported-wall', 'corner-assembly'].includes(representative)) return { configuration: representative as WallConfiguration, assetState };
  if (archetype === 'beacon' && representative === 'signal-beacon' && assetState === 'complete') return { configuration: 'signal-beacon', assetState: 'complete' };
  fail(`Unknown or unsupported representative ${representative} for ${archetype}.`);
}

export function assertProductionSelection(spec: AssetFamilySpec, value: unknown): asserts value is ProductionSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Production selection must be an object.');
  const selection = value as Record<string, unknown>;
  const keys = Object.keys(selection);
  const allowedKeys = new Set(['construction', 'condition', 'configuration', 'assetState']);
  if (keys.some((key) => !allowedKeys.has(key))) fail(`Production selection contains unknown dimensions: ${keys.filter((key) => !allowedKeys.has(key)).join(', ')}.`);
  const archetype = spec.family.classification.archetype;
  const state = selection.assetState;
  if (typeof state !== 'string' || !STRUCTURAL_STATES.has(state as ProductionAssetState)) fail(`Unknown asset state ${String(state)}.`);

  if (archetype === 'axe') {
    if ('configuration' in selection) fail('Axes cannot select structural configuration or state dimensions.');
    if (typeof selection.construction !== 'string' || !AXE_CONSTRUCTIONS.has(selection.construction as AxeConstruction)) fail(`Unknown axe construction ${String(selection.construction)}.`);
    if (typeof selection.condition !== 'string' || !CONDITIONS.has(selection.condition as ProductionCondition)) fail(`Unknown production condition ${String(selection.condition)}.`);
    if (state !== 'complete') fail(`Axe does not implement asset state ${state}.`);
    if (!axisValues(spec, 'construction').has(selection.construction)) fail(`Construction ${selection.construction} is absent from the family construction axis.`);
    if (!axisValues(spec, 'condition').has(selection.condition)) fail(`Condition ${selection.condition} is absent from the family condition axis.`);
    return;
  }

  if ('construction' in selection || 'condition' in selection) fail(`${archetype} cannot select axe construction or condition dimensions.`);
  if (typeof selection.configuration !== 'string') fail(`${archetype} requires a typed configuration.`);
  const configurations = archetype === 'foundation'
    ? FOUNDATION_CONFIGURATIONS
    : archetype === 'wall'
      ? WALL_CONFIGURATIONS
      : archetype === 'beacon'
        ? BEACON_CONFIGURATIONS
        : undefined;
  if (!configurations || !configurations.has(selection.configuration as never)) fail(`Unknown or unsupported ${archetype} configuration ${selection.configuration}.`);
  if (!axisValues(spec, 'configuration').has(selection.configuration)) fail(`Configuration ${selection.configuration} is absent from the family configuration axis.`);
  if (archetype === 'beacon' && state !== 'complete') fail(`Beacon does not implement asset state ${state}.`);
}

export function normalizeProductionSelections(spec: AssetFamilySpec, values: unknown[]): Array<{ selection: ProductionSelection; variantKey: string; selectionKey: string }> {
  if (values.length === 0) fail('At least one production selection is required.');
  const requests = new Set<string>();
  return values.map((value) => {
    assertProductionSelection(spec, value);
    const variantKey = productionVariantKey(value);
    const selectionKey = productionSelectionKey(value);
    if (requests.has(selectionKey)) fail(`Duplicate production request ${selectionKey}.`);
    requests.add(selectionKey);
    return { selection: structuredClone(value), variantKey, selectionKey };
  });
}
