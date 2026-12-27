import familySpecSchema from '../../schemas/asset-family-spec-v1.schema.json';
import capabilities from '../data/generator-capabilities-v3.json';
import type { AssetFamilySpec } from '../types';
import { generateCandidates } from './candidates';
import { sha256Hex, stableStringify } from './hash';
import { getHandheldGrammar } from './handheldGrammar';
import { assertFamilySpecJsonSchema } from './jsonSchemaContracts';
import { assertAssetFamilySpec } from './schema';
import type { AssistanceDecision } from './assistanceHistory';
export type { AssistanceDecision, FamilyAssistanceHistory } from './assistanceHistory';

export const MODEL_ASSISTANCE_CONTRACT_VERSION = '1.0' as const;
export const MODEL_ASSISTANCE_LIMITS = {
  descriptionCharacters: 2_000,
  serializedRequestBytes: 96_000,
  serializedResponseBytes: 384_000,
  directions: 6,
  patches: 8,
  repairAttempts: 1,
  timeoutMs: 20_000
} as const;

export interface AuthoringAssumptions {
  templateId: 'single-bit-utility-axe';
  summary: string;
  targetProfile: string;
  targetQuality: AssetFamilySpec['targets'][number]['quality'];
  directionCount: number;
  lockedDnaPaths: string[];
}

export interface ModelAssistanceRequest {
  contractVersion: typeof MODEL_ASSISTANCE_CONTRACT_VERSION;
  kind: 'asset-family-directions';
  requestId: string;
  requestedAt: string;
  workspaceSessionId: string;
  sourceFingerprint: string;
  lockFingerprint: string;
  instructions: string;
  assumptions: AuthoringAssumptions;
  context: {
    assetFamilySpecSchema: unknown;
    taxonomy: { kind: string; form: string; archetype: string; familyBoundary: string };
    capability: unknown;
    grammar: { id: string; version: string; directionIds: string[] };
    profiles: { target: string; quality: string; validation: string };
    preferences: { scopeOrder: readonly ['current-instruction', 'family', 'project', 'user', 'default']; selected: string[] };
    acceptedExamples: [];
    rejectedExamples: [];
  };
  draft: AssetFamilySpec;
  limits: typeof MODEL_ASSISTANCE_LIMITS;
}

export interface AssistedDirection {
  directionId: string;
  label: string;
  rationale: string;
  spec: AssetFamilySpec;
}

export interface SanitizedModelIdentity {
  provider: string;
  model: string;
  version: string;
}

export interface ModelAssistanceResult {
  contractVersion: typeof MODEL_ASSISTANCE_CONTRACT_VERSION;
  kind: 'asset-family-directions-result';
  requestId: string;
  workspaceSessionId: string;
  sourceFingerprint: string;
  lockFingerprint: string;
  completedAt: string;
  model: SanitizedModelIdentity;
  directions: AssistedDirection[];
}

export type RefinementPath =
  | '/family/summary'
  | '/styleProfile/realism'
  | '/styleProfile/ornamentation'
  | '/styleProfile/wear'
  | '/styleProfile/asymmetry'
  | '/styleProfile/groundedConstruction';

export interface AssistedPatchOperation {
  op: 'replace';
  path: RefinementPath;
  before: string | number;
  value: string | number;
}

export interface AssistedRefinementPatch {
  contractVersion: typeof MODEL_ASSISTANCE_CONTRACT_VERSION;
  kind: 'asset-family-refinement';
  requestId: string;
  workspaceSessionId: string;
  sourceFingerprint: string;
  lockFingerprint: string;
  operations: AssistedPatchOperation[];
}

export interface ModelAssistanceProvider {
  readonly identity: SanitizedModelIdentity;
  generate(request: Readonly<ModelAssistanceRequest>, signal: AbortSignal): Promise<unknown>;
  repair?(request: Readonly<ModelAssistanceRequest>, issues: readonly string[], signal: AbortSignal): Promise<unknown>;
}

export class ModelAssistanceError extends Error {
  constructor(readonly code: 'invalid-request' | 'invalid-response' | 'stale' | 'cancelled' | 'timeout' | 'offline', message: string, readonly issues: string[] = []) {
    super(message);
    this.name = 'ModelAssistanceError';
  }
}

const forbiddenText = /(?:\b(?:api[_ -]?key|authorization|bearer|password|secret)\b|\bsk-[a-z0-9_-]{8,}\b|<script|javascript:|```|(?:^|\s)(?:[a-z]:\\|\\\\|\/(?:users|home|etc)\/)|\b(?:function|class)\s+\w+\s*[({]|\b(?:powershell|cmd\.exe|bash|python|blender)\b)/i;
const credentialLeak = /(?:\bsk-(?:proj|live|test)-[a-z0-9_-]{8,}\b|\bgh[pousr]_[a-z0-9]{12,}\b|\bxox[baprs]-[a-z0-9-]{12,}\b|\bbearer\s*:?[ \t]*[a-z0-9._~-]{8,}\b|\b(?:api[_ -]?key|authorization|password|access[_ -]?token|secret[_ -]?key)\b\s*(?:[:=]|\bis\b)\s*[^\s,;]{4,}|\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*[^\s,;]{4,})/i;
const machinePathLeak = /(?:^|[\s"'(])(?:[a-z]:[\\/]|\\\\[^\s\\]+\\[^\s\\]+|\/(?:users|home|etc|var|tmp)\/)[^\s"')]+/i;
const allowedResultKeys = ['contractVersion', 'kind', 'requestId', 'workspaceSessionId', 'sourceFingerprint', 'lockFingerprint', 'completedAt', 'model', 'directions'];
const allowedDirectionKeys = ['directionId', 'label', 'rationale', 'spec'];
const allowedModelKeys = ['provider', 'model', 'version'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(record: Record<string, unknown>, allowed: string[], path: string, issues: string[]): void {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) issues.push(`${path}.${key}: unknown property is not allowed.`);
}

function collectUnsafeText(value: unknown, path: string, issues: string[]): void {
  if (typeof value === 'string') {
    if (forbiddenText.test(value)) issues.push(`${path}: executable, secret-bearing, or machine-specific text is not allowed.`);
    return;
  }
  if (Array.isArray(value)) value.forEach((item, index) => collectUnsafeText(item, `${path}[${index}]`, issues));
  else if (isRecord(value)) Object.entries(value).forEach(([key, item]) => collectUnsafeText(item, `${path}.${key}`, issues));
}

function collectProviderRequestLeakage(value: unknown, path: string, issues: string[]): void {
  if (typeof value === 'string') {
    if (credentialLeak.test(value)) issues.push(`${path}: credential-shaped text cannot enter a provider request.`);
    if (machinePathLeak.test(value)) issues.push(`${path}: machine-specific path cannot enter a provider request.`);
    return;
  }
  if (Array.isArray(value)) value.forEach((item, index) => collectProviderRequestLeakage(item, `${path}[${index}]`, issues));
  else if (isRecord(value)) Object.entries(value).forEach(([key, item]) => collectProviderRequestLeakage(item, `${path}.${key}`, issues));
}

export function assertProviderRequestSafe(request: Pick<ModelAssistanceRequest, 'instructions' | 'assumptions' | 'draft'>): void {
  const issues: string[] = [];
  collectProviderRequestLeakage({ instructions: request.instructions, assumptions: request.assumptions, draft: request.draft }, '$', issues);
  if (issues.length) throw new ModelAssistanceError('invalid-request', 'Credential or machine-path leakage was rejected before provider invocation.', issues);
}

function boundedText(value: unknown, path: string, max: number, issues: string[]): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    issues.push(`${path}: must be a non-empty string no longer than ${max} characters.`);
    return false;
  }
  return true;
}

function sanitizedIdentity(value: unknown, issues: string[]): SanitizedModelIdentity | undefined {
  if (!isRecord(value)) {
    issues.push('$.model: must be an object.');
    return undefined;
  }
  exactKeys(value, allowedModelKeys, '$.model', issues);
  const fields = ['provider', 'model', 'version'] as const;
  if (!fields.every((key) => boundedText(value[key], `$.model.${key}`, 80, issues))) return undefined;
  const identity = { provider: value.provider as string, model: value.model as string, version: value.version as string };
  collectUnsafeText(identity, '$.model', issues);
  return identity;
}

export function assumptionsFromDraft(draft: AssetFamilySpec): AuthoringAssumptions {
  const target = draft.targets.find((entry) => entry.enabled) ?? draft.targets[0];
  return {
    templateId: 'single-bit-utility-axe',
    summary: draft.family.summary,
    targetProfile: target?.profile ?? 'unity-hdrp-realtime',
    targetQuality: target?.quality ?? 'prototype-ready',
    directionCount: Math.min(MODEL_ASSISTANCE_LIMITS.directions, getHandheldGrammar('axe')?.directions.length ?? 0),
    lockedDnaPaths: draft.family.familyDna.lockedProperties.map((property) => `/family/familyDna/${property}`)
  };
}

function lockedDnaPathsFromSpec(spec: AssetFamilySpec): string[] {
  return [...spec.family.familyDna.lockedProperties].sort().map((property) => `/family/familyDna/${property}`);
}

export async function deriveCurrentLockFingerprint(spec: AssetFamilySpec): Promise<string> {
  return sha256Hex(stableStringify({ lockedDnaPaths: lockedDnaPathsFromSpec(spec), familyDna: spec.family.familyDna }));
}

export function applyAuthoringAssumptions(draft: AssetFamilySpec, assumptions: AuthoringAssumptions): AssetFamilySpec {
  if (assumptions.templateId !== 'single-bit-utility-axe') throw new ModelAssistanceError('invalid-request', 'This slice supports only the registered single-bit utility axe template.');
  if (!Number.isInteger(assumptions.directionCount) || assumptions.directionCount < 2 || assumptions.directionCount > MODEL_ASSISTANCE_LIMITS.directions) throw new ModelAssistanceError('invalid-request', 'Direction count must be between 2 and 6.');
  if (!assumptions.summary.trim() || assumptions.summary.length > MODEL_ASSISTANCE_LIMITS.descriptionCharacters) throw new ModelAssistanceError('invalid-request', 'The summary is empty or exceeds the bounded description size.');
  const next = structuredClone(draft);
  if (stableStringify([...assumptions.lockedDnaPaths].sort()) !== stableStringify(lockedDnaPathsFromSpec(next))) throw new ModelAssistanceError('invalid-request', 'Reviewed lock paths do not match the current family DNA lock state. Deliberate lock changes require a fresh request.');
  const summary = assumptions.summary.trim();
  const targets = [{ profile: assumptions.targetProfile, quality: assumptions.targetQuality, enabled: true }];
  const changed = next.family.summary !== summary || next.generation.directionCandidateCount !== assumptions.directionCount || stableStringify(next.targets) !== stableStringify(targets);
  next.family.summary = summary;
  next.generation.directionCandidateCount = assumptions.directionCount;
  next.targets = targets;
  if (changed) next.updatedAt = new Date().toISOString();
  assertAssetFamilySpec(next);
  assertFamilySpecJsonSchema(next);
  return next;
}

export async function buildModelAssistanceRequest(input: { description: string; draft: AssetFamilySpec; assumptions: AuthoringAssumptions; workspaceSessionId: string; requestedAt?: string }): Promise<ModelAssistanceRequest> {
  const instructions = input.description.trim();
  if (!instructions || instructions.length > MODEL_ASSISTANCE_LIMITS.descriptionCharacters) throw new ModelAssistanceError('invalid-request', 'Description is empty or exceeds the 2,000-character request limit.');
  const draft = applyAuthoringAssumptions(input.draft, input.assumptions);
  if (draft.projectBindings.length) throw new ModelAssistanceError('invalid-request', 'Model-assistance context cannot include project bindings.');
  const grammar = getHandheldGrammar('axe');
  if (!grammar) throw new ModelAssistanceError('invalid-request', 'The registered axe grammar is unavailable.');
  const capability = capabilities.capabilities.find((entry) => entry.templateId === 'single-bit-utility-axe');
  if (!capability) throw new ModelAssistanceError('invalid-request', 'The registered axe capability is unavailable.');
  const sourceFingerprint = await sha256Hex(stableStringify(draft));
  const lockFingerprint = await deriveCurrentLockFingerprint(draft);
  const requestedAt = input.requestedAt ?? new Date().toISOString();
  const requestId = `assist_${(await sha256Hex(stableStringify({ requestedAt, workspaceSessionId: input.workspaceSessionId, sourceFingerprint, instructions }))).slice(0, 32)}`;
  const request: ModelAssistanceRequest = {
    contractVersion: MODEL_ASSISTANCE_CONTRACT_VERSION,
    kind: 'asset-family-directions', requestId, requestedAt,
    workspaceSessionId: input.workspaceSessionId, sourceFingerprint, lockFingerprint,
    instructions, assumptions: structuredClone(input.assumptions),
    context: {
      assetFamilySpecSchema: structuredClone(familySpecSchema),
      taxonomy: { ...draft.family.classification, familyBoundary: grammar.familyBoundary },
      capability: structuredClone(capability),
      grammar: { id: grammar.grammarId, version: grammar.grammarVersion, directionIds: grammar.directions.map((direction) => direction.id) },
      profiles: { target: input.assumptions.targetProfile, quality: input.assumptions.targetQuality, validation: draft.validationProfile },
      preferences: { scopeOrder: ['current-instruction', 'family', 'project', 'user', 'default'], selected: ['current instruction', 'locked family DNA', 'project-neutral taxonomy'] },
      acceptedExamples: [], rejectedExamples: []
    },
    draft, limits: MODEL_ASSISTANCE_LIMITS
  };
  const bytes = new TextEncoder().encode(JSON.stringify(request)).byteLength;
  if (bytes > MODEL_ASSISTANCE_LIMITS.serializedRequestBytes) throw new ModelAssistanceError('invalid-request', 'Bounded assistance request is too large.');
  assertProviderRequestSafe(request);
  return request;
}

export function validateModelAssistanceResult(request: ModelAssistanceRequest, value: unknown): ModelAssistanceResult {
  const issues: string[] = [];
  if (!isRecord(value)) throw new ModelAssistanceError('invalid-response', 'Provider result must be an object.', ['$: must be an object.']);
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MODEL_ASSISTANCE_LIMITS.serializedResponseBytes) issues.push('$: response exceeds the byte limit.');
  exactKeys(value, allowedResultKeys, '$', issues);
  if (value.contractVersion !== MODEL_ASSISTANCE_CONTRACT_VERSION) issues.push('$.contractVersion: unsupported contract version.');
  if (value.kind !== 'asset-family-directions-result') issues.push('$.kind: unexpected result kind.');
  for (const key of ['requestId', 'workspaceSessionId', 'sourceFingerprint', 'lockFingerprint'] as const) if (value[key] !== request[key]) issues.push(`$.${key}: does not match the request identity.`);
  boundedText(value.completedAt, '$.completedAt', 40, issues);
  if (typeof value.completedAt === 'string' && Number.isNaN(Date.parse(value.completedAt))) issues.push('$.completedAt: must be a valid date-time.');
  const model = sanitizedIdentity(value.model, issues);
  if (!Array.isArray(value.directions) || value.directions.length < 2 || value.directions.length > request.assumptions.directionCount) issues.push(`$.directions: must contain 2-${request.assumptions.directionCount} directions.`);
  const grammar = getHandheldGrammar('axe')!;
  const allowedDirectionIds = new Set(grammar.directions.map((direction) => direction.id));
  const seen = new Set<string>();
  const directions: AssistedDirection[] = [];
  if (Array.isArray(value.directions)) value.directions.forEach((raw, index) => {
    const path = `$.directions[${index}]`;
    if (!isRecord(raw)) { issues.push(`${path}: must be an object.`); return; }
    exactKeys(raw, allowedDirectionKeys, path, issues);
    if (!boundedText(raw.directionId, `${path}.directionId`, 64, issues)) return;
    if (!allowedDirectionIds.has(raw.directionId)) issues.push(`${path}.directionId: is not registered in the six-direction axe grammar.`);
    if (seen.has(raw.directionId)) issues.push(`${path}.directionId: duplicate direction.`);
    seen.add(raw.directionId);
    boundedText(raw.label, `${path}.label`, 100, issues);
    boundedText(raw.rationale, `${path}.rationale`, 500, issues);
    try {
      assertAssetFamilySpec(raw.spec);
      assertFamilySpecJsonSchema(raw.spec);
      const spec = raw.spec as AssetFamilySpec;
      if (spec.family.classification.archetype !== 'axe' || spec.family.classification.form !== 'handheld' || spec.family.familySlug !== request.draft.family.familySlug) issues.push(`${path}.spec: taxonomy escaped the requested axe family.`);
      if (stableStringify(spec.family.familyDna) !== stableStringify(request.draft.family.familyDna)) issues.push(`${path}.spec.family.familyDna: locked family DNA changed.`);
      if (spec.projectBindings.length) issues.push(`${path}.spec.projectBindings: project-specific bindings are not allowed in generated directions.`);
      if (stableStringify(spec) !== stableStringify(request.draft)) issues.push(`${path}.spec: source differs from the reviewed assumptions; use a reviewed refinement patch instead.`);
      directions.push({ directionId: raw.directionId, label: String(raw.label), rationale: String(raw.rationale), spec: structuredClone(spec) });
    } catch (error) {
      issues.push(`${path}.spec: ${error instanceof Error ? error.message : 'invalid AssetFamilySpec.'}`);
    }
  });
  collectUnsafeText(value, '$', issues);
  if (issues.length || !model) throw new ModelAssistanceError('invalid-response', 'Provider output was rejected before application-state mutation.', issues);
  return { ...(value as unknown as ModelAssistanceResult), model, directions };
}

export function createLocalGrammarResult(request: ModelAssistanceRequest): ModelAssistanceResult {
  const grammar = getHandheldGrammar('axe')!;
  return {
    contractVersion: MODEL_ASSISTANCE_CONTRACT_VERSION,
    kind: 'asset-family-directions-result', requestId: request.requestId,
    workspaceSessionId: request.workspaceSessionId, sourceFingerprint: request.sourceFingerprint,
    lockFingerprint: request.lockFingerprint, completedAt: new Date().toISOString(),
    model: { provider: 'asset-forge-local', model: 'registered-handheld-grammar', version: grammar.grammarVersion },
    directions: grammar.directions.slice(0, request.assumptions.directionCount).map((direction) => ({ directionId: direction.id, label: direction.name, rationale: direction.description, spec: structuredClone(request.draft) }))
  };
}

export class LocalGrammarAssistanceProvider implements ModelAssistanceProvider {
  readonly identity = { provider: 'asset-forge-local', model: 'registered-handheld-grammar', version: '2.0.0' };
  async generate(request: Readonly<ModelAssistanceRequest>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    return createLocalGrammarResult(request as ModelAssistanceRequest);
  }
}

export class AssistanceRequestCoordinator {
  private sequence = 0;
  private controller?: AbortController;
  cancel(): void { this.sequence += 1; this.controller?.abort(); }
  async run(provider: ModelAssistanceProvider, request: ModelAssistanceRequest, timeoutMs: number = MODEL_ASSISTANCE_LIMITS.timeoutMs): Promise<ModelAssistanceResult> {
    this.cancel();
    assertProviderRequestSafe(request);
    const sequence = this.sequence;
    const controller = new AbortController();
    this.controller = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new ModelAssistanceError('timeout', `Assistance request timed out after ${timeoutMs} ms.`)); }, timeoutMs); });
      const operation = (async () => {
        const raw = await provider.generate(request, controller.signal);
        try {
          return validateModelAssistanceResult(request, raw);
        } catch (error) {
          if (!(error instanceof ModelAssistanceError) || error.code !== 'invalid-response' || !provider.repair || MODEL_ASSISTANCE_LIMITS.repairAttempts < 1) throw error;
          const repaired = await provider.repair(request, error.issues.slice(0, 32), controller.signal);
          return validateModelAssistanceResult(request, repaired);
        }
      })();
      const validated = await Promise.race([operation, timeout]);
      if (sequence !== this.sequence) throw new ModelAssistanceError('stale', 'A superseded assistance response was ignored.');
      if (controller.signal.aborted) throw new ModelAssistanceError('cancelled', 'Assistance request was cancelled.');
      return validated;
    } catch (error) {
      if (error instanceof ModelAssistanceError) throw error;
      if (controller.signal.aborted) throw new ModelAssistanceError('cancelled', 'Assistance request was cancelled.');
      throw new ModelAssistanceError('offline', error instanceof Error ? error.message : 'Assistance provider is unavailable.');
    } finally {
      if (timer) clearTimeout(timer);
      if (this.controller === controller) this.controller = undefined;
    }
  }
}

const refinementPaths = new Set<RefinementPath>(['/family/summary', '/styleProfile/realism', '/styleProfile/ornamentation', '/styleProfile/wear', '/styleProfile/asymmetry', '/styleProfile/groundedConstruction']);

function readPatchValue(spec: AssetFamilySpec, path: RefinementPath): string | number {
  if (path === '/family/summary') return spec.family.summary;
  const key = path.slice('/styleProfile/'.length) as 'realism' | 'ornamentation' | 'wear' | 'asymmetry' | 'groundedConstruction';
  return spec.styleProfile[key];
}

export async function createRefinementPatch(request: ModelAssistanceRequest, spec: AssetFamilySpec, operations: Array<Omit<AssistedPatchOperation, 'op' | 'before'>>): Promise<AssistedRefinementPatch> {
  if (operations.length < 1 || operations.length > MODEL_ASSISTANCE_LIMITS.patches) throw new ModelAssistanceError('invalid-response', 'Refinement patch count is outside the bounded limit.');
  return {
    contractVersion: MODEL_ASSISTANCE_CONTRACT_VERSION, kind: 'asset-family-refinement', requestId: request.requestId,
    workspaceSessionId: request.workspaceSessionId, sourceFingerprint: await sha256Hex(stableStringify(spec)), lockFingerprint: await deriveCurrentLockFingerprint(spec),
    operations: operations.map(({ path, value }) => ({ op: 'replace', path, before: readPatchValue(spec, path), value }))
  };
}

export async function assertAssistanceCurrent(request: ModelAssistanceRequest, currentSpec: AssetFamilySpec, workspaceSessionId: string): Promise<void> {
  if (request.workspaceSessionId !== workspaceSessionId) throw new ModelAssistanceError('stale', 'Workspace/session changed after the assistance request.');
  if (request.lockFingerprint !== await deriveCurrentLockFingerprint(currentSpec)) throw new ModelAssistanceError('stale', 'Family DNA lock state changed after the assistance request.');
  if (request.sourceFingerprint !== await sha256Hex(stableStringify(currentSpec))) throw new ModelAssistanceError('stale', 'Source specification changed after the assistance request.');
}

export async function applyRefinementPatch(input: { request: ModelAssistanceRequest; currentSpec: AssetFamilySpec; patch: AssistedRefinementPatch; workspaceSessionId: string }): Promise<AssetFamilySpec> {
  const { request, currentSpec, patch } = input;
  const patchIssues: string[] = [];
  if (!isRecord(patch)) throw new ModelAssistanceError('invalid-response', 'Refinement patch must be an object.');
  exactKeys(patch, ['contractVersion', 'kind', 'requestId', 'workspaceSessionId', 'sourceFingerprint', 'lockFingerprint', 'operations'], '$', patchIssues);
  if (Array.isArray(patch.operations)) patch.operations.forEach((operation, index) => {
    if (!isRecord(operation)) patchIssues.push(`$.operations[${index}]: must be an object.`);
    else exactKeys(operation, ['op', 'path', 'before', 'value'], `$.operations[${index}]`, patchIssues);
  });
  collectUnsafeText(patch, '$', patchIssues);
  if (patchIssues.length) throw new ModelAssistanceError('invalid-response', 'Refinement patch failed strict validation.', patchIssues);
  if (patch.contractVersion !== MODEL_ASSISTANCE_CONTRACT_VERSION || patch.kind !== 'asset-family-refinement') throw new ModelAssistanceError('invalid-response', 'Unsupported refinement contract.');
  if (request.workspaceSessionId !== input.workspaceSessionId) throw new ModelAssistanceError('stale', 'Workspace/session changed after the assistance request.');
  const currentLockFingerprint = await deriveCurrentLockFingerprint(currentSpec);
  if (request.lockFingerprint !== currentLockFingerprint) throw new ModelAssistanceError('stale', 'Family DNA lock state changed after the assistance request.');
  if (patch.requestId !== request.requestId || patch.workspaceSessionId !== input.workspaceSessionId || patch.workspaceSessionId !== request.workspaceSessionId) throw new ModelAssistanceError('stale', 'Refinement workspace or request identity is stale.');
  if (patch.lockFingerprint !== currentLockFingerprint || patch.lockFingerprint !== request.lockFingerprint) throw new ModelAssistanceError('stale', 'Family DNA lock state changed after the request.');
  if (patch.sourceFingerprint !== await sha256Hex(stableStringify(currentSpec))) throw new ModelAssistanceError('stale', 'Source specification changed after the refinement was computed.');
  if (!Array.isArray(patch.operations) || patch.operations.length < 1 || patch.operations.length > MODEL_ASSISTANCE_LIMITS.patches) throw new ModelAssistanceError('invalid-response', 'Refinement patch count is outside the bounded limit.');
  const next = structuredClone(currentSpec);
  const seen = new Set<string>();
  for (const operation of patch.operations) {
    if (operation.op !== 'replace' || !refinementPaths.has(operation.path) || seen.has(operation.path)) throw new ModelAssistanceError('invalid-response', `Refinement path ${operation.path} is not allowlisted or is duplicated.`);
    seen.add(operation.path);
    if (stableStringify(readPatchValue(currentSpec, operation.path)) !== stableStringify(operation.before)) throw new ModelAssistanceError('stale', `Refinement conflict at ${operation.path}.`);
    if (operation.path === '/family/summary') {
      if (typeof operation.value !== 'string' || !operation.value.trim() || operation.value.length > MODEL_ASSISTANCE_LIMITS.descriptionCharacters) throw new ModelAssistanceError('invalid-response', 'Refined summary is invalid.');
      next.family.summary = operation.value.trim();
    } else {
      if (typeof operation.value !== 'number' || !Number.isFinite(operation.value) || operation.value < 0 || operation.value > 1) throw new ModelAssistanceError('invalid-response', `${operation.path} must be between 0 and 1.`);
      const key = operation.path.slice('/styleProfile/'.length) as 'realism' | 'ornamentation' | 'wear' | 'asymmetry' | 'groundedConstruction';
      next.styleProfile[key] = operation.value;
    }
  }
  next.updatedAt = new Date().toISOString();
  assertAssetFamilySpec(next);
  assertFamilySpecJsonSchema(next);
  return next;
}

export async function recordAssistanceDecision(input: { request: ModelAssistanceRequest; result: ModelAssistanceResult; outcome: AssistanceDecision['outcome']; directionId?: string; rating?: number; patch?: AssistedRefinementPatch; revertsDecisionId?: string; decidedAt?: string }): Promise<AssistanceDecision> {
  const identityIssues: string[] = [];
  const model = sanitizedIdentity(input.result.model, identityIssues);
  if (!model || identityIssues.length) throw new ModelAssistanceError('invalid-response', 'Model identity could not be sanitized.', identityIssues);
  const decidedAt = input.decidedAt ?? new Date().toISOString();
  if (input.rating !== undefined && (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5)) throw new ModelAssistanceError('invalid-request', 'A user rating must be an integer from 1 to 5.');
  if (input.outcome === 'reverted' && !input.revertsDecisionId) throw new ModelAssistanceError('invalid-request', 'A revert must identify the accepted assistance decision it reverses.');
  if (input.outcome !== 'reverted' && input.revertsDecisionId) throw new ModelAssistanceError('invalid-request', 'Only a revert can reference an earlier decision.');
  const inputHash = await sha256Hex(stableStringify({ request: input.request, resultIdentity: { requestId: input.result.requestId, sourceFingerprint: input.result.sourceFingerprint }, directionId: input.directionId, patch: input.patch?.operations, revertsDecisionId: input.revertsDecisionId }));
  return {
    schemaVersion: '1.0', decisionId: `decision_${(await sha256Hex(`${input.request.requestId}:${decidedAt}:${input.outcome}:${input.directionId ?? ''}:${inputHash}`)).slice(0, 32)}`,
    requestId: input.request.requestId, sourceFingerprint: input.request.sourceFingerprint, workspaceSessionId: input.request.workspaceSessionId,
    contractVersion: MODEL_ASSISTANCE_CONTRACT_VERSION, capabilityVersion: String(capabilities.schemaVersion), model,
    outcome: input.outcome, ...(input.directionId ? { directionId: input.directionId } : {}),
    ...(input.rating === undefined ? {} : { rating: input.rating }),
    ...(input.patch ? { acceptedPatch: structuredClone(input.patch.operations) } : {}),
    ...(input.revertsDecisionId ? { revertsDecisionId: input.revertsDecisionId } : {}), inputHash, decidedAt
  };
}

export async function acceptRefinementChange(input: { request: ModelAssistanceRequest; result: ModelAssistanceResult; currentSpec: AssetFamilySpec; patch: AssistedRefinementPatch; workspaceSessionId: string; directionId?: string; decidedAt?: string }): Promise<{ spec: AssetFamilySpec; decision: AssistanceDecision }> {
  const spec = await applyRefinementPatch(input);
  const decision = await recordAssistanceDecision({ request: input.request, result: input.result, outcome: 'accepted', directionId: input.directionId, patch: input.patch, decidedAt: input.decidedAt });
  return { spec, decision };
}

export async function revertAssistedChange(currentSpec: AssetFamilySpec, decision: AssistanceDecision): Promise<AssetFamilySpec> {
  if (decision.outcome !== 'accepted' || !decision.acceptedPatch?.length) return structuredClone(currentSpec);
  const next = structuredClone(currentSpec);
  for (const operation of decision.acceptedPatch) {
    const path = operation.path as RefinementPath;
    if (!refinementPaths.has(path)) throw new ModelAssistanceError('invalid-response', `Assisted change path ${operation.path} is not revertible.`);
    if (stableStringify(readPatchValue(next, path)) !== stableStringify(operation.value)) throw new ModelAssistanceError('stale', `Assisted change cannot be reverted because ${operation.path} has a newer conflicting value.`);
    if (path === '/family/summary') next.family.summary = String(operation.before);
    else {
      const key = path.slice('/styleProfile/'.length) as 'realism' | 'ornamentation' | 'wear' | 'asymmetry' | 'groundedConstruction';
      next.styleProfile[key] = Number(operation.before);
    }
  }
  next.updatedAt = new Date().toISOString();
  assertAssetFamilySpec(next);
  assertFamilySpecJsonSchema(next);
  return next;
}

export function activeAssistedChanges(decisions: AssistanceDecision[]): AssistanceDecision[] {
  const reverted = new Set(decisions.filter((decision) => decision.outcome === 'reverted').map((decision) => decision.revertsDecisionId));
  return decisions.filter((decision) => decision.outcome === 'accepted' && Boolean(decision.acceptedPatch?.length) && !reverted.has(decision.decisionId));
}

export function latestAcceptedDirectionId(decisions: AssistanceDecision[]): string | undefined {
  const reverted = new Set(decisions.filter((decision) => decision.outcome === 'reverted').map((decision) => decision.revertsDecisionId));
  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const decision = decisions[index]!;
    if (decision.outcome !== 'accepted' || reverted.has(decision.decisionId)) continue;
    if (decision.directionId && !decision.acceptedPatch) return decision.directionId;
  }
  return undefined;
}

export function candidatesForAssistedDirection(spec: AssetFamilySpec, directionId: string, rating?: number) {
  if (rating !== undefined && (!Number.isInteger(rating) || rating < 1 || rating > 5)) throw new ModelAssistanceError('invalid-request', 'A selected candidate rating must be an integer from 1 to 5.');
  const candidates = generateCandidates(spec, 1, Math.min(MODEL_ASSISTANCE_LIMITS.directions, getHandheldGrammar('axe')!.directions.length));
  const selected = candidates.find((candidate) => candidate.grammar?.directionId === directionId);
  if (!selected) throw new ModelAssistanceError('invalid-response', `Direction ${directionId} is not available from the registered grammar.`);
  return candidates.map((candidate) => ({ ...candidate, selected: candidate.id === selected.id, ...(candidate.id === selected.id && rating !== undefined ? { rating } : {}) }));
}
