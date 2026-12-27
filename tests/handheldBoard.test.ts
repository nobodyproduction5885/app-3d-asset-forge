import { describe, expect, it } from 'vitest';
import { generateCandidates } from '../src/core/candidates';
import { createFamilySpecFromDescription } from '../src/core/spec';
import { createHandheldBoardRequest } from '../src/core/handheldBoard';
import { inspectExportedGlb } from '../src/core/glbAudit';
import { evaluateHandheldDiversity } from '../src/core/handheldDiversity';
import { sha256Hex } from '../src/core/hash';

const templates = ['single-bit-utility-axe', 'straight-blade-sword', 'hafted-pickaxe', 'hafted-hammer', 'shafted-spear', 'round-shield'];

describe('final handheld direction-board GLB sources', () => {
  it.each(templates)('%s exports four audited directions under the same prototype LOD0 policy as diversity', async (template) => {
    const spec = createFamilySpecFromDescription('Audited synchronized direction board', template);
    const candidates = generateCandidates(spec, 1, 4);
    const request = await createHandheldBoardRequest(spec, candidates);
    const report = evaluateHandheldDiversity(spec, candidates);
    expect(request.variants).toHaveLength(4);
    expect(request.renderProfile).toMatchObject({ worldScale: 1, lodLevel: 0 });
    for (const [index, source] of request.variants.entries()) {
      const candidate = candidates[index]!;
      const audit = await inspectExportedGlb(source.lod0);
      expect(source.lod0Checksum).toBe(await sha256Hex(new Uint8Array(source.lod0)));
      expect(source.selection).toMatchObject({ candidateId: candidate.id, grammarId: 'bounded-handheld', grammarVersion: '1.0.0', directionId: candidate.grammar!.directionId });
      expect(audit.identity.rootMetadata).toMatchObject({
        candidateId: candidate.id, familyId: spec.family.familyId, lodLevel: 0,
        pivotPolicy: template === 'single-bit-utility-axe' ? 'handheld-grip-origin-v1' : 'bounds-center',
        resolvedDetailProfile: { targetProfile: report.geometryPolicy.targetProfile, quality: 'prototype-ready', lodLevel: 0 }
      });
      expect(audit.metrics.triangleCount).toBe(report.signatures[index]!.triangleCount);
      expect(audit.identity.sockets.map((socket) => socket.name)).toEqual(expect.arrayContaining(spec.family.familyDna.requiredSockets));
    }
  });

  it('keeps front and side review sources byte-identical while only the synchronized camera changes', async () => {
    const spec = createFamilySpecFromDescription('Synchronized view identity', 'straight-blade-sword');
    const candidates = generateCandidates(spec, 1, 4);
    const front = await createHandheldBoardRequest(spec, candidates, 'front');
    const side = await createHandheldBoardRequest(spec, candidates, 'side');
    expect(front.renderProfile.cameraDirection).toEqual([0, 0, 1]);
    expect(side.renderProfile.cameraDirection).toEqual([1, 0, 0]);
    expect(front.variants.map((source) => source.lod0Checksum)).toEqual(side.variants.map((source) => source.lod0Checksum));
    expect(front.variants.map((source) => source.selection)).toEqual(side.variants.map((source) => source.selection));
  });
});
