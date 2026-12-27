import { describe, expect, it } from 'vitest';
import {
  FULL_QUALIFICATION_STAGES,
  createFullQualificationRunId,
  createQualificationReport,
  qualificationDisposition,
  renderQualificationSummary
} from '../scripts/full-qualification-lib.mjs';

function passedStages() {
  return FULL_QUALIFICATION_STAGES.map(name => ({
    name,
    status: 'passed',
    startedAt: '2026-10-06T00:00:00.000Z',
    finishedAt: '2026-10-06T00:00:01.000Z',
    durationMs: 1000
  }));
}

describe('full qualification report contract', () => {
  it('keeps the stage order explicit and stable', () => {
    expect(FULL_QUALIFICATION_STAGES).toEqual([
      'preflight',
      'environment',
      'repository-check',
      'tauri-build',
      'driver',
      'desktop-acceptance',
      'photoshoot-checkpoints',
      'final-identity'
    ]);
  });

  it('creates isolated safe run identifiers', () => {
    expect(createFullQualificationRunId(
      new Date('2026-10-06T00:00:00.000Z'),
      '11111111-1111-1111-1111-111111111111'
    )).toBe('asset-forge-full-20261006000000-111111111111');
  });

  it('passes only when every full stage passes', () => {
    expect(qualificationDisposition(passedStages())).toEqual({
      result: 'passed',
      exitCode: 0,
      firstBlockingStage: null
    });
  });

  it('supports an explicit core-only mode without pretending Photoshoot passed', () => {
    const stages = passedStages().map(stage =>
      stage.name === 'photoshoot-checkpoints' ? { ...stage, status: 'skipped' } : stage
    );
    expect(qualificationDisposition(stages, { coreOnly: true })).toEqual({
      result: 'core-passed',
      exitCode: 0,
      firstBlockingStage: null
    });
    expect(qualificationDisposition(stages)).toEqual({
      result: 'failed',
      exitCode: 1,
      firstBlockingStage: 'photoshoot-checkpoints'
    });
  });

  it('reports an unresolved Photoshoot dependency as waiting in full mode', () => {
    const stages = passedStages().map(stage =>
      stage.name === 'photoshoot-checkpoints' ? { ...stage, status: 'waiting' } : stage
    );
    expect(qualificationDisposition(stages)).toEqual({
      result: 'waiting',
      exitCode: 6,
      firstBlockingStage: 'photoshoot-checkpoints'
    });
  });

  it('preserves the first failed gate ahead of later waiting work', () => {
    const stages = passedStages().map(stage => {
      if (stage.name === 'repository-check') return { ...stage, status: 'failed' };
      if (stage.name === 'photoshoot-checkpoints') return { ...stage, status: 'waiting' };
      return stage;
    });
    expect(qualificationDisposition(stages)).toEqual({
      result: 'failed',
      exitCode: 1,
      firstBlockingStage: 'repository-check'
    });
  });

  it('renders a deterministic human-readable summary', () => {
    const report = createQualificationReport({
      runId: 'asset-forge-full-20261006000000-111111111111',
      source: { branch: 'main', head: 'a'.repeat(40) },
      app: { sha256: 'b'.repeat(64) },
      cargo: { sha256: 'c'.repeat(64) },
      photoshoot: { status: 'waiting' },
      stages: passedStages().map(stage =>
        stage.name === 'photoshoot-checkpoints' ? { ...stage, status: 'waiting' } : stage
      ),
      startedAt: '2026-10-06T00:00:00.000Z',
      finishedAt: '2026-10-06T00:01:00.000Z'
    });
    const summary = renderQualificationSummary(report);
    expect(summary).toContain('RESULT=WAITING');
    expect(summary).toContain('EXIT_CODE=6');
    expect(summary).toContain('photoshoot-checkpoints');
  });
});
