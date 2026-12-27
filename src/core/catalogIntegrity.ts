import type {
  CatalogIntakeState,
  ConsumerSourceSnapshot
} from '../types';
import { assertCaseInsensitiveUniquePaths, canonicalJson } from '../workspace/contracts';
import {
  capabilityIdentity, decisionIdentity, diffId, diffIdentity, documentIdentity,
  facetIdentity, ledgerHash, ledgerId, manifestIdentity, mappingIdentity,
  normalizedFacetIdentity, normalizedRowIdentity, parseSemanticHash, recordIdentity, snapshotIdentity
} from './catalogIdentity';
import { canonicalJsonSha256Sync, sha256HexSync } from './syncHash';
import { compatibleCatalogTemplates } from './catalogIntake';

export function catalogIntegrityIssues(intake: CatalogIntakeState): string[] {
  const issues: string[] = [];
  const snapshots = new Map(intake.snapshots.map((item) => [item.snapshotId, item]));
  const records = new Map(intake.records.map((item) => [item.id, item]));
  const facets = new Map(intake.facets.map((item) => [item.id, item]));
  const capabilities = new Map(intake.capabilities.map((item) => [item.id, item]));
  const mappings = new Map(intake.mappings.map((item) => [item.id, item]));
  const documents = new Map<string, { snapshot: ConsumerSourceSnapshot; document: ConsumerSourceSnapshot['documents'][number] }>();
  if (intake.activeSnapshotId !== (intake.snapshots.at(-1)?.snapshotId ?? null)) issues.push('Active snapshot must be the latest retained interpretation.');
  for (const collection of [intake.records, intake.facets, intake.capabilities, intake.mappings]) {
    if (collection.some((item, index) => index > 0 && collection[index - 1]!.id.localeCompare(item.id) >= 0)) issues.push('Evidence identities must be unique and deterministically ordered.');
  }

  for (const snapshot of intake.snapshots) {
    if (!['3.0.0', '3.1.0', '3.2.0'].includes(snapshot.parserVersion)) issues.push('Snapshot parser version has no registered interpretation contract.');
    try { assertCaseInsensitiveUniquePaths(snapshot.documents.map((document) => document.path)); }
    catch (error) { issues.push(error instanceof Error ? error.message : String(error)); }
    if (canonicalJson([...snapshot.documents].sort((left, right) => left.path.localeCompare(right.path))) !== canonicalJson(snapshot.documents)) {
      issues.push('Snapshot ' + snapshot.snapshotId + ' documents must be ordered by path.');
    }
    for (const document of snapshot.documents) {
      // An unchanged document identity can be shared by multiple interpretations.
      // Ownership and uniqueness are scoped to each containing snapshot.
      const membershipKey = snapshot.snapshotId + ':' + document.documentId;
      if (documents.has(membershipKey)) issues.push('Document IDs must be unique within their snapshot.');
      documents.set(membershipKey, { snapshot, document });
      if (document.documentId !== canonicalJsonSha256Sync(documentIdentity(snapshot, document))) issues.push('Document ' + document.documentId + ' canonical identity is invalid.');
    }
    const { snapshotId: _snapshotId, manifestSha256: _manifestSha256, ...bare } = snapshot;
    void _snapshotId;
    void _manifestSha256;
    if (snapshot.snapshotId !== canonicalJsonSha256Sync(snapshotIdentity(bare))) issues.push('Snapshot ' + snapshot.snapshotId + ' canonical identity is invalid.');
    if (snapshot.manifestSha256 !== canonicalJsonSha256Sync(manifestIdentity(bare))) issues.push('Snapshot ' + snapshot.snapshotId + ' manifest identity is invalid.');
  }

  const occurrences = new Map<string, number>();
  for (const record of [...intake.records].sort((left, right) =>
    left.snapshotId.localeCompare(right.snapshotId) || left.location.path.localeCompare(right.location.path)
    || left.location.rowOrdinal - right.location.rowOrdinal || left.location.lineStart - right.location.lineStart)) {
    const occurrenceKey = record.snapshotId + ':' + canonicalJson(recordIdentity(record, 0));
    const occurrence = (occurrences.get(occurrenceKey) ?? 0) + 1;
    occurrences.set(occurrenceKey, occurrence);
    if (record.id !== canonicalJsonSha256Sync(recordIdentity(record, occurrence))) issues.push('Record ' + record.id + ' canonical identity is invalid.');
    const source = documents.get(record.snapshotId + ':' + record.documentId);
    if ((record.presence === 'current') !== (record.snapshotId === intake.activeSnapshotId)) issues.push('Record presence disagrees with the active snapshot.');
    if (!source || source.snapshot.snapshotId !== record.snapshotId) issues.push('Record ' + record.id + ' references a document outside its snapshot.');
    else if (record.location.repository !== source.snapshot.repository || record.location.branch !== source.snapshot.branch
      || record.location.commitSha !== source.snapshot.commitSha || record.location.treeSha !== source.snapshot.treeSha
      || record.location.path !== source.document.path || record.location.blobSha !== source.document.gitBlobSha
      || record.location.byteLength !== source.document.byteLength) issues.push('Record ' + record.id + ' source location disagrees with its snapshot document.');
    if (record.normalizedRowHash !== canonicalJsonSha256Sync(normalizedRowIdentity(record))) issues.push('Record ' + record.id + ' normalized-row hash is invalid.');
  }

  for (const facet of intake.facets) {
    if (records.get(facet.recordId)?.snapshotId !== facet.snapshotId) issues.push('Facet ' + facet.id + ' crosses snapshot boundaries.');
    if (facet.id !== canonicalJsonSha256Sync(facetIdentity(facet))) issues.push('Facet ' + facet.id + ' canonical identity is invalid.');
    if (facet.normalizedFacetHash !== canonicalJsonSha256Sync(normalizedFacetIdentity(facet))) issues.push('Facet ' + facet.id + ' normalized-facet hash is invalid.');
  }

  for (const capability of intake.capabilities) {
    const sourceFacet = facets.get(capability.facetId);
    const sourceRecord = sourceFacet && records.get(sourceFacet.recordId);
    const sourceSnapshot = snapshots.get(capability.snapshotId);
    if (sourceFacet && sourceRecord && sourceSnapshot && canonicalJson(compatibleCatalogTemplates(sourceRecord, sourceFacet.kind, sourceSnapshot.parserVersion)) !== canonicalJson(capability.compatibleTemplateIds)) issues.push('Capability compatibility set disagrees with its actual parser interpretation.');
    if (canonicalJson(capability.templateEvidence.map((item) => item.templateId)) !== canonicalJson(capability.compatibleTemplateIds)) issues.push('Capability template evidence must exactly cover its ordered compatibility set.');
    for (const evidence of capability.templateEvidence) {
      try {
        const parsed = JSON.parse(evidence.canonicalJson);
        if (canonicalJson(parsed) !== evidence.canonicalJson || sha256HexSync(evidence.canonicalJson) !== evidence.canonicalHash
          || parsed.template?.id !== evidence.templateId || parsed.capability?.templateId !== evidence.templateId) issues.push('Template evidence identity is invalid.');
      } catch { issues.push('Template evidence is not canonical JSON.'); }
    }
    if (facets.get(capability.facetId)?.snapshotId !== capability.snapshotId) issues.push('Capability ' + capability.id + ' crosses snapshot boundaries.');
    const { id: _capabilityId, canonicalHash: _capabilityHash, ...bare } = capability;
    void _capabilityId;
    void _capabilityHash;
    const hash = canonicalJsonSha256Sync(capabilityIdentity(bare));
    if (capability.id !== hash || capability.canonicalHash !== hash) issues.push('Capability ' + capability.id + ' canonical identity is invalid.');
    if (canonicalJson([...capability.compatibleTemplateIds].sort()) !== canonicalJson(capability.compatibleTemplateIds)) issues.push('Capability ' + capability.id + ' compatibility set must be sorted.');
  }

  for (const mapping of intake.mappings) {
    if (mapping.facetIds.some((id) => !mapping.recordIds.includes(facets.get(id)?.recordId ?? ''))) issues.push('Mapping facet evidence does not belong to its reviewed records.');
    if (mapping.supersedesMappingId) {
      const prior = mappings.get(mapping.supersedesMappingId);
      if (!prior || prior.snapshotId !== mapping.snapshotId || prior.id === mapping.id) issues.push('Proposal supersession crosses snapshots or references itself.');
      const visited = new Set([mapping.id]);
      let cursor = prior;
      while (cursor) {
        if (visited.has(cursor.id)) { issues.push('Proposal supersession cycle.'); break; }
        visited.add(cursor.id);
        cursor = cursor.supersedesMappingId ? mappings.get(cursor.supersedesMappingId) : undefined;
      }
    }
    if (mapping.recordIds.some((id) => records.get(id)?.snapshotId !== mapping.snapshotId)
      || mapping.facetIds.some((id) => facets.get(id)?.snapshotId !== mapping.snapshotId)) issues.push('Mapping ' + mapping.id + ' crosses snapshot boundaries.');
    const { id: _mappingId, canonicalHash: _mappingHash, ...bare } = mapping;
    void _mappingId;
    void _mappingHash;
    const hash = canonicalJsonSha256Sync(mappingIdentity(bare));
    if (mapping.id !== hash || mapping.canonicalHash !== hash) issues.push('Mapping ' + mapping.id + ' canonical identity is invalid.');
    if (canonicalJson([...mapping.recordIds].sort()) !== canonicalJson(mapping.recordIds)
      || canonicalJson([...mapping.facetIds].sort()) !== canonicalJson(mapping.facetIds)
      || canonicalJson([...mapping.flags].sort()) !== canonicalJson(mapping.flags)
      || canonicalJson([...mapping.projectBindings].sort((left, right) => left.key.localeCompare(right.key) || left.value.localeCompare(right.value))) !== canonicalJson(mapping.projectBindings)) {
      issues.push('Mapping ' + mapping.id + ' identity arrays must be sorted.');
    }
    if ((mapping.selectedTemplateId === null) !== (mapping.capabilityId === null)) issues.push('Mapping ' + mapping.id + ' template and capability bindings must both be present or absent.');
    if (mapping.capabilityId) {
      const capability = capabilities.get(mapping.capabilityId);
      if (!capability || capability.snapshotId !== mapping.snapshotId || !mapping.facetIds.includes(capability.facetId)
        || !capability.compatibleTemplateIds.includes(mapping.selectedTemplateId!)) issues.push('Mapping ' + mapping.id + ' selected template is outside its exact capability set.');
    }
    if (mapping.supersedesMappingId && !mappings.has(mapping.supersedesMappingId)) issues.push('Mapping ' + mapping.id + ' supersedes an unknown proposal.');
  }

  for (const ledger of intake.ledgers) {
    const sequences = ledger.decisions.map((decision) => decision.sequence);
    if (sequences.some((sequence, index) => sequence !== index + 1)) issues.push('Ledger ' + ledger.id + ' decision sequences must be contiguous and ordered.');
    if (ledger.id !== ledgerId(ledger.snapshotId)) issues.push('Ledger ' + ledger.id + ' canonical identity is invalid.');
    if (ledger.ledgerHash !== ledgerHash(ledger.snapshotId, ledger.decisions)) issues.push('Ledger ' + ledger.id + ' hash is invalid.');
    const decisions = new Map(ledger.decisions.map((decision) => [decision.id, decision]));
    for (const decision of ledger.decisions) {
      const mapping = mappings.get(decision.mappingId);
      if (!mapping) { issues.push('Decision references an unknown mapping.'); continue; }
      if (decision.snapshotId !== ledger.snapshotId || mapping.snapshotId !== decision.snapshotId) issues.push('Decision ' + decision.id + ' crosses snapshot boundaries.');
      if (decision.mappingCanonicalHash !== mapping.canonicalHash) issues.push('Decision ' + decision.id + ' mapping evidence no longer matches.');
      const expectedRecords = mapping.recordIds.map((recordId) => ({ recordId, normalizedRowHash: records.get(recordId)?.normalizedRowHash, canonicalHash: canonicalJsonSha256Sync({ ...records.get(recordId), presence: 'current' }) })).sort((left, right) => left.recordId.localeCompare(right.recordId));
      const expectedFacets = mapping.facetIds.map((facetId) => ({ facetId, normalizedFacetHash: facets.get(facetId)?.normalizedFacetHash })).sort((left, right) => left.facetId.localeCompare(right.facetId));
      if (canonicalJson(decision.recordEvidence) !== canonicalJson(expectedRecords) || canonicalJson(decision.facetEvidence) !== canonicalJson(expectedFacets)) issues.push('Decision ' + decision.id + ' reviewed source evidence no longer matches.');
      if (decision.selectedTemplateId !== mapping.selectedTemplateId || decision.capabilityId !== mapping.capabilityId) issues.push('Decision ' + decision.id + ' template evidence no longer matches.');
      if (decision.capabilityId && decision.capabilityCanonicalHash !== capabilities.get(decision.capabilityId)?.canonicalHash) issues.push('Decision ' + decision.id + ' capability evidence no longer matches.');
      const { id: _decisionId, ...bare } = decision;
      void _decisionId;
      if (decision.id !== canonicalJsonSha256Sync(decisionIdentity(bare))) issues.push('Decision ' + decision.id + ' canonical identity is invalid.');
      if (decision.supersedesDecisionId && !decisions.has(decision.supersedesDecisionId)) issues.push('Decision ' + decision.id + ' supersedes an unknown decision.');
      if (decision.supersedesDecisionId) {
        const prior = decisions.get(decision.supersedesDecisionId);
        if (!prior || prior.sequence >= decision.sequence || prior.mappingId !== decision.mappingId) issues.push('Decision supersession must reference earlier review of the same exact proposal.');
      }
    }
  }

  for (const diff of intake.diffs) {
    for (const category of ['added', 'removed', 'changed', 'probableRenames', 'aliases', 'splits', 'combined', 'unchanged'] as const) {
      for (const entry of diff[category]) {
        for (const [ids, snapshotId] of [[entry.priorRecordIds, diff.fromSnapshotId], [entry.currentRecordIds, diff.toSnapshotId]] as const) {
          if (ids.some((id, index) => records.get(id)?.snapshotId !== snapshotId || (index > 0 && ids[index - 1]!.localeCompare(id) >= 0))) issues.push('Diff evidence must be ordered, unique, and inside the declared snapshot.');
        }
      }
    }
    const { id: _diffId, diffHash: _diffHash, ...bare } = diff;
    void _diffId;
    void _diffHash;
    if (!snapshots.has(diff.fromSnapshotId) || !snapshots.has(diff.toSnapshotId)) issues.push('Diff ' + diff.id + ' references an unknown snapshot.');
    if (diff.fromParserVersion !== snapshots.get(diff.fromSnapshotId)?.parserVersion || diff.toParserVersion !== snapshots.get(diff.toSnapshotId)?.parserVersion) issues.push('Diff ' + diff.id + ' parser provenance is invalid.');
    if (diff.id !== diffId(diff.fromSnapshotId, diff.toSnapshotId) || diff.diffHash !== canonicalJsonSha256Sync(diffIdentity(bare))) issues.push('Diff ' + diff.id + ' canonical identity or hash is invalid.');
  }
  for (const result of intake.parseResults) {
    if (result.parserVersion !== snapshots.get(result.snapshotId)?.parserVersion) issues.push('Parse result ' + result.snapshotId + ' parser provenance is invalid.');
    const expected = parseSemanticHash(
      result.snapshotId,
      result.parserVersion,
      intake.records.filter((record) => record.snapshotId === result.snapshotId),
      intake.facets.filter((facet) => facet.snapshotId === result.snapshotId),
      intake.capabilities.filter((capability) => capability.snapshotId === result.snapshotId),
      intake.mappings.filter((mapping) => mapping.snapshotId === result.snapshotId && mapping.supersedesMappingId === null)
    );
    if (result.semanticHash !== expected) issues.push('Parse result ' + result.snapshotId + ' semantic hash is invalid.');
  }
  return issues;
}
