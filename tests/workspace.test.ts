import { afterEach, expect, it, vi } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { BROWSER_WORKSPACE_STORAGE_KEY, clearState, loadState, saveState } from '../src/core/storage';
import { normalizeWorkspace } from '../src/core/workspace';

afterEach(() => { if (typeof localStorage !== 'undefined') clearState(); vi.unstubAllGlobals(); });

it('quarantines failed catalog migration and preserves unrelated families and original recovery bytes', () => {
  const spec = createFamilySpecFromDescription('A storage crate', 'storage-crate');
  const family = { id: spec.family.familyId, spec, candidates: [], buildIds: [], status: 'draft', createdAt: spec.createdAt, updatedAt: spec.updatedAt };
  const raw = JSON.stringify({ schemaVersion: 1, families: [family], catalogIntake: { schemaVersion: '2.0', ledgers: [{ decisions: [{ disposition: 'accepted' }] }] } });
  const stored = new Map([[BROWSER_WORKSPACE_STORAGE_KEY, raw]]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key)
  });
  const recovered = loadState()!;
  expect(recovered.families).toEqual([family]);
  expect(recovered.catalogIntake.ledgers).toEqual([]);
  expect(saveState(recovered)).toMatchObject({ ok: false, code: 'recovery-required', retainedPrevious: true });
  expect(saveState(recovered)).toMatchObject({ ok: false, code: 'recovery-required' });
  expect(stored.get(BROWSER_WORKSPACE_STORAGE_KEY)).toBe(raw);
});

it('blocks default autosave after malformed recovery input until explicit recovery clearing', () => {
  const stored = new Map([[BROWSER_WORKSPACE_STORAGE_KEY, '{invalid original']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key)
  });
  expect(loadState()).toBeUndefined();
  const fallback = normalizeWorkspace({ schemaVersion: 1, families: [] });
  expect(saveState(fallback)).toMatchObject({ ok: false, code: 'recovery-required' });
  expect(stored.get(BROWSER_WORKSPACE_STORAGE_KEY)).toBe('{invalid original');
  clearState();
  expect(saveState(fallback).ok).toBe(true);
});

it('normalizes older workspace snapshots with missing pairwise evidence', () => {
  const spec = createFamilySpecFromDescription('A storage crate', 'storage-crate');
  const family = { id: spec.family.familyId, spec, candidates: generateCandidates(spec), buildIds: [], status: 'directions-ready', createdAt: spec.createdAt, updatedAt: spec.updatedAt };
  const workspace = normalizeWorkspace({
    schemaVersion: 1,
    families: [family],
    builds: [],
    ratings: [],
    catalogRecords: [],
    settings: { workspaceName: 'Test', activeProject: '', defaultTarget: 'unity-hdrp-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
  });
  expect(workspace.pairwiseEvents).toEqual([]);
});

it('migrates legacy axe construction aliases to the production selection contract', () => {
  const spec = createFamilySpecFromDescription('A grounded axe', 'single-bit-utility-axe');
  const construction = spec.family.variantAxes.find((axis) => axis.key === 'construction')!;
  construction.values = ['stone', 'iron', 'steel'];
  construction.selectedValues = ['stone', 'iron', 'steel'];
  spec.generation.representativeVariants = ['stone-used', 'iron-used', 'steel-new'];
  const family = { id: spec.family.familyId, spec, candidates: generateCandidates(spec), buildIds: [], status: 'directions-ready', createdAt: spec.createdAt, updatedAt: spec.updatedAt };
  const workspace = normalizeWorkspace({
    schemaVersion: 1,
    families: [family],
    builds: [],
    ratings: [],
    pairwiseEvents: [],
    catalogRecords: [],
    settings: { workspaceName: 'Legacy axe', activeProject: '', defaultTarget: 'unity-hdrp-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
  });
  const migrated = workspace.families[0]!.spec.family.variantAxes.find((axis) => axis.key === 'construction')!;
  expect(migrated.values).toEqual(['bound-stone', 'forged-iron', 'forged-steel']);
  expect(migrated.selectedValues).toEqual(['bound-stone', 'forged-iron', 'forged-steel']);
  expect(workspace.families[0]!.spec.generation.representativeVariants).toEqual(['bound-stone-used', 'forged-iron-used', 'forged-steel-new']);
});

it('preserves and reloads the last valid browser recovery bytes when the next save exceeds quota', () => {
  const removed: string[] = [];
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    setItem() {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    },
    getItem(key: string) {
      return stored.get(key) ?? null;
    },
    removeItem(key: string) {
      removed.push(key);
      stored.delete(key);
    }
  });
  const state = normalizeWorkspace({
    schemaVersion: 1,
    families: [],
    builds: [],
    ratings: [],
    pairwiseEvents: [],
    catalogRecords: [],
    settings: { workspaceName: 'Quota test', activeProject: '', defaultTarget: 'unity-hdrp-realtime', defaultQuality: 'game-ready', autosave: true, reduceMotion: false, aiMode: 'manual-schema' }
  });

  const priorBytes = JSON.stringify({ ...state, settings: { ...state.settings, workspaceName: 'Prior valid recovery' } });
  stored.set(BROWSER_WORKSPACE_STORAGE_KEY, priorBytes);
  expect(saveState(state)).toMatchObject({ ok: false, code: 'quota-exceeded', retainedPrevious: true });
  expect(stored.get(BROWSER_WORKSPACE_STORAGE_KEY)).toBe(priorBytes);
  expect(loadState()?.settings.workspaceName).toBe('Prior valid recovery');
  expect(removed).toEqual([]);
});
