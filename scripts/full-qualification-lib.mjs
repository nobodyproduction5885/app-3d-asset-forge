import { randomUUID } from 'node:crypto';

export const FULL_QUALIFICATION_SCHEMA_VERSION = 1;
export const FULL_QUALIFICATION_KIND = 'asset-forge.full-qualification';

export const FULL_QUALIFICATION_STAGES = [
  'preflight',
  'environment',
  'repository-check',
  'tauri-build',
  'driver',
  'desktop-acceptance',
  'photoshoot-checkpoints',
  'final-identity'
];

export function createFullQualificationRunId(now = new Date(), uuid = randomUUID()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `asset-forge-full-${stamp}-${uuid.replaceAll('-', '').slice(0, 12)}`;
}

export function normalizeQualificationStage(input) {
  if (!input || typeof input !== 'object') throw new Error('Qualification stage must be an object.');
  const name = String(input.name ?? '');
  if (!FULL_QUALIFICATION_STAGES.includes(name)) throw new Error(`Unknown qualification stage: ${name}`);
  const status = String(input.status ?? '');
  if (!['passed', 'failed', 'skipped', 'waiting'].includes(status)) {
    throw new Error(`Invalid qualification stage status for ${name}: ${status}`);
  }
  return {
    name,
    status,
    startedAt: input.startedAt ?? null,
    finishedAt: input.finishedAt ?? null,
    durationMs: Number.isFinite(input.durationMs) ? input.durationMs : null,
    detail: input.detail ?? null,
    output: input.output ?? null
  };
}

export function qualificationDisposition(stages, { coreOnly = false } = {}) {
  const normalized = stages.map(normalizeQualificationStage);
  const failed = normalized.find(stage => stage.status === 'failed');
  if (failed) return { result: 'failed', exitCode: 1, firstBlockingStage: failed.name };

  const waiting = normalized.find(stage => stage.status === 'waiting');
  if (waiting && !coreOnly) {
    return { result: 'waiting', exitCode: 6, firstBlockingStage: waiting.name };
  }

  const required = FULL_QUALIFICATION_STAGES.filter(name => !(coreOnly && name === 'photoshoot-checkpoints'));
  const byName = new Map(normalized.map(stage => [stage.name, stage]));
  const incomplete = required.find(name => byName.get(name)?.status !== 'passed');
  if (incomplete) return { result: 'failed', exitCode: 1, firstBlockingStage: incomplete };

  return {
    result: coreOnly ? 'core-passed' : 'passed',
    exitCode: 0,
    firstBlockingStage: null
  };
}

export function createQualificationReport({
  runId,
  source,
  app,
  cargo,
  photoshoot,
  stages,
  coreOnly = false,
  startedAt,
  finishedAt
}) {
  const normalizedStages = stages.map(normalizeQualificationStage);
  const disposition = qualificationDisposition(normalizedStages, { coreOnly });
  return {
    schemaVersion: FULL_QUALIFICATION_SCHEMA_VERSION,
    kind: FULL_QUALIFICATION_KIND,
    runId,
    mode: coreOnly ? 'core-only' : 'full',
    startedAt,
    finishedAt,
    result: disposition.result,
    exitCode: disposition.exitCode,
    firstBlockingStage: disposition.firstBlockingStage,
    source,
    app,
    cargo,
    photoshoot,
    stages: normalizedStages
  };
}

export function renderQualificationSummary(report) {
  const lines = [
    '================================================================',
    'ASSET FORGE — FULL AUTOMATED QUALIFICATION',
    '================================================================',
    `RUN_ID=${report.runId}`,
    `MODE=${report.mode}`,
    `SOURCE_HEAD=${report.source?.head ?? ''}`,
    `APP_SHA256=${report.app?.sha256 ?? ''}`,
    `CARGO_SHA256=${report.cargo?.sha256 ?? ''}`,
    ''
  ];
  for (const stage of report.stages) {
    lines.push(`${stage.name.padEnd(28, '.')} ${stage.status.toUpperCase()}`);
  }
  lines.push(
    '',
    '================================================================',
    `RESULT=${String(report.result).toUpperCase()}`,
    `EXIT_CODE=${report.exitCode}`,
    `FIRST_BLOCKING_STAGE=${report.firstBlockingStage ?? ''}`,
    '================================================================'
  );
  return lines.join('\n') + '\n';
}
