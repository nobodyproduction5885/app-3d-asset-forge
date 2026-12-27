import type {
  CatalogCapabilityState,
  CatalogDemandFacet,
  CatalogMappingDecision,
  CatalogPhysicalMapping,
  CatalogSnapshotDiff,
  CatalogSourceRecord,
  ConsumerSourceDocument,
  ConsumerSourceSnapshot
} from '../types';
import { canonicalJsonSha256Sync } from './syncHash';
import { slugify } from './ids';

export const CATALOG_PARSER_VERSION = '3.2.0' as const;

export function documentIdentity(
  snapshot: Pick<ConsumerSourceSnapshot, 'repository' | 'branch' | 'commitSha' | 'treeSha' | 'parserVersion'>,
  document: Omit<ConsumerSourceDocument, 'documentId'>
): unknown {
  return {
    contract: 'asset-forge-consumer-document-v2',
    repository: snapshot.repository,
    branch: snapshot.branch,
    commitSha: snapshot.commitSha,
    treeSha: snapshot.treeSha,
    parserVersion: snapshot.parserVersion,
    path: document.path,
    role: document.role,
    gitBlobSha: document.gitBlobSha,
    contentSha256: document.contentSha256,
    byteLength: document.byteLength
  };
}

export function snapshotIdentity(snapshot: Omit<ConsumerSourceSnapshot, 'snapshotId' | 'manifestSha256'>): unknown {
  return { contract: 'asset-forge-consumer-source-snapshot-v2', ...snapshot };
}

export function manifestIdentity(snapshot: Omit<ConsumerSourceSnapshot, 'snapshotId' | 'manifestSha256'>): unknown {
  return { contract: 'asset-forge-consumer-source-manifest-v2', ...snapshot };
}

export function recordIdentity(record: CatalogSourceRecord, occurrence: number): unknown {
  return {
    contract: 'asset-forge-catalog-source-record-v3',
    snapshotId: record.snapshotId,
    repository: record.location.repository,
    path: record.location.path,
    sourceKind: record.sourceKind,
    sourceKey: record.sourceKey?.trim().toLocaleLowerCase('en-US') ?? null,
    fallbackSection: record.sourceKey ? null : record.location.section,
    fallbackName: record.sourceKey ? null : slugify(record.displayName)
      .replace(/(?:^|-)(?:t\d+|tier-?\d+|common|rare|epic|legendary|mythic|ember|iron|crystal|pirate|choir|neutral|stone|steel|wood|wooden|mithril|dragon)(?=-|$)/g, '')
      .replace(/-+/g, '-').replace(/^-|-$/g, ''),
    occurrence
  };
}

export function normalizedRowIdentity(record: CatalogSourceRecord): unknown {
  return {
    contract: 'asset-forge-catalog-normalized-row-v2',
    sourceKind: record.sourceKind,
    sourceKey: record.sourceKey,
    displayName: record.displayName.normalize('NFKC').replace(/\s+/g, ' ').trim(),
    tier: record.tier,
    sourceStatus: record.sourceStatus,
    rawFields: record.rawFields
  };
}

export function facetIdentity(facet: CatalogDemandFacet): unknown {
  return { contract: 'asset-forge-catalog-demand-facet-v1', recordId: facet.recordId, kind: facet.kind, sourceColumn: facet.sourceColumn };
}

export function normalizedFacetIdentity(facet: CatalogDemandFacet): unknown {
  return {
    contract: 'asset-forge-catalog-demand-facet-v1',
    recordId: facet.recordId,
    kind: facet.kind,
    sourceColumn: facet.sourceColumn,
    sourceValue: facet.sourceValue.normalize('NFKC').replace(/\s+/g, ' ').trim(),
    flags: [...facet.flags].sort()
  };
}

export function capabilityIdentity(capability: Omit<CatalogCapabilityState, 'id' | 'canonicalHash'>): unknown {
  return {
    contract: 'asset-forge-catalog-capability-v2',
    ...capability,
    compatibleTemplateIds: [...capability.compatibleTemplateIds].sort()
  };
}

export function mappingIdentity(mapping: Omit<CatalogPhysicalMapping, 'id' | 'canonicalHash'>): unknown {
  return {
    contract: 'asset-forge-catalog-mapping-proposal-v2',
    ...mapping,
    recordIds: [...mapping.recordIds].sort(),
    facetIds: [...mapping.facetIds].sort(),
    projectBindings: [...mapping.projectBindings].sort((left, right) => left.key.localeCompare(right.key) || left.value.localeCompare(right.value)),
    flags: [...mapping.flags].sort()
  };
}

export function decisionIdentity(decision: Omit<CatalogMappingDecision, 'id'>): unknown {
  return {
    contract: 'asset-forge-catalog-mapping-decision-v2',
    ...decision,
    recordEvidence: [...decision.recordEvidence].sort((left, right) => left.recordId.localeCompare(right.recordId)),
    facetEvidence: [...decision.facetEvidence].sort((left, right) => left.facetId.localeCompare(right.facetId))
  };
}

export function ledgerId(snapshotId: string): string {
  return canonicalJsonSha256Sync({ contract: 'asset-forge-catalog-mapping-ledger-id-v2', snapshotId });
}

export function ledgerHash(snapshotId: string, decisions: CatalogMappingDecision[]): string {
  return canonicalJsonSha256Sync({ contract: 'asset-forge-catalog-mapping-ledger-v2', snapshotId, decisions });
}

export function diffIdentity(diff: Omit<CatalogSnapshotDiff, 'id' | 'diffHash'>): unknown {
  return { contract: 'asset-forge-catalog-snapshot-diff-v2', ...diff };
}

export function diffId(fromSnapshotId: string, toSnapshotId: string): string {
  return canonicalJsonSha256Sync({ contract: 'asset-forge-catalog-snapshot-diff-id-v2', fromSnapshotId, toSnapshotId });
}

export function parseSemanticHash(
  snapshotId: string,
  parserVersion: string,
  records: CatalogSourceRecord[],
  facets: CatalogDemandFacet[],
  capabilities: CatalogCapabilityState[],
  mappings: CatalogPhysicalMapping[]
): string {
  return canonicalJsonSha256Sync({
    contract: 'asset-forge-catalog-parse-result-v2', parserVersion, snapshotId,
    records: records.map((record) => ({ ...record, presence: 'current' as const })).sort((left, right) => left.id.localeCompare(right.id)),
    facets: [...facets].sort((left, right) => left.id.localeCompare(right.id)),
    capabilities: [...capabilities].sort((left, right) => left.id.localeCompare(right.id)),
    mappings: [...mappings].sort((left, right) => left.id.localeCompare(right.id))
  });
}
