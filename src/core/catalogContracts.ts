import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import snapshotSchema from '../../schemas/consumer-source-snapshot-v2.schema.json';
import recordSchema from '../../schemas/catalog-source-record-v2.schema.json';
import facetSchema from '../../schemas/catalog-demand-facet-v1.schema.json';
import capabilitySchema from '../../schemas/catalog-capability-state-v2.schema.json';
import mappingSchema from '../../schemas/catalog-physical-mapping-v2.schema.json';
import decisionSchema from '../../schemas/catalog-mapping-decision-v2.schema.json';
import ledgerSchema from '../../schemas/catalog-mapping-ledger-v2.schema.json';
import diffSchema from '../../schemas/catalog-snapshot-diff-v2.schema.json';
import catalogSchema from '../../schemas/native-catalog-source-v3.schema.json';
import legacyCatalogVariantSchema from '../../schemas/catalog-handheld-variation-output-v1.schema.json';
import catalogVariantSchema from '../../schemas/catalog-handheld-variation-output-v2.schema.json';
import type {
  CatalogCapabilityState,
  CatalogDemandFacet,
  CatalogIntakeState,
  CatalogMappingDecision,
  CatalogMappingLedger,
  CatalogPhysicalMapping,
  CatalogSnapshotDiff,
  CatalogSourceRecord,
  CatalogSourceRecordV1,
  ConsumerSourceSnapshot
} from '../types';
import { catalogIntegrityIssues } from './catalogIntegrity';
import { canonicalJsonSha256Sync } from './syncHash';

export interface CatalogContractResult {
  valid: boolean;
  issues: string[];
}

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true, validateFormats: true });
addFormats(ajv);
for (const schema of [
  snapshotSchema,
  recordSchema,
  facetSchema,
  capabilitySchema,
  mappingSchema,
  decisionSchema,
  ledgerSchema,
  diffSchema,
  catalogSchema,
  legacyCatalogVariantSchema,
  catalogVariantSchema
]) ajv.addSchema(schema);

const validators = {
  snapshot: ajv.getSchema(snapshotSchema.$id)!,
  record: ajv.getSchema(recordSchema.$id)!,
  facet: ajv.getSchema(facetSchema.$id)!,
  capability: ajv.getSchema(capabilitySchema.$id)!,
  mapping: ajv.getSchema(mappingSchema.$id)!,
  decision: ajv.getSchema(decisionSchema.$id)!,
  ledger: ajv.getSchema(ledgerSchema.$id)!,
  diff: ajv.getSchema(diffSchema.$id)!,
  intake: ajv.getSchema(catalogSchema.$id)!,
  catalogVariant: ajv.getSchema(catalogVariantSchema.$id)!
} satisfies Record<string, ValidateFunction>;

function describe(error: ErrorObject): string {
  return `${error.instancePath || '$'}: ${error.message ?? error.keyword}`;
}

function validate(validator: ValidateFunction, value: unknown): CatalogContractResult {
  const valid = validator(value);
  return { valid, issues: valid ? [] : (validator.errors ?? []).map(describe) };
}

function relationshipIssues(intake: CatalogIntakeState): string[] {
  const issues: string[] = [];
  const unique = (label: string, values: string[]) => {
    if (new Set(values).size !== values.length) issues.push(`${label} IDs must be unique.`);
  };
  unique('Snapshot', intake.snapshots.map((item) => item.snapshotId));
  unique('Record', intake.records.map((item) => item.id));
  unique('Facet', intake.facets.map((item) => item.id));
  unique('Capability', intake.capabilities.map((item) => item.id));
  unique('Mapping', intake.mappings.map((item) => item.id));
  unique('Ledger', intake.ledgers.map((item) => item.id));
  unique('Diff', intake.diffs.map((item) => item.id));

  const snapshots = new Set(intake.snapshots.map((item) => item.snapshotId));
  const records = new Map(intake.records.map((item) => [item.id, item]));
  const facets = new Map(intake.facets.map((item) => [item.id, item]));
  const mappings = new Set(intake.mappings.map((item) => item.id));
  if (intake.activeSnapshotId !== null && !snapshots.has(intake.activeSnapshotId)) issues.push('activeSnapshotId must reference a retained snapshot.');
  for (const record of intake.records) {
    if (!snapshots.has(record.snapshotId)) issues.push(`Record ${record.id} references an unknown snapshot.`);
  }
  for (const facet of intake.facets) {
    if (!records.has(facet.recordId) || !snapshots.has(facet.snapshotId)) issues.push(`Facet ${facet.id} has an invalid source relationship.`);
  }
  for (const capability of intake.capabilities) {
    if (!facets.has(capability.facetId)) issues.push(`Capability ${capability.id} references an unknown facet.`);
  }
  for (const mapping of intake.mappings) {
    if (!snapshots.has(mapping.snapshotId)) issues.push(`Mapping ${mapping.id} references an unknown snapshot.`);
    if (mapping.recordIds.some((id) => !records.has(id)) || mapping.facetIds.some((id) => !facets.has(id))) {
      issues.push(`Mapping ${mapping.id} references unknown records or facets.`);
    }
  }
  for (const ledger of intake.ledgers) {
    if (!snapshots.has(ledger.snapshotId)) issues.push(`Ledger ${ledger.id} references an unknown snapshot.`);
    const sequences = ledger.decisions.map((decision) => decision.sequence);
    if (new Set(sequences).size !== sequences.length) issues.push(`Ledger ${ledger.id} decision sequences must be unique.`);
    for (const decision of ledger.decisions) if (!mappings.has(decision.mappingId)) issues.push(`Decision ${decision.id} references an unknown mapping.`);
  }
  if (issues.length === 0) issues.push(...catalogIntegrityIssues(intake));
  return issues;
}

export function createEmptyCatalogIntake(legacyRecords: CatalogSourceRecordV1[] = []): CatalogIntakeState {
  return {
    schemaVersion: '3.0',
    kind: 'asset-forge-catalog-source',
    snapshots: [],
    activeSnapshotId: null,
    records: [],
    facets: [],
    capabilities: [],
    mappings: [],
    ledgers: [],
    diffs: [],
    parseResults: [],
    legacyRecords: structuredClone(legacyRecords)
  };
}

export function validateConsumerSourceSnapshot(value: unknown): CatalogContractResult { return validate(validators.snapshot, value); }
export function validateCatalogSourceRecord(value: unknown): CatalogContractResult { return validate(validators.record, value); }
export function validateCatalogDemandFacet(value: unknown): CatalogContractResult { return validate(validators.facet, value); }
export function validateCatalogCapabilityState(value: unknown): CatalogContractResult { return validate(validators.capability, value); }
export function validateCatalogPhysicalMapping(value: unknown): CatalogContractResult { return validate(validators.mapping, value); }
export function validateCatalogMappingDecision(value: unknown): CatalogContractResult { return validate(validators.decision, value); }
export function validateCatalogMappingLedger(value: unknown): CatalogContractResult { return validate(validators.ledger, value); }
export function validateCatalogSnapshotDiff(value: unknown): CatalogContractResult { return validate(validators.diff, value); }
export function validateCatalogVariantVariationOutput(value: unknown): CatalogContractResult {
  const structural = validate(validators.catalogVariant, value);
  if (!structural.valid) return structural;
  const output = value as { semanticHash: string };
  const { semanticHash, ...payload } = output;
  return semanticHash === canonicalJsonSha256Sync(payload)
    ? structural
    : { valid: false, issues: ['catalog output semantic identity is invalid.'] };
}

export function validateCatalogIntake(value: unknown): CatalogContractResult {
  const structural = validate(validators.intake, value);
  if (!structural.valid) return structural;
  const issues = relationshipIssues(value as CatalogIntakeState);
  return { valid: issues.length === 0, issues };
}

export function assertCatalogIntake(value: unknown): asserts value is CatalogIntakeState {
  const result = validateCatalogIntake(value);
  if (!result.valid) throw new Error(`Catalog Intake v3 validation failed:\n${result.issues.slice(0, 24).join('\n')}`);
}

export type {
  CatalogCapabilityState,
  CatalogDemandFacet,
  CatalogIntakeState,
  CatalogMappingDecision,
  CatalogMappingLedger,
  CatalogPhysicalMapping,
  CatalogSnapshotDiff,
  CatalogSourceRecord,
  ConsumerSourceSnapshot
};
