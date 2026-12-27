import { describe, expect, it } from 'vitest';
import { createFamilySpecFromDescription } from '../src/core/spec';
import {
  CLI_EXIT,
  CLI_HELP,
  CliInputError,
  classifyCliFailure,
  doctorResult,
  parseCliArgs,
  validateBuildManifestValue,
  validateFamilyValue,
  validateWorkspaceValue,
  verifyCollectionBytes
} from '../src/cli/core';

describe('Asset Forge CLI contract', () => {
  it('keeps stable exit codes and an explicit read-only phase-one help surface', () => {
    expect(CLI_EXIT).toEqual({ ok: 0, usage: 2, validation: 3, input: 4, internal: 5 });
    expect(CLI_HELP).toContain('validate-family <file.json>');
    expect(CLI_HELP).toContain('validate-build-manifest <file.json>');
    expect(CLI_HELP).toContain('validate-workspace <kind> <file.json>');
    expect(CLI_HELP).toContain('verify-collection <file.forgecollection.zip>');
    expect(CLI_HELP).toContain('Phase 1 is read/validate only');
  });

  it('parses machine-readable mode without changing positional command identity', () => {
    expect(parseCliArgs(['validate-family', 'family.json', '--json'])).toEqual({
      command: 'validate-family',
      positionals: ['family.json'],
      json: true
    });
    expect(() => parseCliArgs(['doctor', '--json', '--json'])).toThrow(/only once/);
  });

  it('distinguishes invalid JSON/read failures from unexpected internal failures', () => {
    expect(classifyCliFailure(new CliInputError('invalid JSON'))).toEqual({
      exitCode: CLI_EXIT.input,
      message: 'invalid JSON'
    });
    expect(classifyCliFailure(new Error('unexpected validator failure'))).toEqual({
      exitCode: CLI_EXIT.internal,
      message: 'unexpected validator failure'
    });
  });

  it('reports supported Node 24 runtime and rejects another major version', () => {
    expect(doctorResult('0.1.0', { node: 'v24.18.0', platform: 'win32', arch: 'x64' })).toMatchObject({
      ok: true,
      capabilities: { mutationCommands: false, collectionArchiveVerification: true }
    });
    expect(doctorResult('0.1.0', { node: 'v23.9.0', platform: 'win32', arch: 'x64' })).toMatchObject({
      ok: false,
      issues: [expect.stringMatching(/Node 24/)]
    });
  });

  it('delegates family validation to the existing JSON-Schema and domain contracts', () => {
    const spec = createFamilySpecFromDescription(
      'A deterministic utility axe family for CLI validation.',
      'single-bit-utility-axe'
    );
    expect(validateFamilyValue(spec)).toEqual({
      schemaVersion: 1,
      command: 'validate-family',
      ok: true,
      issues: []
    });

    const invalid = structuredClone(spec) as typeof spec & { future?: boolean };
    invalid.future = true;
    const rejected = validateFamilyValue(invalid);
    expect(rejected.ok).toBe(false);
    expect(rejected.issues.some((issue) => issue.source === 'json-schema')).toBe(true);
    expect(rejected.issues.some((issue) => issue.source === 'domain')).toBe(true);
  });

  it('rejects invalid collection bytes using the validation contract', async () => {
    const rejected = await verifyCollectionBytes(new Uint8Array([1, 2, 3]));
    expect(rejected).toMatchObject({
      schemaVersion: 1,
      command: 'verify-collection',
      ok: false,
      issues: [{ source: 'collection-contract', message: expect.stringMatching(/ZIP size/) }]
    });
    expect(rejected.members).toBeUndefined();
  });

  it('delegates build-manifest and workspace validation to existing contracts', () => {
    expect(validateBuildManifestValue({ schemaVersion: '9.0' })).toMatchObject({
      ok: false,
      command: 'validate-build-manifest'
    });

    expect(validateWorkspaceValue('index', {})).toMatchObject({
      ok: false,
      command: 'validate-workspace',
      kind: 'index',
      category: 'schema'
    });
  });
});
