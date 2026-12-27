import { validateAssetFamilySpec } from '../core/schema';
import { verifyCollectionArchive } from '../core/collectionArchive';
import {
  validateBuildManifestJsonSchema,
  validateFamilySpecJsonSchema
} from '../core/jsonSchemaContracts';
import {
  type ContractValidationResult,
  validateNativeBuildBinding,
  validateNativeCacheEntry,
  validateNativeCacheKey,
  validateNativeCommandResult,
  validateNativeRevisionRecord,
  validateNativeRevisionRefs,
  validateNativeSourceInventory,
  validateNativeTransactionJournal,
  validateNativeWorkspaceIndex,
  validatePortableWorkspaceManifest
} from '../workspace/contracts';

export const CLI_RESULT_SCHEMA_VERSION = 1 as const;

export const CLI_EXIT = {
  ok: 0,
  usage: 2,
  validation: 3,
  input: 4,
  internal: 5
} as const;

export class CliInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliInputError';
  }
}

export function classifyCliFailure(error: unknown): {
  exitCode: typeof CLI_EXIT.input | typeof CLI_EXIT.internal;
  message: string;
} {
  return {
    exitCode: error instanceof CliInputError ? CLI_EXIT.input : CLI_EXIT.internal,
    message: error instanceof Error ? error.message : String(error)
  };
}

export const WORKSPACE_CONTRACT_KINDS = [
  'index',
  'inventory',
  'revision',
  'refs',
  'cache-key',
  'cache-entry',
  'build-binding',
  'journal',
  'portable-manifest',
  'command-result'
] as const;

export type WorkspaceContractKind = (typeof WORKSPACE_CONTRACT_KINDS)[number];

export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  json: boolean;
}

export interface CliIssue {
  source: 'json-schema' | 'domain' | 'workspace-contract' | 'collection-contract';
  path?: string;
  message: string;
}

export interface CliValidationResult {
  schemaVersion: typeof CLI_RESULT_SCHEMA_VERSION;
  command: string;
  ok: boolean;
  issues: CliIssue[];
}

export const CLI_HELP = `Asset Forge CLI

Usage:
  asset-forge help
  asset-forge version [--json]
  asset-forge doctor [--json]
  asset-forge validate-family <file.json> [--json]
  asset-forge validate-build-manifest <file.json> [--json]
  asset-forge validate-workspace <kind> <file.json> [--json]
  asset-forge verify-collection <file.forgecollection.zip> [--json]

Workspace contract kinds:
  ${WORKSPACE_CONTRACT_KINDS.join(', ')}

Exit codes:
  0  command accepted
  2  usage error
  3  validation/environment rejection
  4  input/read/JSON error
  5  unexpected internal error

Phase 1 is read/validate only. Build/package/workspace mutation commands are intentionally not exposed yet.
`;

export function parseCliArgs(args: readonly string[]): ParsedCliArgs {
  let json = false;
  const positionals: string[] = [];
  for (const value of args) {
    if (value === '--json') {
      if (json) throw new Error('--json may be supplied only once.');
      json = true;
      continue;
    }
    positionals.push(value);
  }
  return {
    command: positionals.shift() ?? 'help',
    positionals,
    json
  };
}

export function doctorResult(version: string, runtime: {
  node: string;
  platform: string;
  arch: string;
}): {
  schemaVersion: typeof CLI_RESULT_SCHEMA_VERSION;
  command: 'doctor';
  ok: boolean;
  version: string;
  runtime: typeof runtime;
  capabilities: {
    familyValidation: true;
    buildManifestValidation: true;
    workspaceContractValidation: true;
    collectionArchiveVerification: true;
    mutationCommands: false;
  };
  issues: string[];
} {
  const major = Number(runtime.node.replace(/^v/, '').split('.')[0]);
  const issues = major === 24 ? [] : [`Asset Forge requires Node 24.x; received ${runtime.node}.`];
  return {
    schemaVersion: CLI_RESULT_SCHEMA_VERSION,
    command: 'doctor',
    ok: issues.length === 0,
    version,
    runtime,
    capabilities: {
      familyValidation: true,
      buildManifestValidation: true,
      workspaceContractValidation: true,
      collectionArchiveVerification: true,
      mutationCommands: false
    },
    issues
  };
}

export function validateFamilyValue(value: unknown): CliValidationResult {
  const jsonSchema = validateFamilySpecJsonSchema(value);
  const domain = validateAssetFamilySpec(value);
  return {
    schemaVersion: CLI_RESULT_SCHEMA_VERSION,
    command: 'validate-family',
    ok: jsonSchema.valid && domain.valid,
    issues: [
      ...jsonSchema.issues.map((message) => ({ source: 'json-schema' as const, message })),
      ...domain.issues.map((issue) => ({
        source: 'domain' as const,
        path: issue.path,
        message: issue.message
      }))
    ]
  };
}

export function validateBuildManifestValue(value: unknown): CliValidationResult {
  const result = validateBuildManifestJsonSchema(value);
  return {
    schemaVersion: CLI_RESULT_SCHEMA_VERSION,
    command: 'validate-build-manifest',
    ok: result.valid,
    issues: result.issues.map((message) => ({ source: 'json-schema' as const, message }))
  };
}

function workspaceValidator(kind: WorkspaceContractKind): (value: unknown) => ContractValidationResult {
  switch (kind) {
    case 'index': return validateNativeWorkspaceIndex;
    case 'inventory': return validateNativeSourceInventory;
    case 'revision': return validateNativeRevisionRecord;
    case 'refs': return validateNativeRevisionRefs;
    case 'cache-key': return validateNativeCacheKey;
    case 'cache-entry': return validateNativeCacheEntry;
    case 'build-binding': return validateNativeBuildBinding;
    case 'journal': return validateNativeTransactionJournal;
    case 'portable-manifest': return validatePortableWorkspaceManifest;
    case 'command-result': return validateNativeCommandResult;
  }
}

export function isWorkspaceContractKind(value: string): value is WorkspaceContractKind {
  return (WORKSPACE_CONTRACT_KINDS as readonly string[]).includes(value);
}

export function validateWorkspaceValue(kind: WorkspaceContractKind, value: unknown): CliValidationResult & {
  kind: WorkspaceContractKind;
  category: ContractValidationResult['category'];
} {
  const result = workspaceValidator(kind)(value);
  return {
    schemaVersion: CLI_RESULT_SCHEMA_VERSION,
    command: 'validate-workspace',
    kind,
    ok: result.accepted,
    category: result.category,
    issues: result.errors.map((message) => ({ source: 'workspace-contract' as const, message }))
  };
}

/** Read-only projection of the existing verifier. This does not confer engine or artistic approval. */
export interface CliCollectionVerificationResult extends CliValidationResult {
  command: 'verify-collection';
  collectionId?: string;
  deliveryId?: string;
  previewScope?: 'final-glb-coordinated-scene' | 'test-only';
  memberCount?: number;
  members?: Array<{
    memberId: string;
    familyId: string;
    candidateId: string;
    targetProfile: string;
    quality: string;
    packageSha256: string;
    technicalEligibility: string;
    humanApproval: string;
    engineAcceptance: string;
    projectAcceptance: string;
  }>;
}

export async function verifyCollectionBytes(bytes: Uint8Array): Promise<CliCollectionVerificationResult> {
  try {
    const { manifest } = await verifyCollectionArchive(bytes);
    return {
      schemaVersion: CLI_RESULT_SCHEMA_VERSION,
      command: 'verify-collection',
      ok: true,
      collectionId: manifest.collectionId,
      deliveryId: manifest.deliveryId,
      previewScope: manifest.preview.scope,
      memberCount: manifest.members.length,
      members: manifest.members.map((member) => ({
        memberId: member.memberId,
        familyId: member.familyId,
        candidateId: member.candidateId,
        targetProfile: member.targetProfile,
        quality: member.quality,
        packageSha256: member.packageSha256,
        technicalEligibility: member.build.technicalEligibility,
        humanApproval: member.build.humanApproval,
        engineAcceptance: member.build.engineAcceptance,
        projectAcceptance: member.build.projectAcceptance
      })),
      issues: []
    };
  } catch (error) {
    return {
      schemaVersion: CLI_RESULT_SCHEMA_VERSION,
      command: 'verify-collection',
      ok: false,
      issues: [{
        source: 'collection-contract',
        message: error instanceof Error ? error.message : String(error)
      }]
    };
  }
}
