import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { CatalogIntakeState, CatalogSourceRecordV1 } from '../src/types';
import type { AppState } from '../src/types';
import {
  CatalogImportGate,
  catalogIntakeSemanticHash,
  latestCatalogDisposition,
  parseCatalogSnapshot,
  recordCatalogDecision,
  reviseCatalogMapping,
  selectCatalogTemplate,
  summarizeCatalogIntake,
  type CatalogSnapshotInput
} from '../src/core/catalogIntake';
import {
  createEmptyCatalogIntake,
  validateCatalogCapabilityState,
  validateCatalogIntake,
  validateCatalogSourceRecord
} from '../src/core/catalogContracts';
import { materializeAcceptedCatalogMapping } from '../src/core/catalogMapping';
import { normalizeWorkspace } from '../src/core/workspace';
import { createNativeSourceSnapshot, restoreAppStateFromDocuments } from '../src/workspace/sourceSnapshot';
import { createCanonicalDocument } from '../src/workspace/contracts';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { generateLegacyCandidates } from '../src/core/candidates';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import { compileProductionBuild, createProductionForgePackage } from '../src/core/productionPack';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { sha256Hex } from '../src/core/hash';

const SHA_A = 'a'.repeat(40);
const SHA_C = 'c'.repeat(40);
const gitBlobId = (text: string) => {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1').update('blob ' + bytes.byteLength + '\0').update(bytes).digest('hex');
};
const primary = [
  '# Asset Catalog',
  '## 1. Asset Record Schema & Legends',
  '| Status | Meaning |',
  '| --- | --- |',
  '| done | Consumer status only |',
  '## 5. Equipment',
  '### 5.1 Weapons',
  '| Asset ID | Display Name | Tier | Faction | Icon Path | Model | Anim | Audio | VFX | Data | Notes |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  '| WEAP-AXE-T2-IRON | Iron Utility Axe | T2 | Iron | Icons/Axe | todo | done | n/a | wip | Assets/Data/Axe.asset | Unity prefab pending |',
  '| WEAP-DUPE | Dock Axe | T1 | Neutral | Icons/Axe2 | todo | n/a | n/a | n/a | | Standard Shader note |',
  '| WEAP-DUPE | Ember Hatchet | T4 | Ember | Icons/Axe3 | todo | n/a | n/a | n/a | | |',
  '| Asset ID | Display Name | Tier | Faction | Icon Path | Model | Anim | Audio | VFX | Data | Notes |',
  '| WEAP-KIT | Hammer, Tongs and Chisel Kit | T3 | Neutral | Icons/Kit | todo | n/a | n/a | n/a | | |',
  '## 10. UI & System Assets',
  '| Asset ID | Display Name | Icon | 3D | Notes |',
  '| --- | --- | --- | --- | --- |',
  '| UI-MAP | World Map Icon | done | n/a | UI-only, no 3D |',
  '## 13. Environment Assets',
  '| Asset ID | Display Name | Icon | 3D | Notes |',
  '| --- | --- | --- | --- | --- |',
  '| ENV-TERRAIN | Main Island Terrain | todo | todo | heightmap and island topology |',
  '## Appendix A: Complete Icon Prompt Reference',
  '| Icon File | Name | Tier | Status | Prompt |',
  '| --- | --- | --- | --- | --- |',
  '| Equipment_Weapon_Axe_T2_512 | Iron Utility Axe | T2 | todo | Rendered axe icon |'
].join('\n');
const secondary = [
  '# Assets List',
  '### Character & Equipment Assets',
  '- Swords, axes, bows, shields, armor, and tools',
  '### Data Assets & Scriptable Objects',
  '- ScriptableObjects for balance and crafting costs'
].join('\n');

function input(text = primary, commitSha = SHA_A): CatalogSnapshotInput {
  return {
    authority: 'local-files',
    repository: 'game-sample-catalog',
    branch: 'main',
    commitSha,
    treeSha: SHA_C,
    documents: [
      { path: 'docs/30_Content/AssetCatalog.md', role: 'primary-catalog', gitBlobSha: null, text },
      { path: 'docs/30_Content/Assets.md', role: 'secondary-hints', gitBlobSha: null, text: secondary }
    ]
  };
}

async function fixture(): Promise<CatalogIntakeState> {
  return parseCatalogSnapshot(input());
}

describe('Catalog Intake v2 contracts and parsing', () => {
  it('parses only bounded record tables while separating primary, derived, and secondary demand', async () => {
    const intake = await fixture();
    const summary = summarizeCatalogIntake(intake);
    expect(summary.primary).toBe(6);
    expect(summary.derived).toBe(1);
    expect(summary.secondary).toBe(2);
    expect(intake.parseResults[0]).toMatchObject({ status: 'complete', ignoredTableCount: 1 });
    expect(intake.records.some((record) => record.displayName === 'Consumer status only')).toBe(false);
    expect(intake.records.find((record) => record.sourceKey === 'WEAP-AXE-T2-IRON')?.location).toMatchObject({
      repository: 'game-sample-catalog',
      commitSha: SHA_A,
      blobSha: null,
      section: '5. Equipment'
    });
  });

  it('decomposes mixed deliverables without turning source done into acceptance', async () => {
    const intake = await fixture();
    const record = intake.records.find((item) => item.sourceKey === 'WEAP-AXE-T2-IRON')!;
    const facets = intake.facets.filter((item) => item.recordId === record.id);
    expect(facets.map((item) => item.kind)).toEqual(expect.arrayContaining([
      'derive-2d',
      'generate-3d',
      'generate-animation',
      'generate-vfx',
      'project-data',
      'project-integration'
    ]));
    expect(intake.mappings.find((mapping) => mapping.recordIds.includes(record.id))).toBeDefined();
    expect(latestCatalogDisposition(intake, intake.mappings.find((mapping) => mapping.recordIds.includes(record.id))!.id)).toBe('proposed');
  });

  it('keeps Appendix demand derived and links it without creating a duplicate physical family', async () => {
    const intake = await fixture();
    const derived = intake.records.find((record) => record.sourceKind === 'derived')!;
    const mapping = intake.mappings.find((item) => item.recordIds.includes(derived.id))!;
    expect(intake.facets.filter((facet) => facet.recordId === derived.id).map((facet) => facet.kind)).toEqual(['derive-2d']);
    expect(mapping.relationship).toBe('project-only-alias-binding');
    expect(mapping.recordIds.length).toBe(2);
  });

  it('flags duplicate IDs, multi-object rows, terrain, stale pipeline notes, and secondary hints', async () => {
    const intake = await fixture();
    expect(intake.records.filter((record) => record.sourceKey === 'WEAP-DUPE').every((record) => record.flags.includes('duplicate-source-id'))).toBe(true);
    expect(intake.records.find((record) => record.sourceKey === 'WEAP-KIT')?.flags).toContain('multi-object-review');
    expect(intake.records.filter((record) => record.sourceKey === 'WEAP-DUPE').some((record) => record.flags.includes('stale-renderer-reference'))).toBe(true);
    const terrain = intake.records.find((record) => record.sourceKey === 'ENV-TERRAIN')!;
    expect(intake.facets.filter((facet) => facet.recordId === terrain.id).map((facet) => facet.kind)).toContain('terrain-world');
    expect(intake.records.filter((record) => record.sourceKind === 'secondary-hint').every((record) => record.flags.includes('secondary-hint-non-authoritative'))).toBe(true);
  });

  it('derives stable record IDs separately from changed normalized row hashes', async () => {
    const first = await fixture();
    const changed = await parseCatalogSnapshot(input(primary.replace('Unity prefab pending', 'Unreal prefab pending'), 'e'.repeat(40)), first);
    const before = first.records.find((record) => record.sourceKey === 'WEAP-AXE-T2-IRON')!;
    const after = changed.records.find((record) => record.sourceKey === 'WEAP-AXE-T2-IRON' && record.presence === 'current')!;
    expect(after.id).not.toBe(before.id);
    expect(after.normalizedRowHash).not.toBe(before.normalizedRowHash);
    expect(changed.diffs.at(-1)?.changed).toContainEqual(expect.objectContaining({
      priorRecordIds: [before.id],
      currentRecordIds: [after.id]
    }));
  });

  it('classifies every changed-snapshot reconciliation category deterministically', async () => {
    const anchor = '| WEAP-DUPE | Dock Axe | T1 | Neutral | Icons/Axe2 | todo | n/a | n/a | n/a | | Standard Shader note |';
    const priorText = primary.replace(anchor, [
      '| SPLIT-IRON | Iron Practice Sword | T1 | Neutral | Icons/Split1 | todo | n/a | n/a | n/a | | |',
      '| COMBINE-IRON | Iron Training Hammer | T1 | Neutral | Icons/Combine1 | todo | n/a | n/a | n/a | | |',
      '| COMBINE-CRYSTAL | Crystal Training Hammer | T2 | Neutral | Icons/Combine2 | todo | n/a | n/a | n/a | | |',
      anchor
    ].join('\n'));
    const currentText = primary
      .replace('Unity prefab pending', 'Unreal prefab pending')
      .replace(anchor, [
        '| SPLIT-IRON | Iron Practice Sword | T1 | Neutral | Icons/Split1 | todo | n/a | n/a | n/a | | |',
        '| SPLIT-CRYSTAL | Crystal Practice Sword | T2 | Neutral | Icons/Split2 | todo | n/a | n/a | n/a | | |',
        '| COMBINE-IRON | Iron Training Hammer | T1 | Neutral | Icons/Combine1 | todo | n/a | n/a | n/a | | |',
        anchor
      ].join('\n'))
      .replace('| UI-MAP | World Map Icon | done | n/a | UI-only, no 3D |', '| UI-ATLAS | World Map Icon | done | n/a | UI-only, no 3D |');
    const prior = await parseCatalogSnapshot(input(priorText));
    const changedInput = input(currentText, 'e'.repeat(40));
    const reconciled = await parseCatalogSnapshot(changedInput, prior);
    const diff = reconciled.diffs.at(-1)!;

    for (const category of ['added', 'removed', 'changed', 'probableRenames', 'aliases', 'splits', 'combined', 'unchanged'] as const) {
      expect(diff[category].length, category).toBeGreaterThan(0);
    }
    const repeated = await parseCatalogSnapshot(changedInput, prior);
    expect(repeated.diffs.at(-1)?.diffHash).toBe(diff.diffHash);
  });

  it('is a semantic no-op for the same exact snapshot and suppresses stale async tokens', async () => {
    const first = await fixture();
    const firstHash = await catalogIntakeSemanticHash(first);
    const second = await parseCatalogSnapshot(input(), first);
    expect(await catalogIntakeSemanticHash(second)).toBe(firstHash);
    expect(second.snapshots).toHaveLength(1);
    const reorderedInput = input();
    reorderedInput.documents.reverse();
    const reordered = await parseCatalogSnapshot(reorderedInput, first);
    expect(await catalogIntakeSemanticHash(reordered)).toBe(firstHash);
    const gate = new CatalogImportGate();
    const stale = gate.begin();
    const current = gate.begin();
    expect(gate.isCurrent(stale)).toBe(false);
    expect(gate.isCurrent(current)).toBe(true);
    gate.cancel();
    expect(gate.isCurrent(current)).toBe(false);
  });

  it('treats a parser upgrade over identical bytes as a new reconcilable interpretation', async () => {
    const firstInput = { ...input(), parserVersion: '3.0.0' };
    const first = await parseCatalogSnapshot(firstInput);
    const repeated = await parseCatalogSnapshot(firstInput, first);
    expect(repeated.snapshots).toHaveLength(1);
    const upgraded = await parseCatalogSnapshot({ ...firstInput, parserVersion: '3.1.0' }, first);
    expect(upgraded.snapshots).toHaveLength(2);
    expect(upgraded.snapshots[0]?.snapshotId).not.toBe(upgraded.snapshots[1]?.snapshotId);
    expect(upgraded.parseResults.map((result) => result.parserVersion)).toEqual(['3.0.0', '3.1.0']);
    expect(upgraded.diffs.at(-1)?.unchanged.length).toBe(first.parseResults[0]?.recordCount);
    expect(upgraded.diffs.at(-1)).toMatchObject({ fromParserVersion: '3.0.0', toParserVersion: '3.1.0' });
  });

  it('verifies supplied Git blob identities against the actual supplied bytes', async () => {
    const exact: CatalogSnapshotInput = {
      authority: 'git-object',
      repository: 'game-sample-catalog',
      branch: 'main',
      commitSha: SHA_A,
      treeSha: SHA_C,
      documents: [
        { path: 'docs/30_Content/AssetCatalog.md', role: 'primary-catalog', gitBlobSha: gitBlobId(primary), text: primary },
        { path: 'docs/30_Content/Assets.md', role: 'secondary-hints', gitBlobSha: gitBlobId(secondary), text: secondary }
      ]
    };
    const accepted = await parseCatalogSnapshot(exact);
    expect(accepted.snapshots[0]?.authorityEvidence).toEqual({
      byteVerification: 'git-blob-sha1',
      repositoryAttestation: 'external-unverified'
    });
    await expect(parseCatalogSnapshot({
      ...exact,
      documents: exact.documents.map((document, index) => index === 0 ? { ...document, text: document.text + '\nattacker' } : document)
    })).rejects.toThrow(/bytes do not match supplied Git blob/);
  });

  it('fails closed when portable catalog evidence is mutated while old identities are retained', async () => {
    let first = await fixture();
    const physical = first.mappings.find((mapping) =>
      !['no-physical-asset', 'project-only-alias-binding', 'unresolved'].includes(mapping.relationship)
      && first.capabilities.some((capability) => mapping.facetIds.includes(capability.facetId) && capability.compatibleTemplateIds.length > 0))!;
    const capability = first.capabilities.find((item) => physical.facetIds.includes(item.facetId) && item.compatibleTemplateIds.length > 0)!;
    first = await selectCatalogTemplate(first, physical.id, capability.compatibleTemplateIds[0]!);
    const selected = first.mappings.find((mapping) => mapping.supersedesMappingId === physical.id && mapping.selectedTemplateId === capability.compatibleTemplateIds[0])!;
    first = await recordCatalogDecision(first, selected.id, 'accepted', 'Tamper matrix fixture.');
    const later = await parseCatalogSnapshot({ ...input(primary.replace('Unity prefab pending', 'Unreal prefab pending'), 'e'.repeat(40)), parserVersion: '3.1.0' }, first);
    const cases: Array<[string, (candidate: CatalogIntakeState) => void]> = [
      ['accepted family slug', (candidate) => { candidate.mappings.find((item) => item.id === selected.id)!.proposedFamilySlug = 'attacker-family'; }],
      ['accepted relationship', (candidate) => {
        const mapping = candidate.mappings.find((item) => item.id === selected.id)!;
        mapping.relationship = mapping.relationship === 'canonical-family' ? 'assembly-component' : 'canonical-family';
      }],
      ['project binding', (candidate) => { candidate.mappings.find((item) => item.id === selected.id)!.projectBindings[0]!.value = 'attacker'; }],
      ['selected template', (candidate) => { candidate.mappings.find((item) => item.id === selected.id)!.selectedTemplateId = 'single-mast-sloop'; }],
      ['source location/blob', (candidate) => { const record = candidate.records.find((item) => item.snapshotId === first.activeSnapshotId)!; record.location.blobSha = 'f'.repeat(40); }],
      ['facet source value', (candidate) => { candidate.facets[0]!.sourceValue = 'attacker'; }],
      ['ledger decision', (candidate) => { candidate.ledgers.find((item) => item.snapshotId === first.activeSnapshotId)!.decisions[0]!.rationale = 'attacker'; }],
      ['diff category', (candidate) => { const diff = candidate.diffs[0]!; diff.added.push(...diff.changed.splice(0, 1)); }],
      ['cross snapshot record substitution', (candidate) => {
        const mapping = candidate.mappings.find((item) => item.id === selected.id)!;
        mapping.recordIds[0] = candidate.records.find((item) => item.snapshotId === candidate.activeSnapshotId)!.id;
      }],
      ['reordered identities', (candidate) => {
        const mapping = candidate.mappings.find((item) => item.recordIds.length > 1)!;
        mapping.recordIds.reverse();
      }],
      ['duplicate proposal identity', (candidate) => { candidate.mappings.push(structuredClone(candidate.mappings[0]!)); }]
      ,['active snapshot substitution', (candidate) => { candidate.activeSnapshotId = candidate.snapshots[0]!.snapshotId; }]
      ,['cross snapshot facet substitution', (candidate) => { candidate.facets[0]!.recordId = candidate.records.find((record) => record.snapshotId !== candidate.facets[0]!.snapshotId)!.id; }]
      ,['cross snapshot mapping substitution', (candidate) => { candidate.mappings[0]!.snapshotId = candidate.snapshots.find((snapshot) => snapshot.snapshotId !== candidate.mappings[0]!.snapshotId)!.snapshotId; }]
      ,['reordered global records', (candidate) => { candidate.records.reverse(); }]
      ,['template definition tamper', (candidate) => { candidate.capabilities.find((capability) => capability.templateEvidence.length)!.templateEvidence[0]!.canonicalJson += ' '; }]
      ,['reviewed exact source line', (candidate) => { candidate.records.find((record) => record.id === selected.recordIds[0])!.location.lineStart += 1; }]
    ];
    for (const [label, mutate] of cases) {
      const candidate = structuredClone(later);
      mutate(candidate);
      expect(validateCatalogIntake(candidate).valid, label).toBe(false);
    }
  });

  it('requires exact template selection and accepted review before materialization', async () => {
    let intake = await fixture();
    const derivedProposal = intake.mappings.find((mapping) => mapping.recordIds.some((id) => intake.records.find((record) => record.id === id)?.sourceKind === 'derived'))!;
    await expect(reviseCatalogMapping(intake, derivedProposal.id, { relationship: 'canonical-family' })).rejects.toThrow(/non-physical/);
    expect(() => materializeAcceptedCatalogMapping(intake, derivedProposal.id)).toThrow(/Derived/);
    const record = intake.records.find((item) => item.sourceKey === 'WEAP-AXE-T2-IRON')!;
    const mapping = intake.mappings.find((item) => item.recordIds.includes(record.id) && item.relationship !== 'project-only-alias-binding')!;
    expect(() => materializeAcceptedCatalogMapping(intake, mapping.id)).toThrow(/accepted/);
    const planning = await recordCatalogDecision(intake, mapping.id, 'accepted', 'Reviewed planning demand without a generator.');
    expect(() => materializeAcceptedCatalogMapping(planning, mapping.id)).toThrow(/template/);
    intake = await selectCatalogTemplate(intake, mapping.id, 'single-bit-utility-axe');
    const selected = intake.mappings.find((item) => item.supersedesMappingId === mapping.id && item.selectedTemplateId === 'single-bit-utility-axe')!;
    intake = await recordCatalogDecision(intake, selected.id, 'accepted', 'Reviewed physical demand.');
    const materialized = materializeAcceptedCatalogMapping(intake, selected.id);
    expect(materialized.spec.family.familySlug).toBe('handheld-hard-surface-single-bit-utility-axe');
    expect(materialized.spec.family.familySlug).not.toContain('iron');
    expect(materialized.spec.projectBindings[0]?.externalAssetIds).toContain('WEAP-AXE-T2-IRON');
  });

  it('rejects unrelated substitute templates and preserves accepted decisions across reconciliation', async () => {
    let intake = await fixture();
    const record = intake.records.find((item) => item.sourceKey === 'WEAP-AXE-T2-IRON')!;
    const mapping = intake.mappings.find((item) => item.recordIds.includes(record.id) && item.relationship !== 'project-only-alias-binding')!;
    await expect(selectCatalogTemplate(intake, mapping.id, 'single-mast-sloop')).rejects.toThrow(/compatibility/);
    intake = await selectCatalogTemplate(intake, mapping.id, 'single-bit-utility-axe');
    const selected = intake.mappings.find((item) => item.supersedesMappingId === mapping.id && item.selectedTemplateId === 'single-bit-utility-axe')!;
    intake = await recordCatalogDecision(intake, selected.id, 'accepted', 'Reviewed physical demand.');
    const changedText = primary
      .replace('| WEAP-KIT | Hammer, Tongs and Chisel Kit | T3 | Neutral | Icons/Kit | todo | n/a | n/a | n/a | | |\n', '')
      .replace('Unity prefab pending', 'Unreal prefab pending')
      .replace('## 10. UI & System Assets', '| WEAP-SWORD | Common Sword | T1 | Neutral | Icons/Sword | todo | done | n/a | n/a | | |\n## 10. UI & System Assets');
    const reconciled = await parseCatalogSnapshot(input(changedText, 'e'.repeat(40)), intake);
    expect(latestCatalogDisposition(reconciled, selected.id)).toBe('accepted');
    expect(reconciled.mappings.find((item) => item.id === selected.id)?.selectedTemplateId).toBe('single-bit-utility-axe');
    expect(reconciled.records.find((item) => item.sourceKey === 'WEAP-KIT')?.presence).toBe('absent');
    expect(reconciled.diffs.at(-1)).toMatchObject({
      added: expect.arrayContaining([expect.objectContaining({ currentRecordIds: expect.any(Array) })]),
      removed: expect.arrayContaining([expect.objectContaining({ priorRecordIds: expect.arrayContaining([expect.any(String)]) })])
    });
  });

  it('does not infer a generator from incidental prose and keeps mapping proposals explicitly reviewable', async () => {
    const withAmmunition = primary.replace('## 10. UI & System Assets', [
      '| AMMO-SOLID-SHOT | Solid Shot | T2 | Neutral | Icons/Shot | todo | n/a | n/a | n/a | | ammunition for a deck cannon |',
      '## 10. UI & System Assets'
    ].join('\n'));
    let intake = await parseCatalogSnapshot(input(withAmmunition));
    const ammunition = intake.records.find((record) => record.sourceKey === 'AMMO-SOLID-SHOT')!;
    const ammunitionFacet = intake.facets.find((item) => item.recordId === ammunition.id && item.kind === 'generate-3d')!;
    expect(intake.capabilities.find((item) => item.facetId === ammunitionFacet.id)?.compatibleTemplateIds).toEqual([]);

    const axe = intake.records.find((record) => record.sourceKey === 'WEAP-AXE-T2-IRON')!;
    const mapping = intake.mappings.find((item) => item.recordIds.includes(axe.id) && item.relationship !== 'project-only-alias-binding')!;
    intake = await selectCatalogTemplate(intake, mapping.id, 'single-bit-utility-axe');
    const selected = intake.mappings.find((item) => item.supersedesMappingId === mapping.id && item.selectedTemplateId === 'single-bit-utility-axe')!;
    intake = await recordCatalogDecision(intake, selected.id, 'accepted', 'Initial decision.');
    await expect(reviseCatalogMapping(intake, selected.id, { relationship: 'child-family' })).rejects.toThrow(/Supersede/);
    intake = await recordCatalogDecision(intake, selected.id, 'superseded', 'Relationship needs correction.');
    intake = await reviseCatalogMapping(intake, selected.id, {
      relationship: 'child-family',
      parentFamilySlug: 'utility-tools',
      proposedFamilySlug: 'iron-utility-axe'
    });
    const child = intake.mappings.find((item) => item.supersedesMappingId === selected.id && item.relationship === 'child-family')!;
    expect(child).toMatchObject({
      relationship: 'child-family',
      parentFamilySlug: 'utility-tools',
      proposedFamilySlug: 'iron-utility-axe'
    });
    expect(intake.mappings.find((item) => item.id === selected.id)).toMatchObject({ relationship: mapping.relationship });
    intake = await reviseCatalogMapping(intake, child.id, {
      relationship: 'condition-damage-state',
      proposedFamilySlug: 'utility-axe',
      variantKey: 'weathered'
    });
    expect(intake.mappings.find((item) => item.supersedesMappingId === child.id)).toMatchObject({
      relationship: 'condition-damage-state',
      parentFamilySlug: null,
      variantKey: 'weathered'
    });
    await expect(reviseCatalogMapping(intake, mapping.id, { componentKey: 'axe-head' })).rejects.toThrow(/Historical/);
    const stateProposal = intake.mappings.find((item) => item.supersedesMappingId === child.id)!;
    intake = await reviseCatalogMapping(intake, stateProposal.id, {
      relationship: 'assembly-component',
      componentKey: 'axe-head'
    });
    expect(intake.mappings.find((item) => item.supersedesMappingId === stateProposal.id && item.relationship === 'assembly-component')).toMatchObject({
      relationship: 'assembly-component',
      variantKey: null,
      componentKey: 'axe-head'
    });
    expect(intake.mappings.find((item) => item.id === mapping.id)).toMatchObject({
      relationship: 'canonical-family',
      componentKey: null
    });
  });

  it('records explicit supersession instead of rewriting decision history', async () => {
    let intake = await fixture();
    const mapping = intake.mappings[0]!;
    intake = await recordCatalogDecision(intake, mapping.id, 'deferred', 'Needs evidence.');
    const firstDecision = intake.ledgers.at(-1)!.decisions.at(-1)!;
    intake = await recordCatalogDecision(intake, mapping.id, 'superseded', 'Evidence changed.');
    const decisions = intake.ledgers.at(-1)!.decisions;
    expect(decisions).toHaveLength(2);
    expect(decisions[1]?.supersedesDecisionId).toBe(firstDecision.id);
    expect(firstDecision.disposition).toBe('deferred');
  });

  it('fails closed on unknown contract fields and unsupported versions', async () => {
    const intake = await fixture();
    expect(validateCatalogIntake({ ...intake, future: true })).toMatchObject({ valid: false });
    expect(validateCatalogSourceRecord({ ...intake.records[0], schemaVersion: '3.0' })).toMatchObject({ valid: false });
    expect(validateCatalogCapabilityState({ ...intake.capabilities[0], future: true })).toMatchObject({ valid: false });
    await expect(parseCatalogSnapshot({ ...input(), repository: 'https://token@example.invalid/repo' })).rejects.toThrow(/portable labels/);
    await expect(parseCatalogSnapshot({ ...input(), documents: [{ ...input().documents[0]!, path: '/private/AssetCatalog.md' }] })).rejects.toThrow(/portable relative/);
  });
});

describe('Catalog Intake workspace migration and native source', () => {
  it('migrates structurally valid v2 catalog state through an explicit parser-contract read path', () => {
    const legacyV2 = {
      schemaVersion: 1,
      families: [],
      builds: [],
      ratings: [],
      pairwiseEvents: [],
      catalogRecords: [],
      catalogIntake: {
        schemaVersion: '2.0',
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
        legacyRecords: []
      },
      settings: { workspaceName: 'Legacy v2', activeProject: '', defaultTarget: 'unity-hdrp-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
    };
    const normalized = normalizeWorkspace(legacyV2);
    expect(normalized.catalogIntake).toEqual(createEmptyCatalogIntake());
  });

  it('migrates historical catalog records without silently redefining v1', async () => {
    const legacy: CatalogSourceRecordV1 = {
      id: 'source_legacy',
      sourceProject: 'game-sample-catalog',
      displayName: 'Legacy demo axe',
      rawText: 'Legacy demo axe',
      scopeLane: 'generate-3d',
      normalizedDomain: 'handheld-hard-surface',
      flags: [],
      confidence: 'high',
      ignored: false
    };
    const value = {
      schemaVersion: 1,
      families: [],
      builds: [],
      ratings: [],
      pairwiseEvents: [],
      catalogRecords: [legacy],
      settings: { workspaceName: 'Legacy', activeProject: '', defaultTarget: 'unity-hdrp-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
    };
    const normalized = normalizeWorkspace(value);
    expect(normalized.catalogRecords).toEqual([legacy]);
    expect(normalized.catalogIntake).toEqual(createEmptyCatalogIntake([legacy]));

    const source = await createNativeSourceSnapshot(normalized);
    const catalog = source.documents.find((document) => document.kind === 'catalog')!;
    expect(JSON.parse(catalog.canonicalJson)).toMatchObject({ schemaVersion: '3.0', legacyRecords: [legacy] });
    const restored = restoreAppStateFromDocuments(source.documents);
    expect(restored.catalogRecords).toEqual([legacy]);
    expect(restored.catalogIntake.schemaVersion).toBe('3.0');

    const v1Catalog = await createCanonicalDocument('source/catalog.json', 'catalog', {
      schemaVersion: '1.0',
      kind: 'asset-forge-catalog-source',
      records: [legacy]
    });
    const restoredV1 = restoreAppStateFromDocuments(source.documents.map((document) => document.kind === 'catalog' ? v1Catalog : document));
    expect(restoredV1.catalogRecords).toEqual([legacy]);
    expect(restoredV1.catalogIntake).toEqual(createEmptyCatalogIntake([legacy]));
  });

  it('leaves production package bytes unchanged for catalog-only import and review state', async () => {
    const spec = createFamilySpecFromDescription('A cache-isolation axe fixture', 'single-bit-utility-axe');
    const candidate = generateLegacyCandidates(spec, 1, 7123)[0]!;
    const family = {
      id: spec.family.familyId,
      spec,
      candidates: [candidate],
      selectedCandidateId: candidate.id,
      buildIds: [],
      status: 'family-selected' as const,
      createdAt: spec.createdAt,
      updatedAt: spec.updatedAt
    };
    const baseState: AppState = {
      schemaVersion: 1,
      families: [family],
      builds: [],
      ratings: [],
      pairwiseEvents: [],
      catalogRecords: [],
      catalogIntake: createEmptyCatalogIntake(),
      activeFamilyId: family.id,
      settings: { workspaceName: 'Isolation', activeProject: 'fixture', defaultTarget: 'unity-hdrp-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
    };
    const reviewedState = structuredClone(baseState);
    reviewedState.catalogIntake = await fixture();
    const packageHash = async (state: AppState) => {
      const active = state.families[0]!;
      const selected = active.candidates[0]!;
      const result = await compileProductionBuild(
        active.spec,
        selected,
        active.spec.generation.representativeVariants.map((variant) => ({ selection: productionSelectionForRepresentative('axe', variant) })),
        'unity-hdrp-realtime',
        new DeterministicTestEvidenceProvider(),
        new DeterministicTestFamilyBoardRenderer()
      );
      return sha256Hex(new Uint8Array(await (await createProductionForgePackage(active.spec, selected, result)).arrayBuffer()));
    };
    expect(await packageHash(reviewedState)).toBe(await packageHash(baseState));
  }, 30_000);
});
