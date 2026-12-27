import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import familySchema from '../../schemas/asset-family-spec-v1.schema.json';
import buildManifestSchema from '../../schemas/asset-build-manifest-v1.schema.json';
import buildManifestV2Schema from '../../schemas/asset-build-manifest-v2.schema.json';
import buildManifestV2ExtendedSchema from '../../schemas/asset-build-manifest-v2-extended.schema.json';
import buildManifestV3Schema from '../../schemas/asset-build-manifest-v3.schema.json';
import projectBindingsSchema from '../../schemas/project-asset-bindings-v1.schema.json';
import unrealPlanSchema from '../../schemas/unreal-import-plan-v1.schema.json';
import unrealRequestSchema from '../../schemas/unreal-adapter-request-v1.schema.json';
import unrealResultSchema from '../../schemas/unreal-adapter-result-v1.schema.json';
import type { AssetBuildManifest, AssetBuildManifestV2, AssetBuildManifestV3, AssetFamilySpec, ProjectAssetBinding } from '../types';

export interface JsonSchemaContractResult {
  valid: boolean;
  issues: string[];
}

const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: true });
addFormats(ajv);
ajv.addSchema(buildManifestV2Schema);

const validators = {
  family: ajv.compile(familySchema),
  buildManifest: ajv.compile(buildManifestSchema),
  buildManifestV2: ajv.compile(buildManifestV2Schema),
  buildManifestV2Extended: ajv.compile({ ...buildManifestV2ExtendedSchema, $id: 'https://nobodyworld.example/schemas/asset-build-manifest-v2-extended.schema.json' }),
  buildManifestV3: ajv.compile(buildManifestV3Schema),
  projectBindings: ajv.compile(projectBindingsSchema),
  unrealPlan: ajv.compile(unrealPlanSchema),
  unrealRequest: ajv.compile(unrealRequestSchema),
  unrealResult: ajv.compile(unrealResultSchema)
} satisfies Record<string, ValidateFunction>;

function describeError(error: ErrorObject): string {
  const path = error.instancePath || '$';
  const detail = error.message ?? error.keyword;
  return `${path}: ${detail}`;
}

function run(validator: ValidateFunction, value: unknown): JsonSchemaContractResult {
  const valid = validator(value);
  return {
    valid,
    issues: valid ? [] : (validator.errors ?? []).map(describeError)
  };
}

function assertContract(name: string, result: JsonSchemaContractResult): void {
  if (!result.valid) throw new Error(`${name} JSON Schema validation failed:\n${result.issues.join('\n')}`);
}

export function validateFamilySpecJsonSchema(value: unknown): JsonSchemaContractResult {
  return run(validators.family, value);
}

export function validateBuildManifestJsonSchema(value: unknown): JsonSchemaContractResult {
  if (typeof value === 'object' && value !== null && 'schemaVersion' in value && value.schemaVersion === '3.0') {
    return run(validators.buildManifestV3, value);
  }
  if (typeof value === 'object' && value !== null && 'schemaVersion' in value && value.schemaVersion === '2.0') {
    return run(validators.buildManifestV2, value);
  }
  return run(validators.buildManifest, value);
}

export function validateBuildManifestV3JsonSchema(value: unknown): JsonSchemaContractResult {
  return run(validators.buildManifestV3, value);
}

export function validateBuildManifestV2JsonSchema(value: unknown): JsonSchemaContractResult {
  return run(validators.buildManifestV2, value);
}

export function validateExtendedBuildManifestV2JsonSchema(value: unknown): JsonSchemaContractResult {
  return run(validators.buildManifestV2Extended, value);
}

export function validateProjectBindingsJsonSchema(value: unknown): JsonSchemaContractResult {
  return run(validators.projectBindings, value);
}

export function assertFamilySpecJsonSchema(value: unknown): asserts value is AssetFamilySpec {
  assertContract('AssetFamilySpec v1.0', validateFamilySpecJsonSchema(value));
}

export function assertBuildManifestJsonSchema(value: unknown): asserts value is AssetBuildManifest {
  assertContract('AssetBuildManifest v1.0, v2.0, or v3.0', validateBuildManifestJsonSchema(value));
}

export function validateUnrealImportPlanJsonSchema(value: unknown): JsonSchemaContractResult { return run(validators.unrealPlan, value); }
export function validateUnrealAdapterRequestJsonSchema(value: unknown): JsonSchemaContractResult { return run(validators.unrealRequest, value); }
export function validateUnrealAdapterResultJsonSchema(value: unknown): JsonSchemaContractResult { return run(validators.unrealResult, value); }

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** Loads historical evidence without rewriting, enriching, or version-promoting it. */
export function loadBuildManifestReadOnly(value: unknown): Readonly<AssetBuildManifest> {
  const copy = structuredClone(value);
  assertBuildManifestJsonSchema(copy);
  return deepFreeze(copy);
}

/** Exact catalog v2 loader. This historical shape is frozen and never promoted to the later v2 or v3 contracts. */
export function loadExtendedBuildManifestV2ReadOnly(value: unknown): Readonly<AssetBuildManifestV2> {
  const copy = structuredClone(value);
  assertContract('Historical catalog AssetBuildManifest v2.0', validateExtendedBuildManifestV2JsonSchema(copy));
  return deepFreeze(copy as AssetBuildManifestV2);
}

export function assertV3RebuildForPackaging(value: AssetBuildManifest): asserts value is AssetBuildManifestV3 {
  if (value.schemaVersion !== '3.0') throw new Error(`LEGACY_REBUILD_REQUIRED: AssetBuildManifest v${value.schemaVersion} remains read-only and must be rebuilt as v3 before production packaging.`);
}

export function assertBuildManifestV2JsonSchema(value: unknown): asserts value is AssetBuildManifestV2 {
  assertContract('AssetBuildManifest v2.0', validateBuildManifestV2JsonSchema(value));
}

export function assertBuildManifestV3JsonSchema(value: unknown): asserts value is AssetBuildManifestV3 {
  assertContract('AssetBuildManifest v3.0', validateBuildManifestV3JsonSchema(value));
}

export function assertProjectBindingsJsonSchema(value: unknown): asserts value is ProjectAssetBinding[] {
  assertContract('ProjectAssetBinding list v1.0', validateProjectBindingsJsonSchema(value));
}
