import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppState, CatalogIntakeState } from '../src/types';
import { createEmptyCatalogIntake } from '../src/core/catalogContracts';
import {
  activeCatalogMappings, parseCatalogSnapshot, recordCatalogDecision,
  reviseCatalogMapping, selectCatalogTemplate, type CatalogSnapshotInput
} from '../src/core/catalogIntake';
import { CatalogUpdateQueue } from '../src/core/catalogUpdateQueue';
import type { SaveReason, SaveWorkingCopyRequest, WorkspaceMutationResult, WorkspaceOpenSnapshot } from '../src/workspace/backend';
import { NativeWorkspaceBackend } from '../src/workspace/nativeWorkspaceBackend';
import { WorkspaceSessionController } from '../src/workspace/sessionController';
import {
  createNativeSourceSnapshot, createRevisionRecord, createRevisionRefs,
  createWorkspaceIndex, restoreAppStateFromDocuments
} from '../src/workspace/sourceSnapshot';
import { type NativeRevisionRecord, type NativeWorkspaceIndex, verifyCanonicalDocument } from '../src/workspace/contracts';

const controllers: WorkspaceSessionController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function input(displayName = 'Iron Utility Axe'): CatalogSnapshotInput {
  return {
    authority: 'local-files', repository: 'fixture', branch: 'main', commitSha: null, treeSha: null,
    documents: [{
      path: 'docs/AssetCatalog.md', role: 'primary-catalog', gitBlobSha: null,
      text: [
        '# Asset Catalog', '## 5. Equipment', '### 5.1 Weapons',
        '| Asset ID | Display Name | Tier | Model | Notes |',
        '| --- | --- | --- | --- | --- |',
        `| WEAP-AXE-T2-IRON | ${displayName} | T2 | todo | Physical utility axe |`
      ].join('\n')
    }]
  };
}

function workspace(catalogIntake = createEmptyCatalogIntake()): AppState {
  return {
    schemaVersion: 1, families: [], builds: [], ratings: [], pairwiseEvents: [], catalogRecords: [], catalogIntake,
    settings: {
      workspaceName: 'Catalog revision regression', activeProject: 'fixture', defaultTarget: 'unreal-realtime',
      defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema'
    }
  };
}

// Mock only filesystem/IPC I/O. Source hashing, canonical documents, native
// activation, debounce scheduling, checkpoint construction and history are real.
async function nativeHarness(catalog = createEmptyCatalogIntake()) {
  let state = workspace(catalog);
  const source = await createNativeSourceSnapshot(state);
  const timestamp = '2026-01-01T00:00:00.000Z';
  const revision = await createRevisionRecord(source, {
    parentRevisionIds: [], activeLine: 'main', createdAt: timestamp, authorKind: 'user', reason: 'fixture baseline'
  });
  const refs = await createRevisionRefs('main', revision.record.revisionId);
  const index = await createWorkspaceIndex('1'.repeat(64), state.settings.workspaceName, source, timestamp, 'main', revision.record.revisionId);
  const opened: WorkspaceOpenSnapshot = {
    schemaVersion: '1.0', backendKind: 'native', sessionId: 'catalog-revision-session', workspaceRootDisplay: null,
    access: 'writer', index: index.index, indexSha256: index.document.sha256, inventory: source.inventory,
    refs: refs.refs, documents: source.documents, revisions: [revision.record], buildRecords: [], recovery: [], sourceState: state
  };
  vi.spyOn(NativeWorkspaceBackend.prototype, 'open').mockResolvedValue(opened);
  const mutation = async (request: SaveWorkingCopyRequest): Promise<WorkspaceMutationResult> => {
    const nextIndex = JSON.parse(request.indexDocument.canonicalJson) as NativeWorkspaceIndex;
    return {
      schemaVersion: '1.0', status: 'succeeded', sessionId: request.sessionId, workspaceId: nextIndex.workspaceId,
      indexSha256: request.indexDocument.sha256, sourceRootHash: nextIndex.sourceRootHash,
      headRevisionId: nextIndex.headRevisionId, writeCount: request.sourceDocuments.length,
      writtenPaths: request.sourceDocuments.map((document) => document.path)
    };
  };
  const saves = vi.spyOn(NativeWorkspaceBackend.prototype, 'saveWorkingCopy').mockImplementation(mutation);
  const checkpoints = vi.spyOn(NativeWorkspaceBackend.prototype, 'checkpoint').mockImplementation(mutation);
  const controller = new WorkspaceSessionController(() => state, false);
  controllers.push(controller);
  await controller.openNative('fixture.forgeworkspace');
  const queue = new CatalogUpdateQueue(catalog);
  const schedule = vi.spyOn(controller, 'scheduleWorkingCopy');
  const publish = vi.fn((next: CatalogIntakeState, reason: SaveReason) => {
    state = { ...state, catalogIntake: next };
    controller.scheduleWorkingCopy(state, reason);
  });
  const flush = async (milliseconds = 2200) => {
    await vi.advanceTimersByTimeAsync(milliseconds);
    // Enqueue behind scheduled checkpoint work to await real async hashing.
    await controller.saveNow(state);
  };
  return { controller, queue, publish, schedule, saves, checkpoints, flush, state: () => state };
}

describe('Catalog imports and review revisions at the workspace boundary', () => {
  it('does not publish, reschedule or create a revision on exact replay, including after accepted review', async () => {
    const imported = await parseCatalogSnapshot(input());
    const replay = await parseCatalogSnapshot(input(), imported);
    expect(replay).not.toBe(imported);
    expect(replay).toEqual(imported);
    const proposal = activeCatalogMappings(imported).find((mapping) => mapping.relationship === 'canonical-family')!;
    expect(proposal).toBeDefined();
    const reviewed = await recordCatalogDecision(imported, proposal.id, 'accepted', 'Reviewed planning demand.');
    const reviewedReplay = await parseCatalogSnapshot(input(), reviewed);
    const changed = await parseCatalogSnapshot(input('Revised Iron Utility Axe'), reviewed);
    const harness = await nativeHarness();
    vi.useFakeTimers();

    harness.queue.commitImport(harness.queue.current, imported, (next) => harness.publish(next, 'source-snapshot-imported'));
    expect(harness.controller.status.pendingReason).toBe('source-snapshot-imported');
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(250);
    harness.queue.commitImport(imported, replay, (next) => harness.publish(next, 'source-snapshot-reconciled'));
    expect(harness.queue.current).toBe(imported);
    expect(harness.publish).toHaveBeenCalledTimes(1);
    expect(harness.schedule).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2);
    expect(harness.controller.status.pendingReason).toBe('source-snapshot-imported');
    await harness.flush(1950);
    expect(harness.controller.currentSnapshot.revisions).toHaveLength(2);
    expect(harness.checkpoints).toHaveBeenCalledTimes(1);
    expect(harness.checkpoints.mock.calls[0]![0].reason).toBe('source-snapshot-imported');

    harness.queue.commitImport(imported, replay, (next) => harness.publish(next, 'source-snapshot-imported'));
    expect(vi.getTimerCount()).toBe(0);
    await harness.flush();
    expect(harness.controller.currentSnapshot.revisions).toHaveLength(2);
    expect(harness.publish).toHaveBeenCalledTimes(1);
    expect(harness.saves).toHaveBeenCalledTimes(1);

    await harness.queue.update(async () => reviewed, (next) => harness.publish(next, 'mapping-accepted'));
    await harness.flush();
    expect(harness.controller.currentSnapshot.revisions).toHaveLength(3);
    expect(harness.controller.currentSnapshot.revisions[0]!.reason).toBe('mapping accepted');
    const reviewedWorkspace = harness.state();
    const reviewedRevision = harness.controller.status.activeRevisionId;
    harness.queue.commitImport(reviewed, reviewedReplay, (next) => harness.publish(next, 'source-snapshot-reconciled'));
    expect(harness.queue.current).toBe(reviewed);
    expect(harness.state()).toBe(reviewedWorkspace);
    expect(harness.state().catalogIntake.ledgers).toBe(reviewed.ledgers);
    expect(vi.getTimerCount()).toBe(0);
    await harness.flush();
    expect(harness.controller.status.activeRevisionId).toBe(reviewedRevision);
    expect(harness.controller.currentSnapshot.revisions).toHaveLength(3);
    expect(harness.checkpoints).toHaveBeenCalledTimes(2);

    harness.queue.commitImport(reviewed, changed, (next) => harness.publish(next, 'source-snapshot-reconciled'));
    await harness.flush();
    expect(harness.controller.currentSnapshot.revisions).toHaveLength(4);
    expect(harness.checkpoints).toHaveBeenCalledTimes(3);
    expect(harness.controller.currentSnapshot.revisions[0]!.reason).toBe('source snapshot reconciled');
    const restored = restoreAppStateFromDocuments(harness.controller.currentSnapshot.documents);
    expect(restored.catalogIntake.ledgers).toEqual(changed.ledgers);
    expect(restored.catalogIntake.ledgers.flatMap((ledger) => ledger.decisions)).toEqual(reviewed.ledgers.flatMap((ledger) => ledger.decisions));
  });

  it.each(['mapping-proposal-revised', 'mapping-template-selected'] as const)(
    'checkpoints %s with its truthful persisted reason despite an unchanged snapshot', async (reason) => {
      const imported = await parseCatalogSnapshot(input());
      const proposal = activeCatalogMappings(imported).find((mapping) => mapping.relationship === 'canonical-family')!;
      const revised = reason === 'mapping-template-selected'
        ? await selectCatalogTemplate(imported, proposal.id, 'single-bit-utility-axe')
        : await reviseCatalogMapping(imported, proposal.id, { proposedFamilySlug: 'reviewed-utility-axe' });
      expect(revised.activeSnapshotId).toBe(imported.activeSnapshotId);
      const harness = await nativeHarness(imported);
      vi.useFakeTimers();
      await harness.queue.update(async () => revised, (next) => harness.publish(next, reason));
      expect(harness.controller.status.pendingReason).toBe(reason);
      expect(vi.getTimerCount()).toBe(2);
      await harness.flush();
      expect(harness.publish).toHaveBeenCalledTimes(1);
      expect(harness.saves).toHaveBeenCalledTimes(1);
      expect(harness.saves.mock.calls[0]![0].reason).toBe(reason);
      expect(harness.checkpoints).toHaveBeenCalledTimes(1);
      const request = harness.checkpoints.mock.calls[0]![0];
      expect(request.reason).toBe(reason);
      await expect(verifyCanonicalDocument(request.revisionDocument)).resolves.toBeUndefined();
      const persisted = JSON.parse(request.revisionDocument.canonicalJson) as NativeRevisionRecord;
      expect(persisted.reason).toBe(reason.replaceAll('-', ' '));
      expect(persisted.reason).not.toBe('mapping deferred');
      expect(harness.controller.currentSnapshot.revisions).toHaveLength(2);
      expect(harness.controller.currentSnapshot.revisions[0]).toEqual(persisted);
      expect(restoreAppStateFromDocuments(request.sourceDocuments).catalogIntake).toEqual(revised);
    }
  );
});
