import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import buildManifestV2Schema from '../schemas/asset-build-manifest-v2.schema.json';
import buildManifestV3Schema from '../schemas/asset-build-manifest-v3.schema.json';
import unrealPlanSchema from '../schemas/unreal-import-plan-v1.schema.json';
import unrealRequestSchema from '../schemas/unreal-adapter-request-v1.schema.json';
import unrealResultSchema from '../schemas/unreal-adapter-result-v1.schema.json';
import corpus from './fixtures/unreal-contract-corpus.json';
import { generateLegacyCandidates } from '../src/core/candidates';
import { DeterministicTestFamilyBoardRenderer } from '../src/core/familyBoard';
import { stableStringify } from '../src/core/hash';
import { validateUnrealAdapterRequestJsonSchema } from '../src/core/jsonSchemaContracts';
import { compileProductionBuild } from '../src/core/productionPack';
import { productionSelectionForRepresentative } from '../src/core/productionSelection';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { DeterministicTestEvidenceProvider } from '../src/core/testEvidence';
import {
  createUnrealFailureResult,
  createUnrealImportPlan,
  UNREAL_CONTRACT_PACKAGE_PATHS,
  UnrealPlanError,
  verifyUnrealAdapterResult,
  verifyUnrealPlanIntegrity
} from '../src/core/unrealImportPlan';
import type { AssetBuildManifestV3 } from '../src/types';

interface CorpusFixture {
  name: string;
  kind: 'plan' | 'request' | 'result';
  base?: 'plan' | 'request-with-plan' | 'request-without-plan' | 'failed-result' | 'successful-full-reuse' | 'material-parent-save-result';
  operation: 'none' | 'set' | 'delete' | 'swap' | 'copy' | 'copy-lowercase' | 'append-copy';
  path?: string;
  otherPath?: string;
  from?: string;
  value?: unknown;
  expected: { accepted: boolean; category: string };
}

type ParityOutcome = { name: string; accepted: boolean; category: string; code: string };

const encode = (value: unknown) => new TextEncoder().encode(stableStringify(value, 2));
let bases: Record<string, unknown>;

const defaultBaseByKind: Record<CorpusFixture['kind'], NonNullable<CorpusFixture['base']>> = {
  plan: 'plan',
  request: 'request-with-plan',
  result: 'failed-result'
};

function tokens(pointer: string): string[] {
  return pointer.slice(1).split('/').map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function parentAt(value: unknown, pointer: string): [Record<string, unknown> | unknown[], string] {
  const parts = tokens(pointer);
  let current = value as Record<string, unknown> | unknown[];
  for (const token of parts.slice(0, -1)) current = (Array.isArray(current) ? current[Number(token)] : current[token]) as Record<string, unknown> | unknown[];
  return [current, parts.at(-1)!];
}

function getAt(value: unknown, pointer: string): unknown {
  let current = value as Record<string, unknown> | unknown[];
  for (const token of tokens(pointer)) current = (Array.isArray(current) ? current[Number(token)] : current[token]) as Record<string, unknown> | unknown[];
  return current;
}

function setAt(value: unknown, pointer: string, replacement: unknown): void {
  const [parent, token] = parentAt(value, pointer);
  if (Array.isArray(parent)) parent[Number(token)] = replacement;
  else parent[token] = replacement;
}

function mutate(base: unknown, fixture: CorpusFixture): unknown {
  const value = structuredClone(base);
  if (fixture.operation === 'none') return value;
  if (fixture.operation === 'set') setAt(value, fixture.path!, structuredClone(fixture.value));
  else if (fixture.operation === 'delete') {
    const [parent, token] = parentAt(value, fixture.path!);
    if (Array.isArray(parent)) parent.splice(Number(token), 1); else delete parent[token];
  } else if (fixture.operation === 'swap') {
    const left = structuredClone(getAt(value, fixture.path!));
    const right = structuredClone(getAt(value, fixture.otherPath!));
    setAt(value, fixture.path!, right); setAt(value, fixture.otherPath!, left);
  } else if (fixture.operation === 'copy') setAt(value, fixture.path!, structuredClone(getAt(value, fixture.from!)));
  else if (fixture.operation === 'copy-lowercase') {
    const source = String(getAt(value, fixture.from!));
    const prefix = '/Game/AssetForgeImports/';
    setAt(value, fixture.path!, source.startsWith(prefix) ? `${prefix}${source.slice(prefix.length).toLowerCase()}` : source.toLowerCase());
  } else if (fixture.operation === 'append-copy') {
    const target = getAt(value, fixture.path!);
    if (!Array.isArray(target)) throw new TypeError(`append-copy target is not an array: ${fixture.path}`);
    target.push(structuredClone(getAt(value, fixture.from!)));
  }
  return value;
}

async function typescriptOutcome(fixture: CorpusFixture): Promise<ParityOutcome> {
  const value = mutate(bases[fixture.base ?? defaultBaseByKind[fixture.kind]], fixture);
  try {
    if (fixture.kind === 'plan') await verifyUnrealPlanIntegrity(value);
    else {
      if (fixture.kind === 'result') verifyUnrealAdapterResult(value);
      else {
        const checked = validateUnrealAdapterRequestJsonSchema(value);
        if (!checked.valid) throw new UnrealPlanError('JSON_SCHEMA_REJECTED', checked.issues.join('; '), 'schema');
      }
    }
    return { name: fixture.name, accepted: true, category: 'accepted', code: 'ACCEPTED' };
  } catch (error) {
    if (error instanceof UnrealPlanError) return { name: fixture.name, accepted: false, category: error.category, code: error.code };
    throw error;
  }
}

function successfulFullReuseResult(): ReturnType<typeof createUnrealFailureResult> {
  const result = createUnrealFailureResult('validate', new UnrealPlanError('INJECTED_PARITY_FAILURE', 'parity fixture'));
  const checksum = 'a'.repeat(64);
  const buildId = `build_${'d'.repeat(20)}`;
  const root = `/Game/AssetForgeImports/family/${buildId}`;
  const transform = { locationCm: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } };
  const rootTransform = { ...structuredClone(transform), rotation: { x: 0, y: 0, z: -0.707107, w: 0.707107 } };
  const rootSemanticCorrection = { matrixLayout: 'row-major' as const, matrix: [0, 1, 0, -1, 0, 0, 0, 0, 1] as [number, number, number, number, number, number, number, number, number], rotation: rootTransform.rotation, checksum: '439401e9cb1723f2d73636b524397ad305d68ff0ffb0bf957c20966023e3fd36' };
  const textureChannels = ['base-color', 'normal', 'ambient-occlusion', 'metallic-roughness'] as const;
  result.status = 'succeeded';
  result.disposition = 'verified-reuse';
  result.identity = {
    packageSha256: checksum,
    planChecksum: checksum,
    manifestChecksum: checksum,
    recipeFileChecksum: checksum,
    recipeChecksum: checksum,
    familyId: 'family',
    familySlug: 'family',
    buildId,
    targetProfile: 'unreal-realtime',
    conflictPolicy: 'verified-reuse',
    destinationRoot: root,
    sourceAttestation: {
      verificationScope: 'external',
      externalSourceCommitAttestation: 'b'.repeat(40),
      externalSourceTreeAttestation: 'c'.repeat(40)
    },
    engine: { version: '5.3.2', build: '5.3.2-29314046+++UE5+Release-5.3', compatibleBuild: '5.3.0', branch: 'UE5+Release-5.3' },
    fixture: { expectedProject: 'AFFixture3', actualProject: 'AFFixture3', matched: true },
    plugins: [
      { name: 'InterchangeEditor', enabled: true, required: true },
      { name: 'PythonScriptPlugin', enabled: true, required: true },
      { name: 'EditorScriptingUtilities', enabled: true, required: true }
    ],
    mode: 'full'
  };
  result.timestamps = { startedAt: '2026-09-01T00:00:00.000Z', completedAt: '2026-09-01T00:01:00.000Z' };
  result.completedStages = ['validate', 'lod-sources', 'native-assets', 'textures', 'materials', 'sockets', 'collision', 'placement', 'save', 'inspect'];
  result.rootAssemblies = ['AF_Family_Build_Variant'];
  result.rollback = { required: false, recoverableAssets: [], performed: false, operations: [] };
  result.verification = {
    importedSources: [{
      assetClass: 'StaticMesh', assetPath: `${root}/Sources/LOD0/source`, sourcePackagePath: 'models/fixture.glb', sourceChecksum: checksum,
      packageFileSha256: checksum, geometryFingerprint: checksum,
      metadata: { familyId: 'family', buildId, variantKey: 'variant', assetState: 'complete', lodLevel: 0, packageSha256: checksum, planChecksum: checksum }
    }],
    nativeMeshes: [{
      assetPath: `${root}/Meshes/SM_part`, assetClass: 'StaticMesh', identityMetadata: 'identity', packageFileSha256: checksum,
      lods: [0, 1, 2].map((level) => ({ level, triangleCount: 1, vertexCount: 3, geometryFingerprint: checksum, screenSize: [1, 0.5, 0.2][level]!, boundsMinCm: { x: 0, y: 0, z: 0 }, boundsMaxCm: { x: 1, y: 1, z: 1 } })),
      materialSlots: [`${root}/Materials/MI_material`], sockets: [], collision: []
    }],
    materials: [{
      assetPath: `${root}/Materials/MI_material`, assetClass: 'MaterialInstanceConstant', identityMetadata: 'identity', packageFileSha256: checksum,
      parentMaterial: `${root}/Materials/M_material`, parentIdentityMetadata: 'parent-identity', parentPackageFileSha256: checksum,
      sourceMaterial: `${root}/Sources/LOD0/material`, graphExpressionCount: 4,
      textureBindings: textureChannels.map((channel) => ({
        channel,
        assetPath: `${root}/Textures/T_${channel.replaceAll('-', '_')}`,
        samplerType: channel === 'base-color' ? 'color' : channel === 'normal' ? 'normal' : 'masks'
      })),
      emissiveConnected: false, emissiveOutput: 0
    }],
    textures: textureChannels.map((channel) => ({
      assetPath: `${root}/Textures/T_${channel.replaceAll('-', '_')}`, assetClass: 'Texture2D', identityMetadata: 'identity', packageFileSha256: checksum,
      sourceMaterial: `${root}/Sources/LOD0/material`, textureSetId: 'material', channel, width: 64, height: 64,
      srgb: channel === 'base-color', compression: channel === 'normal' ? 'normal-map' : channel === 'base-color' ? 'default' : 'masks', greenChannel: channel === 'normal' ? 'flip-for-directx' : 'unchanged', adjustBrightness: 1
    })),
    assemblies: [{
      rootId: 'AF_Family_Build_Variant_Root', rootActorLabel: 'AF_Family_Build_Variant', rootActorClass: 'StaticMeshActor', level: '/Game/AssetForgeAcceptance',
      rootTransform, rootMeshPath: `${root}/Meshes/SM_part`, identityTag: 'identity', childPolicy: 'attach-keep-relative-destroy-children-before-root',
      meshLocalTransformDisposition: 'baked-into-imported-mesh', rootSemanticCorrection,
      finalSemanticForwardVector: { x: 1, y: 0, z: 0 }, finalSemanticUpVector: { x: 0, y: 0, z: 1 }, finalSemanticLeftVector: { x: 0, y: -1, z: 0 },
      actualSemanticForwardVector: { x: 1, y: 0, z: 0 }, actualSemanticUpVector: { x: 0, y: 0, z: 1 }, actualSemanticLeftVector: { x: 0, y: -1, z: 0 },
      sourceAggregateBounds: { minimum: { x: 0, y: 0, z: 0 }, maximum: { x: 0.01, y: 0.01, z: 0.01 } },
      expectedImportedMeshAggregateBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } },
      actualImportedMeshAggregateBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } },
      expectedSemanticWorldAggregateBounds: { minimumCm: { x: 0, y: -1, z: 0 }, maximumCm: { x: 1, y: 0, z: 1 } },
      actualSemanticWorldAggregateBounds: { minimumCm: { x: 0, y: -1, z: 0 }, maximumCm: { x: 1, y: 0, z: 1 } },
      sourceParts: [{ partName: 'part', sourceCenterMeters: { x: 0.005, y: 0.005, z: 0.005 }, sourceExtentsMeters: { x: 0.005, y: 0.005, z: 0.005 }, expectedImportedMeshCenterCm: { x: 0.5, y: 0.5, z: 0.5 }, expectedImportedMeshExtentsCm: { x: 0.5, y: 0.5, z: 0.5 }, expectedSemanticWorldCenterCm: { x: 0.5, y: -0.5, z: 0.5 }, expectedSemanticWorldExtentsCm: { x: 0.5, y: 0.5, z: 0.5 } }],
      nativeParts: [{ partName: 'part', meshBounds: { minimumCm: { x: 0, y: 0, z: 0 }, maximumCm: { x: 1, y: 1, z: 1 } }, actorLocalTransform: transform, importedMeshCenterCm: { x: 0.5, y: 0.5, z: 0.5 }, importedMeshExtentsCm: { x: 0.5, y: 0.5, z: 0.5 }, semanticWorldCenterCm: { x: 0.5, y: -0.5, z: 0.5 }, semanticWorldExtentsCm: { x: 0.5, y: 0.5, z: 0.5 } }],
      sourceToNativeToleranceCm: 0.1, directionalWitnessResult: 'matched', dispositionResult: 'matched', children: []
    }],
    extraManagedAssets: [], extraManagedActors: [], lodFallbacks: []
  };
  result.errors = [];
  return result;
}

function materialParentSaveResult(): ReturnType<typeof createUnrealFailureResult> {
  const result = createUnrealFailureResult('save', new UnrealPlanError('INJECTED_PARITY_FAILURE', 'parity fixture'));
  result.status = 'succeeded';
  result.disposition = 'deterministic-replacement';
  result.identity.mode = 'save';
  result.identity.conflictPolicy = 'deterministic-replacement';
  result.rollback = { required: false, recoverableAssets: [], performed: false, operations: [] };
  result.saveOperationCount = 1;
  result.saveOperations = [{ sequence: 1, kind: 'material-parent-finalize-save', target: '/Game/AssetForgeImports/family/build_dddddddddddddddddddd/Materials/M_material' }];
  result.errors = [];
  return result;
}

beforeAll(async () => {
  const spec = createFamilySpecFromDescription('Unreal TypeScript Python contract parity', 'single-bit-utility-axe');
  const candidate = generateLegacyCandidates(spec)[0]!;
  const provider = new DeterministicTestEvidenceProvider();
  let result;
  try {
    result = await compileProductionBuild(spec, candidate, [{ selection: productionSelectionForRepresentative('axe', 'forged-iron-used') }], 'unreal-realtime', provider, new DeterministicTestFamilyBoardRenderer());
  } finally {
    provider.dispose();
  }
  const manifest = structuredClone(result.record.manifest) as AssetBuildManifestV3;
  manifest.renderEnvironment.provider = 'asset-forge-browser-evidence';
  manifest.renderEnvironment.runtime = 'Mozilla/5.0 Chrome/128.0.0.0 AssetForgeParityTest';
  manifest.familyReview.board.providerClassification = 'production-webgl';
  manifest.familyReview.board.renderEnvironment.provider = 'browser-family-board-webgl';
  manifest.familyReview.board.renderEnvironment.runtime = manifest.renderEnvironment.runtime;
  const entries = new Map<string, Uint8Array>([
    ['manifest.json', encode(manifest)],
    ['recipe.json', encode({ spec, selectedCandidate: candidate })],
    [UNREAL_CONTRACT_PACKAGE_PATHS.manifestV2, encode(buildManifestV2Schema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.manifestV3, encode(buildManifestV3Schema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.plan, encode(unrealPlanSchema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.request, encode(unrealRequestSchema)],
    [UNREAL_CONTRACT_PACKAGE_PATHS.result, encode(unrealResultSchema)]
  ]);
  for (const material of result.materials) for (const texture of material.textures) entries.set(texture.record.path, texture.bytes);
  for (const variant of result.variants) for (const lod of variant.lods) entries.set(lod.manifest.path, new Uint8Array(lod.buffer));
  const plan = await createUnrealImportPlan(manifest, entries);
  const requestWithPlan = {
    schemaVersion: '1.2.0', requestSchema: 'asset-forge.unreal-request/1.2.0', mode: 'full', packagePath: 'axe.forgepack.zip', packageSha256: 'a'.repeat(64),
    planPath: 'adapters/unreal/import-plan.json', planChecksum: plan.integrity.planChecksum,
    externalSourceAttestation: { verificationScope: 'external', externalSourceCommitAttestation: 'b'.repeat(40), externalSourceTreeAttestation: 'c'.repeat(40) },
    expectedFixtureProject: 'AssetForgeIssue3', conflictPolicy: 'verified-reuse'
  };
  bases = {
    plan,
    'request-with-plan': requestWithPlan,
    'request-without-plan': Object.fromEntries(Object.entries(requestWithPlan).filter(([key]) => key !== 'planPath')),
    'failed-result': createUnrealFailureResult('validate', new UnrealPlanError('INJECTED_PARITY_FAILURE', 'parity fixture')),
    'successful-full-reuse': successfulFullReuseResult(),
    'material-parent-save-result': materialParentSaveResult()
  };
}, 120_000);

describe('Unreal TypeScript/Python strict contract parity', () => {
  it('returns the same accepted or equivalent-category rejection for every shared fixture', async () => {
    const fixtures = corpus as CorpusFixture[];
    const typescript = await Promise.all(fixtures.map(typescriptOutcome));
    for (const [index, fixture] of fixtures.entries()) expect(typescript[index]).toMatchObject({ name: fixture.name, ...fixture.expected });

    const repositoryRoot = process.cwd();
    // Use an explicit override when supplied. Otherwise probe installed interpreters;
    // Windows need not have the Unreal Engine-specific Python at a fixed location.
    const configured = process.env.FORGE_PYTHON?.trim();
    const candidates: Array<{ executable: string; prefixArgs: string[] }> = configured
      ? [{ executable: configured, prefixArgs: [] }]
      : [
          ...(process.platform === 'win32'
            ? [
                { executable: 'C:\\Program Files\\Epic Games\\UE_5.3\\Engine\\Binaries\\ThirdParty\\Python3\\Win64\\python.exe', prefixArgs: [] },
                { executable: 'py', prefixArgs: ['-3'] }
              ]
            : []),
          { executable: process.platform === 'win32' ? 'python.exe' : 'python3', prefixArgs: [] },
          { executable: process.platform === 'win32' ? 'python3.exe' : 'python', prefixArgs: [] }
        ];
    const python = candidates.find(({ executable, prefixArgs }) => {
      const probe = spawnSync(executable, [...prefixArgs, '-c', 'import sys; print(sys.version_info.major)'], {
        encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024
      });
      return probe.status === 0 && probe.stdout.trim() === '3';
    });
    expect(python, 'A working Python 3 runtime is required for contract parity; set FORGE_PYTHON to its executable.').toBeDefined();
    const executed = spawnSync(python!.executable, [...python!.prefixArgs, path.join(repositoryRoot, 'tests', 'unreal_contract_parity_runner.py')], {
      cwd: repositoryRoot,
      input: JSON.stringify({ repositoryRoot, bases }),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    });
    expect(executed.status, executed.stderr).toBe(0);
    const pythonOutcomes = JSON.parse(executed.stdout) as ParityOutcome[];
    expect(pythonOutcomes).toHaveLength(fixtures.length);
    for (const [index, fixture] of fixtures.entries()) {
      expect(pythonOutcomes[index]).toMatchObject({ name: fixture.name, ...fixture.expected });
      expect(pythonOutcomes[index]!.accepted).toBe(typescript[index]!.accepted);
      expect(pythonOutcomes[index]!.category).toBe(typescript[index]!.category);
    }
  }, 120_000);
});
