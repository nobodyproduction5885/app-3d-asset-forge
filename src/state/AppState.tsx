import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type {
  AppState,
  AssetBuildRecord,
  AssetCandidate,
  AssetFamilySpec,
  CatalogIntakeState,
  CatalogSourceRecordV1,
  FamilyRecord,
  ProjectSettings,
  RatingEvent,
  PairwiseEvent
} from '../types';
import { createRefinedRound, generateLegacyCandidates, patchHandheldCandidate } from '../core/candidates';
import { CatalogUpdateQueue } from '../core/catalogUpdateQueue';
import { assertCollections, type CollectionSource } from '../core/collections';
import { createId } from '../core/ids';
import { clearState, saveState, type BrowserSaveResult } from '../core/storage';
import { normalizeWorkspace } from '../core/workspace';
import { WorkspaceSessionController, type WorkspaceSessionStatus } from '../workspace/sessionController';
import type { SaveReason } from '../workspace/backend';
import { createFamilyRecord, createInitialState } from './initialState';
import type { FamilyAssistanceHistory } from '../core/assistanceHistory';

interface AppContextValue {
  state: AppState;
  activeFamily?: FamilyRecord;
  workspace: {
    status: WorkspaceSessionStatus;
    controller: WorkspaceSessionController;
    browserPersistence: BrowserPersistenceStatus;
  };
  actions: {
    setCollections(collections: CollectionSource[]): void;
    addFamily(spec: AssetFamilySpec, candidates?: AssetCandidate[], reason?: SaveReason, assistance?: FamilyAssistanceHistory, selectedCandidateId?: string): void;
    deleteFamily(familyId: string): void;
    setActiveFamily(familyId: string): void;
    updateSpec(familyId: string, spec: AssetFamilySpec, reason?: SaveReason): void;
    replaceCandidates(familyId: string, candidates: AssetCandidate[]): void;
    appendCandidates(familyId: string, candidates: AssetCandidate[]): void;
    patchCandidate(familyId: string, candidateId: string, patch: Partial<AssetCandidate>): void;
    rateCandidate(familyId: string, candidateId: string, stars: number, reasonTags: string[]): void;
    selectCandidate(familyId: string, candidateId: string): void;
    recordPairwise(event: Omit<PairwiseEvent, 'id' | 'createdAt'>): void;
    clearFamilyFeedback(familyId: string): void;
    createChildFamily(parentFamilyId: string, candidateId: string): void;
    addBuild(record: AssetBuildRecord): void;
    importCatalog(records: CatalogSourceRecordV1[]): void;
    patchCatalogRecord(recordId: string, patch: Partial<CatalogSourceRecordV1>): void;
    replaceCatalogIntake(intake: CatalogIntakeState, reason: Extract<SaveReason, 'source-snapshot-imported' | 'source-snapshot-reconciled'>): void;
    updateSettings(patch: Partial<ProjectSettings>): void;
    replaceWorkspace(nextState: AppState): void;
    updateCatalogIntake(operation: (current: CatalogIntakeState) => Promise<CatalogIntakeState>, reason: SaveReason): Promise<CatalogIntakeState>;
    resetWorkspace(): void;
    resolveBrowserPersistenceWarning(): void;
  };
}

export interface BrowserPersistenceStatus {
  state: 'saved' | 'unsaved';
  failure: Extract<BrowserSaveResult, { ok: false }> | null;
}

type Action =
  | { type: 'SET_COLLECTIONS'; collections: CollectionSource[] }
  | { type: 'ADD_FAMILY'; family: FamilyRecord }
  | { type: 'DELETE_FAMILY'; familyId: string }
  | { type: 'SET_ACTIVE_FAMILY'; familyId: string }
  | { type: 'UPDATE_SPEC'; familyId: string; spec: AssetFamilySpec }
  | { type: 'REPLACE_CANDIDATES'; familyId: string; candidates: AssetCandidate[] }
  | { type: 'APPEND_CANDIDATES'; familyId: string; candidates: AssetCandidate[] }
  | { type: 'PATCH_CANDIDATE'; familyId: string; candidateId: string; patch: Partial<AssetCandidate> }
  | { type: 'RATE_CANDIDATE'; familyId: string; candidateId: string; stars: number; reasonTags: string[]; event: RatingEvent }
  | { type: 'SELECT_CANDIDATE'; familyId: string; candidateId: string; event: RatingEvent }
  | { type: 'RECORD_PAIRWISE'; event: PairwiseEvent }
  | { type: 'CLEAR_FAMILY_FEEDBACK'; familyId: string }
  | { type: 'ADD_BUILD'; record: AssetBuildRecord; updateFamily: boolean }
  | { type: 'IMPORT_CATALOG'; records: CatalogSourceRecordV1[] }
  | { type: 'PATCH_CATALOG'; recordId: string; patch: Partial<CatalogSourceRecordV1> }
  | { type: 'REPLACE_CATALOG_INTAKE'; intake: CatalogIntakeState }
  | { type: 'UPDATE_SETTINGS'; patch: Partial<ProjectSettings> }
  | { type: 'REPLACE_WORKSPACE'; state: AppState }
  | { type: 'RESET'; state: AppState };

function reducer(state: AppState, action: Action): AppState {
  const now = new Date().toISOString();
  switch (action.type) {
    case 'SET_COLLECTIONS':
      return { ...state, schemaVersion: 2, collections: action.collections };
    case 'ADD_FAMILY':
      return { ...state, families: [action.family, ...state.families], activeFamilyId: action.family.id };
    case 'DELETE_FAMILY': {
      const families = state.families.filter((family) => family.id !== action.familyId);
      return { ...state, families, activeFamilyId: state.activeFamilyId === action.familyId ? families[0]?.id : state.activeFamilyId };
    }
    case 'SET_ACTIVE_FAMILY':
      return { ...state, activeFamilyId: action.familyId };
    case 'UPDATE_SPEC':
      return { ...state, families: state.families.map((family) => family.id === action.familyId ? { ...family, spec: action.spec, updatedAt: now } : family) };
    case 'REPLACE_CANDIDATES':
      return { ...state, families: state.families.map((family) => family.id === action.familyId ? { ...family, candidates: action.candidates, selectedCandidateId: undefined, status: 'directions-ready', updatedAt: now } : family) };
    case 'APPEND_CANDIDATES':
      return { ...state, families: state.families.map((family) => family.id === action.familyId ? { ...family, candidates: [...family.candidates, ...action.candidates], updatedAt: now } : family) };
    case 'PATCH_CANDIDATE':
      return { ...state, families: state.families.map((family) => {
        if (family.id !== action.familyId) return family;
        const source = family.candidates.find((candidate) => candidate.id === action.candidateId);
        if (!source) return family;
        const updated = patchHandheldCandidate(family.spec, source, action.patch);
        if (updated.id === source.id) return { ...family, candidates: family.candidates.map((candidate) => candidate.id === source.id ? updated : candidate), updatedAt: now };
        // A semantic edit creates a new candidate; old build and feedback references keep their original bytes.
        return { ...family, candidates: [...family.candidates.filter((candidate) => candidate.id !== updated.id).map((candidate) => candidate.id === source.id ? { ...candidate, selected: false } : candidate), updated], selectedCandidateId: family.selectedCandidateId === source.id ? updated.id : family.selectedCandidateId, updatedAt: now };
      }) };
    case 'RATE_CANDIDATE':
      return {
        ...state,
        ratings: [action.event, ...state.ratings],
        families: state.families.map((family) => family.id === action.familyId ? {
          ...family,
          candidates: family.candidates.map((candidate) => candidate.id === action.candidateId ? { ...candidate, rating: action.stars, reasonTags: action.reasonTags } : candidate),
          updatedAt: now
        } : family)
      };
    case 'SELECT_CANDIDATE':
      return {
        ...state,
        ratings: [action.event, ...state.ratings],
        families: state.families.map((family) => family.id === action.familyId ? {
          ...family,
          selectedCandidateId: action.candidateId,
          status: 'family-selected',
          candidates: family.candidates.map((candidate) => ({ ...candidate, selected: candidate.id === action.candidateId })),
          updatedAt: now
        } : family)
      };
    case 'RECORD_PAIRWISE':
      return { ...state, pairwiseEvents: [action.event, ...state.pairwiseEvents] };
    case 'CLEAR_FAMILY_FEEDBACK':
      return {
        ...state,
        ratings: state.ratings.filter((event) => event.familyId !== action.familyId),
        pairwiseEvents: state.pairwiseEvents.filter((event) => event.familyId !== action.familyId),
        families: state.families.map((family) => family.id === action.familyId ? {
          ...family,
          candidates: family.candidates.map((candidate) => ({ ...candidate, rating: 0, reasonTags: [] })),
          updatedAt: now
        } : family)
      };
    case 'ADD_BUILD':
      return {
        ...state,
        builds: [action.record, ...state.builds.filter((record) => record.id !== action.record.id)],
        families: action.updateFamily ? state.families.map((family) => family.id === action.record.familyId ? {
          ...family,
          buildIds: [action.record.id, ...family.buildIds.filter((id) => id !== action.record.id)],
          status: action.record.status === 'failed' ? 'build-ready' : 'validated',
          updatedAt: now
        } : family) : state.families
      };
    case 'IMPORT_CATALOG':
      return { ...state, catalogRecords: action.records };
    case 'PATCH_CATALOG':
      return { ...state, catalogRecords: state.catalogRecords.map((record) => record.id === action.recordId ? { ...record, ...action.patch } : record) };
    case 'REPLACE_CATALOG_INTAKE':
      return { ...state, catalogIntake: action.intake };
    case 'UPDATE_SETTINGS':
      return { ...state, settings: { ...state.settings, ...action.patch } };
    case 'REPLACE_WORKSPACE':
      return { ...action.state, lastSavedAt: new Date().toISOString() };
    case 'RESET':
      return action.state;
  }
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [controller] = useState(() => new WorkspaceSessionController(createInitialState));
  const [state, dispatch] = useReducer(reducer, undefined, () => controller.currentState);
  const [catalogUpdates] = useState(() => new CatalogUpdateQueue(controller.currentState.catalogIntake));
  const [workspaceStatus, setWorkspaceStatus] = useState(controller.status);
  const [browserPersistence, setBrowserPersistence] = useState<BrowserPersistenceStatus>({ state: 'saved', failure: null });
  const pendingReason = useRef<SaveReason | null>(null);

  useEffect(() => {
    const unsubscribe = controller.subscribe(setWorkspaceStatus);
    return () => unsubscribe();
  }, [controller]);

  useEffect(() => {
    const reason = pendingReason.current;
    pendingReason.current = null;
    if (workspaceStatus.backendKind === 'native') {
      if (reason) controller.scheduleWorkingCopy(state, reason);
    } else if (state.settings.autosave) {
      const result = saveState(state);
      queueMicrotask(() => setBrowserPersistence(result.ok
        ? { state: 'saved', failure: null }
        : { state: 'unsaved', failure: result }));
    }
  }, [controller, state, workspaceStatus.backendKind]);
  useEffect(() => {
    document.documentElement.dataset.reduceMotion = String(state.settings.reduceMotion);
    return () => {
      delete document.documentElement.dataset.reduceMotion;
    };
  }, [state.settings.reduceMotion]);

  const activeFamily = state.families.find((family) => family.id === state.activeFamilyId);
  const dispatchSource = useCallback((action: Action, reason: SaveReason) => {
    pendingReason.current = reason;
    dispatch(action);
  }, []);

  const value = useMemo<AppContextValue>(() => ({
    state,
    activeFamily,
    workspace: { status: workspaceStatus, controller, browserPersistence },
    actions: {
      setCollections(collections) {
        assertCollections(collections);
        dispatchSource({ type: 'SET_COLLECTIONS', collections: structuredClone(collections) }, 'specification-replaced');
      },
      addFamily(spec, candidates, reason = 'family-created', assistance, selectedCandidateId) {
        dispatchSource({ type: 'ADD_FAMILY', family: createFamilyRecord(spec, candidates, assistance, selectedCandidateId) }, reason);
      },
      deleteFamily(familyId) {
        dispatchSource({ type: 'DELETE_FAMILY', familyId }, 'family-deleted');
      },
      setActiveFamily(familyId) {
        dispatch({ type: 'SET_ACTIVE_FAMILY', familyId });
      },
      updateSpec(familyId, spec, reason = 'specification-replaced') {
        dispatchSource({ type: 'UPDATE_SPEC', familyId, spec }, reason);
      },
      replaceCandidates(familyId, candidates) {
        dispatchSource({ type: 'REPLACE_CANDIDATES', familyId, candidates }, 'candidate-generation-round');
      },
      appendCandidates(familyId, candidates) {
        dispatchSource({ type: 'APPEND_CANDIDATES', familyId, candidates }, 'candidate-generation-round');
      },
      patchCandidate(familyId, candidateId, patch) {
        dispatchSource({ type: 'PATCH_CANDIDATE', familyId, candidateId, patch }, 'parameter-change');
      },
      rateCandidate(familyId, candidateId, stars, reasonTags) {
        dispatchSource({
          type: 'RATE_CANDIDATE', familyId, candidateId, stars, reasonTags,
          event: { id: createId('rating'), familyId, candidateId, stars, reasonTags, outcome: 'rated', createdAt: new Date().toISOString() }
        }, 'feedback-recorded');
      },
      selectCandidate(familyId, candidateId) {
        const candidate = state.families.find((family) => family.id === familyId)?.candidates.find((item) => item.id === candidateId);
        dispatchSource({
          type: 'SELECT_CANDIDATE', familyId, candidateId,
          event: { id: createId('rating'), familyId, candidateId, stars: candidate?.rating || 4, reasonTags: candidate?.reasonTags ?? [], outcome: 'selected', createdAt: new Date().toISOString() }
        }, 'candidate-promoted');
      },
      recordPairwise(event) {
        dispatchSource({ type: 'RECORD_PAIRWISE', event: { ...event, id: createId('pair'), createdAt: new Date().toISOString() } }, 'feedback-recorded');
      },
      clearFamilyFeedback(familyId) {
        dispatchSource({ type: 'CLEAR_FAMILY_FEEDBACK', familyId }, 'feedback-recorded');
      },
      createChildFamily(parentFamilyId, candidateId) {
        const parent = state.families.find((family) => family.id === parentFamilyId);
        const sourceCandidate = parent?.candidates.find((candidate) => candidate.id === candidateId);
        if (!parent || !sourceCandidate) return;
        const childNumber = state.families.filter((family) => family.parentFamilyId === parentFamilyId).length + 1;
        const now = new Date().toISOString();
        const spec = structuredClone(parent.spec);
        spec.family.familyId = createId('fam');
        spec.family.familySlug = `${parent.spec.family.familySlug}-child-${childNumber}`;
        spec.family.displayName = `${parent.spec.family.displayName} — Child ${childNumber}`;
        spec.family.summary = `Child family created from ${sourceCandidate.name} because its production lineage may require independent topology, silhouette, rig, or assembly rules.`;
        if (!sourceCandidate.grammar) spec.generation.baseSeed = sourceCandidate.seed;
        spec.createdAt = now;
        spec.updatedAt = now;
        const candidates = sourceCandidate.grammar
          ? createRefinedRound(spec, { ...sourceCandidate, familyId: spec.family.familyId }, [], sourceCandidate.generationRound + 1)
          : generateLegacyCandidates(spec);
        if (!sourceCandidate.grammar && candidates[0]) candidates[0] = { ...candidates[0], name: 'Parent Direction Seed', direction: `Inherited from ${sourceCandidate.name}; future edits are independent.`, parameters: structuredClone(sourceCandidate.parameters) };
        dispatchSource({
          type: 'ADD_FAMILY',
          family: {
            ...createFamilyRecord(spec, candidates),
            parentFamilyId,
            lineageReason: `Created from candidate ${sourceCandidate.id} (${sourceCandidate.name}).`
          }
        }, 'family-created');
      },
      addBuild(record) {
        dispatch({ type: 'ADD_BUILD', record, updateFamily: workspaceStatus.backendKind === 'browser-recovery' });
      },
      importCatalog(records) {
        dispatchSource({ type: 'IMPORT_CATALOG', records }, 'catalog-mapping-accepted');
      },
      patchCatalogRecord(recordId, patch) {
        dispatchSource({ type: 'PATCH_CATALOG', recordId, patch }, 'catalog-mapping-accepted');
      },
      replaceCatalogIntake(intake, reason) {
        catalogUpdates.commitImport(state.catalogIntake, intake, (next) => dispatchSource({ type: 'REPLACE_CATALOG_INTAKE', intake: next }, reason));
      },
      updateCatalogIntake(operation, reason) {
        return catalogUpdates.update(operation, (next) => dispatchSource({ type: 'REPLACE_CATALOG_INTAKE', intake: next }, reason));
      },
      updateSettings(patch) {
        dispatchSource({ type: 'UPDATE_SETTINGS', patch }, 'settings-changed');
      },
      replaceWorkspace(nextState) {
        const normalized = normalizeWorkspace(nextState);
        catalogUpdates.replace(normalized.catalogIntake);
        dispatch({ type: 'REPLACE_WORKSPACE', state: normalized });
      },
      resetWorkspace() {
        if (workspaceStatus.backendKind === 'browser-recovery') clearState();
        const initial = createInitialState();
        catalogUpdates.replace(initial.catalogIntake);
        dispatchSource({ type: 'RESET', state: initial }, 'settings-changed');
      },
      resolveBrowserPersistenceWarning() {
        const result = saveState(state);
        setBrowserPersistence(result.ok ? { state: 'saved', failure: null } : { state: 'unsaved', failure: result });
      }
    }
  }), [activeFamily, browserPersistence, catalogUpdates, controller, dispatchSource, state, workspaceStatus]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useAppState(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error('useAppState must be used within AppStateProvider.');
  return context;
}
