import type {
  CatalogCapabilityState, CatalogDemandFacet, CatalogIntakeState, CatalogMappingDecision,
  CatalogMappingLedger, CatalogParseResult, CatalogPhysicalMapping, CatalogSnapshotDiff,
  CatalogSnapshotDiffEntry, CatalogSourceRecord, CatalogSourceRecordV1, ConsumerSourceDocument,
  ConsumerSourceSnapshot
} from '../types';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import legacySnapshotSchema from '../../schemas/consumer-source-snapshot-v1.schema.json';
import recordSchema from '../../schemas/catalog-source-record-v2.schema.json';
import facetSchema from '../../schemas/catalog-demand-facet-v1.schema.json';
import legacyCapabilitySchema from '../../schemas/catalog-capability-state-v1.schema.json';
import legacyMappingSchema from '../../schemas/catalog-physical-mapping-v1.schema.json';
import legacyDecisionSchema from '../../schemas/catalog-mapping-decision-v1.schema.json';
import legacyLedgerSchema from '../../schemas/catalog-mapping-ledger-v1.schema.json';
import legacyDiffSchema from '../../schemas/catalog-snapshot-diff-v1.schema.json';
import legacyCatalogSchema from '../../schemas/native-catalog-source-v2.schema.json';
import {
  capabilityIdentity, decisionIdentity, diffId, diffIdentity, documentIdentity, facetIdentity,
  ledgerHash, ledgerId, manifestIdentity, mappingIdentity, normalizedFacetIdentity,
  normalizedRowIdentity, parseSemanticHash, recordIdentity, snapshotIdentity
} from './catalogIdentity';
import { canonicalJson, assertCaseInsensitiveUniquePaths } from '../workspace/contracts';
import { canonicalJsonSha256Sync } from './syncHash';

interface LegacyDocument extends Omit<ConsumerSourceDocument, 'schemaVersion'> { schemaVersion: '1.0' }
interface LegacySnapshot extends Omit<ConsumerSourceSnapshot, 'schemaVersion' | 'parserVersion' | 'authorityEvidence' | 'documents'> {
  schemaVersion: '1.0';
  documents: LegacyDocument[];
}
interface LegacyCapability extends Omit<CatalogCapabilityState, 'schemaVersion' | 'canonicalHash' | 'snapshotId'> {
  schemaVersion: '1.0';
  selectedTemplateId: string | null;
}
interface LegacyMapping extends Omit<CatalogPhysicalMapping, 'schemaVersion' | 'canonicalHash' | 'selectedTemplateId' | 'capabilityId' | 'supersedesMappingId'> {
  schemaVersion: '1.0';
}
interface LegacyDecision extends Pick<CatalogMappingDecision, 'id' | 'mappingId' | 'disposition' | 'rationale' | 'sequence' | 'supersedesDecisionId'> {
  schemaVersion: '1.0';
}
interface LegacyLedger extends Omit<CatalogMappingLedger, 'schemaVersion' | 'decisions'> {
  schemaVersion: '1.0';
  decisions: LegacyDecision[];
}
interface LegacyDiff extends Omit<CatalogSnapshotDiff, 'schemaVersion' | 'fromParserVersion' | 'toParserVersion'> {
  schemaVersion: '1.0';
}
interface LegacyParseResult extends Omit<CatalogParseResult, 'schemaVersion' | 'parserVersion'> { schemaVersion: '1.0' }
interface LegacyCatalogIntake {
  schemaVersion: '2.0';
  kind: 'asset-forge-catalog-source';
  snapshots: LegacySnapshot[];
  activeSnapshotId: string | null;
  records: CatalogSourceRecord[];
  facets: CatalogDemandFacet[];
  capabilities: LegacyCapability[];
  mappings: LegacyMapping[];
  ledgers: LegacyLedger[];
  diffs: LegacyDiff[];
  parseResults: LegacyParseResult[];
  legacyRecords: CatalogSourceRecordV1[];
}

const LEGACY_PARSER_VERSION = '2.0.0';
const legacyAjv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true, validateFormats: true });
addFormats(legacyAjv);
for (const schema of [
  legacySnapshotSchema, recordSchema, facetSchema, legacyCapabilitySchema, legacyMappingSchema,
  legacyDecisionSchema, legacyLedgerSchema, legacyDiffSchema, legacyCatalogSchema
]) legacyAjv.addSchema(schema);
const validateLegacyCatalog = legacyAjv.getSchema(legacyCatalogSchema.$id)!;

export function migrateCatalogIntakeV2(value: LegacyCatalogIntake): CatalogIntakeState {
  if (value.schemaVersion !== '2.0' || value.kind !== 'asset-forge-catalog-source') throw new Error('Only native catalog v2 can be migrated to v3.');
  if (!validateLegacyCatalog(value)) {
    const details = (validateLegacyCatalog.errors ?? []).slice(0, 12)
      .map((error) => (error.instancePath || '$') + ': ' + (error.message ?? error.keyword)).join('\n');
    throw new Error('Native catalog v2 migration failed structural validation:\n' + details);
  }
  if (value.ledgers.some((ledger) => ledger.decisions.length > 0)) {
    throw new Error('Native catalog v2 migration failed: legacy decisions lack immutable reviewed-evidence bindings and must be re-reviewed.');
  }
  if (value.snapshots.length || value.records.length || value.facets.length || value.mappings.length) {
    throw new Error('Populated legacy catalog evidence requires explicit source re-import; original bytes must be retained for recovery and re-review, not rehashed into verified evidence.');
  }
  const snapshotIds = new Map<string, string>();
  const documentIds = new Map<string, string>();
  const snapshots = value.snapshots.map((legacy): ConsumerSourceSnapshot => {
    assertCaseInsensitiveUniquePaths(legacy.documents.map((document) => document.path));
    const documentContext = {
      repository: legacy.repository, branch: legacy.branch, commitSha: legacy.commitSha,
      treeSha: legacy.treeSha, parserVersion: LEGACY_PARSER_VERSION
    };
    const documents = legacy.documents.map((document): ConsumerSourceDocument => {
      const withoutId: Omit<ConsumerSourceDocument, 'documentId'> = { ...document, schemaVersion: '2.0' };
      const documentId = canonicalJsonSha256Sync(documentIdentity(documentContext, withoutId));
      documentIds.set(legacy.snapshotId + ':' + document.documentId, documentId);
      return { ...withoutId, documentId };
    }).sort((left, right) => left.path.localeCompare(right.path));
    const withoutHashes: Omit<ConsumerSourceSnapshot, 'snapshotId' | 'manifestSha256'> = {
      schemaVersion: '2.0',
      parserVersion: LEGACY_PARSER_VERSION,
      authority: legacy.authority,
      authorityEvidence: {
        byteVerification: legacy.authority === 'git-object' ? 'git-blob-sha1' : 'sha256-content',
        repositoryAttestation: legacy.authority === 'git-object' ? 'external-unverified' : 'not-applicable'
      },
      repository: legacy.repository, branch: legacy.branch, commitSha: legacy.commitSha,
      treeSha: legacy.treeSha, documents
    };
    const snapshotId = canonicalJsonSha256Sync(snapshotIdentity(withoutHashes));
    snapshotIds.set(legacy.snapshotId, snapshotId);
    return { ...withoutHashes, snapshotId, manifestSha256: canonicalJsonSha256Sync(manifestIdentity(withoutHashes)) };
  });

  const recordIds = new Map<string, string>();
  const records = value.records.map((record) => ({
    ...record,
    snapshotId: snapshotIds.get(record.snapshotId) ?? fail('Record references an unknown legacy snapshot.'),
    documentId: documentIds.get(record.snapshotId + ':' + record.documentId) ?? fail('Record references an unknown legacy document.')
  }));
  const occurrences = new Map<string, number>();
  for (const record of [...records].sort((left, right) =>
    left.snapshotId.localeCompare(right.snapshotId) || left.location.path.localeCompare(right.location.path)
    || left.location.rowOrdinal - right.location.rowOrdinal || left.location.lineStart - right.location.lineStart)) {
    const key = record.snapshotId + ':' + canonicalJson(recordIdentity(record, 0));
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    const legacyId = record.id;
    record.id = canonicalJsonSha256Sync(recordIdentity(record, occurrence));
    record.normalizedRowHash = canonicalJsonSha256Sync(normalizedRowIdentity(record));
    recordIds.set(legacyId, record.id);
  }

  const facetIds = new Map<string, string>();
  const facets = value.facets.map((facet) => {
    const legacyId = facet.id;
    const next = {
      ...facet,
      snapshotId: snapshotIds.get(facet.snapshotId) ?? fail('Facet references an unknown legacy snapshot.'),
      recordId: recordIds.get(facet.recordId) ?? fail('Facet references an unknown legacy record.')
    };
    next.id = canonicalJsonSha256Sync(facetIdentity(next));
    next.normalizedFacetHash = canonicalJsonSha256Sync(normalizedFacetIdentity(next));
    facetIds.set(legacyId, next.id);
    return next;
  });

  const capabilityIds = new Map<string, string>();
  const selectedByFacet = new Map<string, string>();
  const capabilities = value.capabilities.map((legacy): CatalogCapabilityState => {
    const facetId = facetIds.get(legacy.facetId) ?? fail('Capability references an unknown legacy facet.');
    const snapshotId = facets.find((facet) => facet.id === facetId)!.snapshotId;
    if (legacy.selectedTemplateId) selectedByFacet.set(facetId, legacy.selectedTemplateId);
    const withoutIdentity: Omit<CatalogCapabilityState, 'id' | 'canonicalHash'> = {
      schemaVersion: '2.0', snapshotId, facetId,
      state: legacy.state === 'supported' ? 'requires-template-selection' : legacy.state,
      compatibleTemplateIds: [...legacy.compatibleTemplateIds].sort(), reason: legacy.reason,
      templateEvidence: [],
      technicalValidity: legacy.technicalValidity, humanApproval: legacy.humanApproval,
      engineAcceptance: legacy.engineAcceptance, projectAcceptance: legacy.projectAcceptance
    };
    const canonicalHash = canonicalJsonSha256Sync(capabilityIdentity(withoutIdentity));
    capabilityIds.set(legacy.id, canonicalHash);
    return { ...withoutIdentity, id: canonicalHash, canonicalHash };
  });

  const mappingIds = new Map<string, string>();
  const mappings = value.mappings.map((legacy): CatalogPhysicalMapping => {
    const recordIdsForMapping = legacy.recordIds.map((id) => recordIds.get(id) ?? fail('Mapping references an unknown legacy record.')).sort();
    const facetIdsForMapping = legacy.facetIds.map((id) => facetIds.get(id) ?? fail('Mapping references an unknown legacy facet.')).sort();
    const selectedCapability = capabilities.find((capability) => facetIdsForMapping.includes(capability.facetId) && selectedByFacet.has(capability.facetId));
    const withoutIdentity: Omit<CatalogPhysicalMapping, 'id' | 'canonicalHash'> = {
      schemaVersion: '2.0',
      snapshotId: snapshotIds.get(legacy.snapshotId) ?? fail('Mapping references an unknown legacy snapshot.'),
      recordIds: recordIdsForMapping, facetIds: facetIdsForMapping, relationship: legacy.relationship,
      proposedFamilySlug: legacy.proposedFamilySlug, parentFamilySlug: legacy.parentFamilySlug,
      variantKey: legacy.variantKey, componentKey: legacy.componentKey,
      projectBindings: [...legacy.projectBindings].sort((left, right) => left.key.localeCompare(right.key) || left.value.localeCompare(right.value)),
      flags: [...legacy.flags].sort(), confidence: legacy.confidence,
      selectedTemplateId: selectedCapability ? selectedByFacet.get(selectedCapability.facetId)! : null,
      capabilityId: selectedCapability?.id ?? null, supersedesMappingId: null
    };
    const canonicalHash = canonicalJsonSha256Sync(mappingIdentity(withoutIdentity));
    mappingIds.set(legacy.id, canonicalHash);
    return { ...withoutIdentity, id: canonicalHash, canonicalHash };
  });

  const decisionIds = new Map<string, string>();
  const ledgers = value.ledgers.map((legacy): CatalogMappingLedger => {
    const snapshotId = snapshotIds.get(legacy.snapshotId) ?? fail('Ledger references an unknown legacy snapshot.');
    const decisions = [...legacy.decisions].sort((left, right) => left.sequence - right.sequence).map((decision): CatalogMappingDecision => {
      const mappingId = mappingIds.get(decision.mappingId) ?? fail('Decision references an unknown legacy mapping.');
      const mapping = mappings.find((item) => item.id === mappingId)!;
      const capability = mapping.capabilityId ? capabilities.find((item) => item.id === mapping.capabilityId)! : null;
      const withoutId: Omit<CatalogMappingDecision, 'id'> = {
        schemaVersion: '2.0', snapshotId, mappingId, mappingCanonicalHash: mapping.canonicalHash,
        recordEvidence: mapping.recordIds.map((recordId) => ({ recordId, normalizedRowHash: records.find((item) => item.id === recordId)!.normalizedRowHash, canonicalHash: canonicalJsonSha256Sync({ ...records.find((item) => item.id === recordId), presence: 'current' }) })),
        facetEvidence: mapping.facetIds.map((facetId) => ({ facetId, normalizedFacetHash: facets.find((item) => item.id === facetId)!.normalizedFacetHash })),
        selectedTemplateId: mapping.selectedTemplateId, capabilityId: mapping.capabilityId,
        capabilityCanonicalHash: capability?.canonicalHash ?? null, disposition: decision.disposition,
        rationale: decision.rationale, sequence: decision.sequence,
        supersedesDecisionId: decision.supersedesDecisionId ? decisionIds.get(decision.supersedesDecisionId) ?? fail('Decision supersession is out of order.') : null
      };
      const id = canonicalJsonSha256Sync(decisionIdentity(withoutId));
      decisionIds.set(decision.id, id);
      return { ...withoutId, id };
    });
    return { schemaVersion: '2.0', id: ledgerId(snapshotId), snapshotId, decisions, ledgerHash: ledgerHash(snapshotId, decisions) };
  });

  const mapEntries = (entries: CatalogSnapshotDiffEntry[]) => entries.map((entry) => ({
    ...entry,
    priorRecordIds: entry.priorRecordIds.map((id) => recordIds.get(id) ?? fail('Diff references an unknown legacy record.')).sort(),
    currentRecordIds: entry.currentRecordIds.map((id) => recordIds.get(id) ?? fail('Diff references an unknown legacy record.')).sort()
  }));
  const diffs = value.diffs.map((legacy): CatalogSnapshotDiff => {
    const withoutHashes: Omit<CatalogSnapshotDiff, 'id' | 'diffHash'> = {
      schemaVersion: '2.0',
      fromSnapshotId: snapshotIds.get(legacy.fromSnapshotId) ?? fail('Diff references an unknown legacy snapshot.'),
      toSnapshotId: snapshotIds.get(legacy.toSnapshotId) ?? fail('Diff references an unknown legacy snapshot.'),
      fromParserVersion: LEGACY_PARSER_VERSION, toParserVersion: LEGACY_PARSER_VERSION,
      added: mapEntries(legacy.added), removed: mapEntries(legacy.removed), changed: mapEntries(legacy.changed),
      probableRenames: mapEntries(legacy.probableRenames), aliases: mapEntries(legacy.aliases),
      splits: mapEntries(legacy.splits), combined: mapEntries(legacy.combined), unchanged: mapEntries(legacy.unchanged)
    };
    return {
      ...withoutHashes, id: diffId(withoutHashes.fromSnapshotId, withoutHashes.toSnapshotId),
      diffHash: canonicalJsonSha256Sync(diffIdentity(withoutHashes))
    };
  });
  const parseResults = value.parseResults.map((result): CatalogParseResult => {
    const snapshotId = snapshotIds.get(result.snapshotId) ?? fail('Parse result references an unknown legacy snapshot.');
    return {
      ...result, schemaVersion: '2.0', parserVersion: LEGACY_PARSER_VERSION, snapshotId,
      semanticHash: parseSemanticHash(
        snapshotId, LEGACY_PARSER_VERSION,
        records.filter((record) => record.snapshotId === snapshotId),
        facets.filter((facet) => facet.snapshotId === snapshotId),
        capabilities.filter((capability) => capability.snapshotId === snapshotId),
        mappings.filter((mapping) => mapping.snapshotId === snapshotId && mapping.supersedesMappingId === null)
      )
    };
  });
  return {
    schemaVersion: '3.0', kind: 'asset-forge-catalog-source', snapshots,
    activeSnapshotId: value.activeSnapshotId ? snapshotIds.get(value.activeSnapshotId) ?? fail('Active snapshot is unknown.') : null,
    records: records.sort((left, right) => left.id.localeCompare(right.id)),
    facets: facets.sort((left, right) => left.id.localeCompare(right.id)),
    capabilities: capabilities.sort((left, right) => left.id.localeCompare(right.id)),
    mappings: mappings.sort((left, right) => left.id.localeCompare(right.id)),
    ledgers, diffs, parseResults, legacyRecords: structuredClone(value.legacyRecords)
  };
}

function fail(message: string): never {
  throw new Error('Native catalog v2 migration failed: ' + message);
}

export function isCatalogIntakeV2(value: unknown): value is LegacyCatalogIntake {
  return Boolean(value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === '2.0'
    && 'kind' in value && value.kind === 'asset-forge-catalog-source');
}
