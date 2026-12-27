import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import packageJson from '../package.json';
import { MAX_COLLECTION_ARCHIVE_BYTES } from './core/collectionArchive';
import {
  CLI_EXIT,
  CLI_HELP,
  CLI_RESULT_SCHEMA_VERSION,
  CliInputError,
  classifyCliFailure,
  doctorResult,
  isWorkspaceContractKind,
  parseCliArgs,
  validateBuildManifestValue,
  validateFamilyValue,
  validateWorkspaceValue,
  verifyCollectionBytes
} from './cli/core';

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeValidationHuman(label: string, result: { ok: boolean; issues: Array<{ path?: string; message: string }> }): void {
  process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'} ${label}\n`);
  for (const issue of result.issues) {
    process.stdout.write(`  ${issue.path ? `${issue.path}: ` : ''}${issue.message}\n`);
  }
}

async function readJsonInput(filename: string): Promise<unknown> {
  const absolute = path.resolve(filename);
  let content: string;
  try {
    content = await readFile(absolute, 'utf8');
  } catch (error) {
    throw new CliInputError(`Could not read JSON input ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new CliInputError(`Invalid JSON input ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readCollectionInput(filename: string): Promise<Uint8Array> {
  const absolute = path.resolve(filename);
  let length: number;
  try {
    const entry = await stat(absolute);
    if (!entry.isFile()) throw new Error('Not a regular file.');
    length = entry.size;
  } catch (error) {
    throw new CliInputError(`Could not inspect collection archive ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (length > MAX_COLLECTION_ARCHIVE_BYTES) throw new CliInputError('Collection archive exceeds the 512 MiB input limit.');
  try {
    const bytes = await readFile(absolute);
    if (bytes.byteLength > MAX_COLLECTION_ARCHIVE_BYTES) throw new CliInputError('Collection archive exceeds the 512 MiB input limit.');
    return bytes;
  } catch (error) {
    if (error instanceof CliInputError) throw error;
    throw new CliInputError(`Could not read collection archive ${absolute}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function usage(message: string, json: boolean): never {
  if (json) {
    writeJson({
      schemaVersion: CLI_RESULT_SCHEMA_VERSION,
      command: 'usage',
      ok: false,
      error: message,
      exitCode: CLI_EXIT.usage
    });
  } else {
    process.stderr.write(`${message}\n\n${CLI_HELP}`);
  }
  process.exitCode = CLI_EXIT.usage;
  throw new Error('__CLI_HANDLED__');
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error), process.argv.includes('--json'));
  }
  const { command, positionals, json } = parsed;

  if (command === 'help' || command === '--help' || command === '-h') {
    if (positionals.length) usage('help does not accept positional arguments.', json);
    if (json) {
      writeJson({
        schemaVersion: CLI_RESULT_SCHEMA_VERSION,
        command: 'help',
        ok: true,
        usage: CLI_HELP
      });
    } else {
      process.stdout.write(CLI_HELP);
    }
    return;
  }

  if (command === 'version' || command === '--version' || command === '-v') {
    if (positionals.length) usage('version does not accept positional arguments.', json);
    if (json) {
      writeJson({
        schemaVersion: CLI_RESULT_SCHEMA_VERSION,
        command: 'version',
        ok: true,
        version: packageJson.version
      });
    } else {
      process.stdout.write(`${packageJson.version}\n`);
    }
    return;
  }

  if (command === 'doctor') {
    if (positionals.length) usage('doctor does not accept positional arguments.', json);
    const result = doctorResult(packageJson.version, {
      node: process.version,
      platform: process.platform,
      arch: process.arch
    });
    if (json) writeJson(result);
    else {
      process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'} Asset Forge CLI doctor\n`);
      process.stdout.write(`  version: ${result.version}\n  node: ${result.runtime.node}\n  platform: ${result.runtime.platform}/${result.runtime.arch}\n`);
      for (const issue of result.issues) process.stdout.write(`  ${issue}\n`);
    }
    if (!result.ok) process.exitCode = CLI_EXIT.validation;
    return;
  }

  if (command === 'validate-family' || command === 'validate-build-manifest') {
    if (positionals.length !== 1) usage(`${command} requires exactly one JSON file.`, json);
    const value = await readJsonInput(positionals[0]!);
    const result = command === 'validate-family'
      ? validateFamilyValue(value)
      : validateBuildManifestValue(value);
    if (json) writeJson({ ...result, input: path.resolve(positionals[0]!) });
    else writeValidationHuman(path.resolve(positionals[0]!), result);
    if (!result.ok) process.exitCode = CLI_EXIT.validation;
    return;
  }

  if (command === 'validate-workspace') {
    if (positionals.length !== 2) usage('validate-workspace requires <kind> <file.json>.', json);
    const [kind, filename] = positionals;
    if (!kind || !isWorkspaceContractKind(kind)) usage(`Unknown workspace contract kind: ${kind ?? ''}.`, json);
    const result = validateWorkspaceValue(kind, await readJsonInput(filename!));
    if (json) writeJson({ ...result, input: path.resolve(filename!) });
    else writeValidationHuman(`${kind} ${path.resolve(filename!)}`, result);
    if (!result.ok) process.exitCode = CLI_EXIT.validation;
    return;
  }

  if (command === 'verify-collection') {
    if (positionals.length !== 1) usage('verify-collection requires exactly one .forgecollection.zip file.', json);
    const filename = path.resolve(positionals[0]!);
    const result = await verifyCollectionBytes(await readCollectionInput(filename));
    if (json) writeJson({ ...result, input: filename });
    else {
      writeValidationHuman(filename, result);
      if (result.ok) {
        process.stdout.write(`  collection: ${result.collectionId}\n  delivery: ${result.deliveryId}\n  members: ${result.memberCount}\n  preview: ${result.previewScope}\n`);
        for (const member of result.members ?? []) {
          process.stdout.write(`  ${member.memberId}: ${member.targetProfile} / ${member.quality} (engine=${member.engineAcceptance}, art=${member.humanApproval})\n`);
        }
      }
    }
    if (!result.ok) process.exitCode = CLI_EXIT.validation;
    return;
  }

  usage(`Unknown command: ${command}.`, json);
}

main().catch((error: unknown) => {
  if (error instanceof Error && error.message === '__CLI_HANDLED__') return;
  const { message, exitCode } = classifyCliFailure(error);
  const json = process.argv.includes('--json');
  if (json) {
    writeJson({
      schemaVersion: CLI_RESULT_SCHEMA_VERSION,
      command: 'error',
      ok: false,
      error: message,
      exitCode
    });
  } else {
    process.stderr.write(`${message}\n`);
  }
  process.exitCode = exitCode;
});
