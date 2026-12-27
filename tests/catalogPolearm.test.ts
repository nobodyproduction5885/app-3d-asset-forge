import { expect, it } from 'vitest';
import { activeCatalogMappings, parseCatalogSnapshot, recordCatalogDecision, reviseCatalogMapping, selectCatalogTemplate, type CatalogSnapshotInput } from '../src/core/catalogIntake';
import { validateCatalogIntake } from '../src/core/catalogContracts';
import { materializeAcceptedCatalogMapping } from '../src/core/catalogMapping';

function input(name: string, key = 'WEAP-TEST', parserVersion?: string): CatalogSnapshotInput {
  return {
    authority: 'local-files', repository: 'fixture', branch: 'main', commitSha: null, treeSha: null, parserVersion,
    documents: [{ path: 'catalog.md', role: 'primary-catalog', gitBlobSha: null, text: [
      '# Asset Catalog', '## 5. Equipment', '| Asset ID | Display Name | 3D | Notes |',
      '| --- | --- | --- | --- |', `| ${key} | ${name} | todo | |`
    ].join('\n') }]
  };
}

it.each(['Iron Halberd', 'Steel Poleaxe', 'Steel Pole Axe', 'Compound Polearm', 'Spear Cohort'])(
  'keeps %s planning-only even after explicit canonical-family revision', async (name) => {
    let intake = await parseCatalogSnapshot(input(name, name === 'Spear Cohort' ? 'TROOP-EMBER-T2-SPEAR' : undefined));
    expect(intake.capabilities.flatMap((capability) => capability.compatibleTemplateIds)).toEqual([]);
    const original = activeCatalogMappings(intake)[0]!;
    intake = await reviseCatalogMapping(intake, original.id, { relationship: 'canonical-family', proposedFamilySlug: 'reviewed-planning-demand' });
    const revised = activeCatalogMappings(intake)[0]!;
    await expect(selectCatalogTemplate(intake, revised.id, 'shafted-spear')).rejects.toThrow(/compatibility/);
    intake = await recordCatalogDecision(intake, revised.id, 'accepted', 'Accept demand, not unsupported generation.');
    expect(() => materializeAcceptedCatalogMapping(intake, revised.id)).toThrow(/template/);
    expect(validateCatalogIntake(intake)).toMatchObject({ valid: true });
  }
);

it.each([['Ordinary Spear', 'shafted-spear'], ['Iron Pickaxe', 'hafted-pickaxe']])(
  'still materializes reviewed %s through its exact supported template', async (name, template) => {
    let intake = await parseCatalogSnapshot(input(name));
    const mapping = activeCatalogMappings(intake)[0]!;
    intake = await selectCatalogTemplate(intake, mapping.id, template);
    const selected = activeCatalogMappings(intake)[0]!;
    intake = await recordCatalogDecision(intake, selected.id, 'accepted', 'Exact supported fixture.');
    expect(materializeAcceptedCatalogMapping(intake, selected.id).templateId).toBe(template);
  }
);

it('retains historical parser evidence but requires a corrected interpretation before unsafe generation', async () => {
  let historical = await parseCatalogSnapshot(input('Iron Halberd', undefined, '3.1.0'));
  const original = activeCatalogMappings(historical)[0]!;
  historical = await reviseCatalogMapping(historical, original.id, { relationship: 'canonical-family' });
  historical = await selectCatalogTemplate(historical, activeCatalogMappings(historical)[0]!.id, 'shafted-spear');
  const reviewed = activeCatalogMappings(historical)[0]!;
  historical = await recordCatalogDecision(historical, reviewed.id, 'accepted', 'Retained pre-correction review.');
  const retained = structuredClone(historical);
  expect(validateCatalogIntake(historical)).toMatchObject({ valid: true });
  expect(() => materializeAcceptedCatalogMapping(historical, reviewed.id)).toThrow(/current parser|re-import/i);
  expect(historical).toEqual(retained);
  const corrected = await parseCatalogSnapshot(input('Iron Halberd'), historical);
  expect(corrected.snapshots.map((snapshot) => snapshot.parserVersion)).toEqual(['3.1.0', '3.2.0']);
  expect(corrected.mappings.find((mapping) => mapping.id === reviewed.id)).toEqual(reviewed);
  expect(corrected.ledgers[0]).toEqual(retained.ledgers[0]);
  expect(corrected.capabilities.filter((capability) => capability.snapshotId === corrected.activeSnapshotId).flatMap((capability) => capability.compatibleTemplateIds)).toEqual([]);
  expect(await parseCatalogSnapshot(input('Iron Halberd'), corrected)).toEqual(corrected);
  expect(validateCatalogIntake(corrected)).toMatchObject({ valid: true });
});
