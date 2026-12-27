import { describe, expect, it } from 'vitest';
import type { CatalogIntakeState } from '../src/types';
import { validateCatalogIntake } from '../src/core/catalogContracts';
import {
  catalogIntakeSemanticHash, latestCatalogDisposition, parseCatalogSnapshot,
  recordCatalogDecision, selectCatalogTemplate, type CatalogSnapshotInput
} from '../src/core/catalogIntake';
import { normalizeWorkspace } from '../src/core/workspace';
import { createCanonicalDocument } from '../src/workspace/contracts';
import { createNativeSourceSnapshot, restoreAppStateFromDocuments } from '../src/workspace/sourceSnapshot';

const stableCatalog = [
  '# Asset Catalog',
  '## 5. Equipment',
  '| Asset ID | Display Name | Model | Notes |',
  '| --- | --- | --- | --- |',
  '| TOOL-PICKAXE-T4 | Iron Pickaxe | todo | Ordinary mining tool |'
].join('\n');

function localFiles(note = 'Original catalog observation'): CatalogSnapshotInput {
  return {
    authority: 'local-files',
    repository: 'local-consumer',
    branch: 'local',
    commitSha: null,
    treeSha: null,
    parserVersion: '3.1.0',
    documents: [
      { path: 'docs/AssetCatalog.md', role: 'primary-catalog', gitBlobSha: null, text: stableCatalog },
      { path: 'docs/Assets.md', role: 'secondary-hints', gitBlobSha: null, text: '# Assets\n### Equipment\n- ' + note }
    ]
  };
}

async function reviewedLocalFiles(): Promise<CatalogIntakeState> {
  let intake = await parseCatalogSnapshot(localFiles());
  const record = intake.records.find((item) => item.sourceKey === 'TOOL-PICKAXE-T4')!;
  const mapping = intake.mappings.find((item) => item.recordIds.includes(record.id))!;
  intake = await selectCatalogTemplate(intake, mapping.id, 'hafted-pickaxe');
  const selected = intake.mappings.find((item) => item.supersedesMappingId === mapping.id)!;
  return recordCatalogDecision(intake, selected.id, 'accepted', 'Reviewed exact original local source and pickaxe template.');
}

describe('snapshot-scoped document ownership', () => {
  it('allows unchanged documents in successive local snapshots and makes exact replays no-ops', async () => {
    const first = await parseCatalogSnapshot(localFiles());
    const second = await parseCatalogSnapshot(localFiles('Changed only the second local file'), first);
    const third = await parseCatalogSnapshot(localFiles('Changed the second local file again'), second);
    expect(third.snapshots).toHaveLength(3);
    const unchangedDocuments = third.snapshots.map((snapshot) => snapshot.documents.find((document) => document.path === 'docs/AssetCatalog.md')!);
    expect(new Set(unchangedDocuments.map((document) => document.documentId)).size).toBe(1);
    expect(new Set(third.snapshots.map((snapshot) => snapshot.documents.find((document) => document.path === 'docs/Assets.md')!.documentId)).size).toBe(3);
    expect(third.snapshots.every((snapshot) => snapshot.commitSha === null && snapshot.treeSha === null && snapshot.parserVersion === '3.1.0')).toBe(true);
    expect(validateCatalogIntake(third)).toEqual({ valid: true, issues: [] });
    const replay = await parseCatalogSnapshot(localFiles('Changed the second local file again'), third);
    expect(replay).toEqual(third);
    expect(await catalogIntakeSemanticHash(replay)).toBe(await catalogIntakeSemanticHash(third));
    expect(replay.snapshots).toHaveLength(3);
  });

  it('retains exact accepted proposals, decisions and template evidence through local reimport and portable source restoration', async () => {
    const first = await reviewedLocalFiles();
    const decision = first.ledgers[0]!.decisions[0]!;
    const mapping = first.mappings.find((item) => item.id === decision.mappingId)!;
    const capability = first.capabilities.find((item) => item.id === decision.capabilityId)!;
    const second = await parseCatalogSnapshot(localFiles('An edited secondary observation'), first);
    const replay = await parseCatalogSnapshot(localFiles('An edited secondary observation'), second);
    expect(replay.ledgers[0]).toEqual(first.ledgers[0]);
    expect(replay.mappings.find((item) => item.id === mapping.id)).toEqual(mapping);
    expect(replay.capabilities.find((item) => item.id === capability.id)).toEqual(capability);
    expect(latestCatalogDisposition(replay, mapping.id)).toBe('accepted');

    const state = normalizeWorkspace({ schemaVersion: 1, families: [], catalogIntake: replay });
    const portable = normalizeWorkspace(JSON.parse(JSON.stringify(state)));
    expect(portable.catalogIntake).toEqual(replay);
    const source = await createNativeSourceSnapshot(portable);
    const restored = restoreAppStateFromDocuments(JSON.parse(JSON.stringify(source.documents)));
    expect(restored.catalogIntake).toEqual(replay);
    expect((await createNativeSourceSnapshot(restored)).sourceRootHash).toBe(source.sourceRootHash);
  });

  it('rejects record ownership substitution into a document retained only in another snapshot at persisted boundaries', async () => {
    const first = await reviewedLocalFiles();
    const second = await parseCatalogSnapshot(localFiles('Edited secondary observation'), first);
    const tampered = structuredClone(second);
    const currentRecord = tampered.records.find((record) => record.snapshotId === tampered.activeSnapshotId && record.location.path === 'docs/Assets.md')!;
    currentRecord.documentId = first.snapshots[0]!.documents.find((document) => document.path === 'docs/Assets.md')!.documentId;
    const validation = validateCatalogIntake(tampered);
    expect(validation.valid).toBe(false);
    expect(validation.issues.some((issue) => issue.includes('document outside its snapshot'))).toBe(true);
    expect(() => normalizeWorkspace({ schemaVersion: 1, families: [], catalogIntake: tampered })).toThrow(/outside its snapshot/);

    const source = await createNativeSourceSnapshot(normalizeWorkspace({ schemaVersion: 1, families: [], catalogIntake: second }));
    const tamperedCatalog = await createCanonicalDocument('source/catalog.json', 'catalog', tampered);
    expect(() => restoreAppStateFromDocuments(source.documents.map((document) => document.kind === 'catalog' ? tamperedCatalog : document))).toThrow(/outside its snapshot/);
  });

  it('still rejects duplicate document identities inside one snapshot', async () => {
    const intake = await parseCatalogSnapshot(localFiles());
    intake.snapshots[0]!.documents.push(structuredClone(intake.snapshots[0]!.documents[0]!));
    expect(validateCatalogIntake(intake).valid).toBe(false);
  });
});
