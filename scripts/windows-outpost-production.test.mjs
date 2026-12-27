import { describe, expect, it } from 'vitest';
import { assertOutpostIdentity, assertOutpostRebuild, assertOutpostUpdate } from './windows-outpost-production.mjs';

// These unit records exercise acceptance assertions only. They are never exported
// as archives or used as production/native acceptance evidence.
function records() {
  const selections = [
    { construction: 'forged-iron', condition: 'used', assetState: 'complete' },
    { configuration: 'modular-foundation', assetState: 'complete' },
    { configuration: 'corner-assembly', assetState: 'complete' },
    { configuration: 'signal-beacon', assetState: 'complete' }
  ];
  const members = ['axe', 'foundation', 'wall', 'beacon'].map((id, index) => ({
    memberId: id, familyId: `family-${id}`, candidateId: `candidate-${id}`,
    familySourcePath: `source-${id}`, targetProfile: 'unity-hdrp-realtime',
    quality: 'game-ready', selections: [selections[index]], packageSha256: `package-${id}`
  }));
  const baseline = {
    archiveSha256: 'baseline',
    manifest: { schemaVersion: '1.1', collectionId: 'new-outpost', members },
    source: { id: 'new-outpost', name: 'New Outpost', members: members.map(member => ({
      id: member.memberId, familyId: member.familyId, candidateId: member.candidateId,
      targetProfile: member.targetProfile, quality: member.quality,
      selections: member.selections, presentation: { positionMeters: [0, 0, 0] }
    })) }
  };
  const update = structuredClone(baseline);
  update.archiveSha256 = 'update';
  update.source.members[0].selections = [{ construction: 'forged-steel', condition: 'new', assetState: 'complete' }];
  update.manifest.members[0].selections = structuredClone(update.source.members[0].selections);
  update.manifest.members[0].packageSha256 = 'steel-package';
  return { baseline, update };
}

describe('Outpost production evidence boundaries', () => {
  it('accepts the explicit baseline and axe-only update selections', () => {
    const { baseline, update } = records();
    expect(() => assertOutpostIdentity(baseline, 'New Outpost')).not.toThrow();
    expect(() => assertOutpostIdentity(update, 'New Outpost', true)).not.toThrow();
    expect(assertOutpostUpdate(baseline, update).byteIdenticalReusedMembers).toEqual(['foundation', 'wall', 'beacon']);
  });

  it('rejects another target and an incorrect production selection', () => {
    const { baseline, update } = records();
    baseline.manifest.members[3].targetProfile = 'unreal-realtime';
    expect(() => assertOutpostIdentity(baseline, 'New Outpost')).toThrow(/wrong target/);
    expect(() => assertOutpostIdentity(update, 'New Outpost')).toThrow(/wrong production selection/);
  });

  it('rejects loss of new collection attribution', () => {
    const { baseline } = records();
    expect(() => assertOutpostIdentity(baseline, 'Historical Outpost')).toThrow(/attribution/);
  });

  it('rejects non-axe package changes even when source selections remain intact', () => {
    const { baseline, update } = records();
    update.manifest.members[1].packageSha256 = 'unexpected-foundation-rebuild';
    expect(() => assertOutpostUpdate(baseline, update)).toThrow(/another member/);
  });

  it('rejects a changed authored placement or candidate during the update', () => {
    const { baseline, update } = records();
    update.source.members[0].presentation.positionMeters[0] = 1;
    expect(() => assertOutpostUpdate(baseline, update)).toThrow(/outside the axe selection/);
    update.source.members[0].presentation.positionMeters[0] = 0;
    update.manifest.members[0].candidateId = 'another-candidate';
    expect(() => assertOutpostUpdate(baseline, update)).toThrow(/candidateId/);
  });

  it('requires a changed axe package and identical bytes after reopen', () => {
    const { baseline, update } = records();
    expect(() => assertOutpostRebuild(update, structuredClone(update))).not.toThrow();
    expect(() => assertOutpostRebuild(update, baseline)).toThrow(/archive bytes/);
    update.manifest.members[0].packageSha256 = baseline.manifest.members[0].packageSha256;
    expect(() => assertOutpostUpdate(baseline, update)).toThrow(/did not change package/);
  });
});
