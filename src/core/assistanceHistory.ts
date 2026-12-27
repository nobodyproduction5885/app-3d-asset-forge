export interface AssistanceDecision {
  schemaVersion: '1.0';
  decisionId: string;
  requestId: string;
  sourceFingerprint: string;
  workspaceSessionId: string;
  contractVersion: '1.0';
  capabilityVersion: string;
  model: { provider: string; model: string; version: string };
  outcome: 'accepted' | 'rejected' | 'reverted';
  directionId?: string;
  rating?: number;
  acceptedPatch?: Array<{ op: 'replace'; path: string; before: string | number; value: string | number }>;
  revertsDecisionId?: string;
  inputHash: string;
  decidedAt: string;
}

export interface FamilyAssistanceHistory {
  schemaVersion: '1.0';
  decisions: AssistanceDecision[];
}

const forbiddenText = /(?:\b(?:api[_ -]?key|authorization|bearer|password|secret)\b|\bsk-[a-z0-9_-]{8,}\b|<script|javascript:|```|(?:^|\s)(?:[a-z]:\\|\\\\|\/(?:users|home|etc)\/)|\b(?:function|class)\s+\w+\s*[({]|\b(?:powershell|cmd\.exe|bash|python|blender)\b)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unsafe(value: unknown): boolean {
  if (typeof value === 'string') return forbiddenText.test(value);
  if (Array.isArray(value)) return value.some(unsafe);
  return isRecord(value) && Object.values(value).some(unsafe);
}

export function assertFamilyAssistanceHistory(value: unknown): asserts value is FamilyAssistanceHistory {
  if (!isRecord(value) || value.schemaVersion !== '1.0' || !Array.isArray(value.decisions)) throw new Error('Assistance history must use schema version 1.0 with a decision list.');
  if (value.decisions.length > 10_000) throw new Error('Assistance history exceeds the bounded decision count.');
  const allowed = new Set(['schemaVersion', 'decisionId', 'requestId', 'sourceFingerprint', 'workspaceSessionId', 'contractVersion', 'capabilityVersion', 'model', 'outcome', 'directionId', 'rating', 'acceptedPatch', 'revertsDecisionId', 'inputHash', 'decidedAt']);
  const patchPaths = new Set(['/family/summary', '/styleProfile/realism', '/styleProfile/ornamentation', '/styleProfile/wear', '/styleProfile/asymmetry', '/styleProfile/groundedConstruction']);
  const accepted = new Set<string>();
  const reverted = new Set<string>();
  const ids = new Set<string>();
  for (const [index, decision] of value.decisions.entries()) {
    if (!isRecord(decision) || Object.keys(decision).some((key) => !allowed.has(key))) throw new Error(`Assistance decision ${index} has unknown fields.`);
    if (decision.schemaVersion !== '1.0' || decision.contractVersion !== '1.0' || !['accepted', 'rejected', 'reverted'].includes(String(decision.outcome))) throw new Error(`Assistance decision ${index} has an unsupported version or outcome.`);
    for (const key of ['decisionId', 'requestId', 'sourceFingerprint', 'workspaceSessionId', 'capabilityVersion', 'inputHash', 'decidedAt']) if (typeof decision[key] !== 'string' || !decision[key]) throw new Error(`Assistance decision ${index}.${key} is invalid.`);
    if (!/^decision_[a-f0-9]{32}$/.test(String(decision.decisionId)) || !/^assist_[a-f0-9]{32}$/.test(String(decision.requestId)) || !/^[a-f0-9]{64}$/.test(String(decision.sourceFingerprint)) || !/^[a-f0-9]{64}$/.test(String(decision.inputHash)) || Number.isNaN(Date.parse(String(decision.decidedAt)))) throw new Error(`Assistance decision ${index} identity or date is invalid.`);
    if (ids.has(String(decision.decisionId))) throw new Error(`Assistance decision ${index} duplicates an earlier decision ID.`);
    ids.add(String(decision.decisionId));
    const model = decision.model;
    if (!isRecord(model) || Object.keys(model).some((key) => !['provider', 'model', 'version'].includes(key)) || ['provider', 'model', 'version'].some((key) => typeof model[key] !== 'string' || !model[key] || String(model[key]).length > 80)) throw new Error(`Assistance decision ${index} model identity is invalid.`);
    if (decision.directionId !== undefined && (typeof decision.directionId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(decision.directionId))) throw new Error(`Assistance decision ${index} direction is invalid.`);
    if (decision.rating !== undefined && (typeof decision.rating !== 'number' || !Number.isInteger(decision.rating) || decision.rating < 1 || decision.rating > 5)) throw new Error(`Assistance decision ${index} rating is invalid.`);
    if (decision.acceptedPatch !== undefined) {
      if (decision.outcome !== 'accepted') throw new Error(`Assistance decision ${index} attaches a patch without an accepted outcome.`);
      if (!Array.isArray(decision.acceptedPatch) || decision.acceptedPatch.length < 1 || decision.acceptedPatch.length > 8) throw new Error(`Assistance decision ${index} patch count is invalid.`);
      for (const [patchIndex, operation] of decision.acceptedPatch.entries()) {
        if (!isRecord(operation) || Object.keys(operation).some((key) => !['op', 'path', 'before', 'value'].includes(key)) || operation.op !== 'replace' || typeof operation.path !== 'string' || !patchPaths.has(operation.path) || !['string', 'number'].includes(typeof operation.before) || !['string', 'number'].includes(typeof operation.value)) throw new Error(`Assistance decision ${index} patch ${patchIndex} is invalid.`);
      }
    }
    if (decision.outcome === 'accepted') accepted.add(String(decision.decisionId));
    if (decision.outcome === 'reverted') {
      if (typeof decision.revertsDecisionId !== 'string' || !accepted.has(decision.revertsDecisionId) || reverted.has(decision.revertsDecisionId)) throw new Error(`Assistance decision ${index} does not reference one unreverted earlier accepted decision.`);
      reverted.add(decision.revertsDecisionId);
    } else if (decision.revertsDecisionId !== undefined) throw new Error(`Assistance decision ${index} has an invalid revert reference.`);
    if (unsafe(decision)) throw new Error(`Assistance decision ${index} contains executable, secret-bearing, or machine-specific text.`);
  }
}
