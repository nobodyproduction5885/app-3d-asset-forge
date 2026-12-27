import { expect, it } from 'vitest';
import { createEmptyCatalogIntake } from '../src/core/catalogContracts';
import { CatalogUpdateQueue } from '../src/core/catalogUpdateQueue';

it('keeps the existing workspace object and never publishes an active-snapshot import clone', () => {
  const current = { ...createEmptyCatalogIntake(), activeSnapshotId: 'active' };
  const queue = new CatalogUpdateQueue(current);
  const replay = structuredClone(current);
  const published: unknown[] = [];
  queue.commitImport(current, replay, (next) => published.push(next));
  expect(queue.current).toBe(current);
  expect(published).toEqual([]);
});

it('publishes same-snapshot reviews and rejects a stale replay after that review', () => {
  const before = { ...createEmptyCatalogIntake(), activeSnapshotId: 'active' };
  const queue = new CatalogUpdateQueue(before);
  const reviewed = structuredClone(before);
  const published: unknown[] = [];
  queue.commit(before, reviewed, (next) => published.push(next));
  expect(published).toEqual([reviewed]);
  expect(() => queue.commitImport(before, structuredClone(before), () => { throw new Error('must not publish'); })).toThrow(/changed/);
  expect(queue.current).toBe(reviewed);
});

it('rejects stale replay after workspace replacement even with the same active snapshot ID', () => {
  const before = { ...createEmptyCatalogIntake(), activeSnapshotId: 'active' };
  const queue = new CatalogUpdateQueue(before);
  const replacement = structuredClone(before);
  queue.replace(replacement);
  expect(() => queue.commitImport(before, structuredClone(before), () => { throw new Error('must not publish'); })).toThrow(/changed/);
  expect(queue.current).toBe(replacement);
});

it('serializes consecutive operations against the last completed state', async () => {
  const queue = new CatalogUpdateQueue(createEmptyCatalogIntake());
  const seen: unknown[] = [];
  const publish = (value: unknown) => { seen.push(value); };
  const first = queue.update(async (base) => ({ ...base, activeSnapshotId: 'first' }), publish);
  const second = queue.update(async (base) => {
    expect(base.activeSnapshotId).toBe('first');
    return { ...base, activeSnapshotId: 'second' };
  }, publish);
  await Promise.all([first, second]);
  expect(seen).toHaveLength(2);
  expect(queue.current.activeSnapshotId).toBe('second');
});

it('rejects stale import completion and in-flight review after workspace replacement', async () => {
  const initial = createEmptyCatalogIntake();
  const queue = new CatalogUpdateQueue(initial);
  let finish!: () => void;
  const deferred = new Promise<void>((resolve) => { finish = resolve; });
  const run = queue.update(async (base) => { await deferred; return { ...base }; }, () => { throw new Error('must not publish'); });
  await Promise.resolve();
  const replacement = createEmptyCatalogIntake();
  queue.replace(replacement);
  finish();
  await expect(run).rejects.toThrow(/replaced/);
  expect(() => queue.commit(initial, initial, () => undefined)).toThrow(/changed/);
  expect(queue.current).toBe(replacement);
});
