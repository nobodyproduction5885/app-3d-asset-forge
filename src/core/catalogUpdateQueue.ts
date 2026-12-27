import type { CatalogIntakeState } from '../types';

/** Serializes review edits and invalidates work begun in a replaced workspace. */
export class CatalogUpdateQueue {
  private epoch = 0;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(public current: CatalogIntakeState) {}
  replace(next: CatalogIntakeState): void { this.epoch += 1; this.current = next; }
  commitImport(expected: CatalogIntakeState, next: CatalogIntakeState, publish: (next: CatalogIntakeState) => void): void {
    // Parser replay returns a clone. Keep the existing reviewed workspace
    // object and do not dispatch or schedule persistence for an active replay.
    this.commit(expected, next.activeSnapshotId === expected.activeSnapshotId ? expected : next, publish);
  }
  commit(expected: CatalogIntakeState, next: CatalogIntakeState, publish: (next: CatalogIntakeState) => void): void {
    if (this.current !== expected) throw new Error('Catalog or workspace changed while this operation was running. Retry against the current workspace.');
    if (next === expected) return;
    this.current = next;
    publish(next);
  }
  update(operation: (current: CatalogIntakeState) => Promise<CatalogIntakeState>, publish: (next: CatalogIntakeState) => void): Promise<CatalogIntakeState> {
    const epoch = this.epoch;
    const run = this.pending.then(async () => {
      if (epoch !== this.epoch) throw new Error('Workspace replaced; queued catalog edit cancelled.');
      const base = this.current;
      const next = await operation(base);
      if (epoch !== this.epoch) throw new Error('Workspace replaced; stale catalog result discarded.');
      this.commit(base, next, publish);
      return next;
    });
    this.pending = run.catch(() => undefined);
    return run;
  }
}
