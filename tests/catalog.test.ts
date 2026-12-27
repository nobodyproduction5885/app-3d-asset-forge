import { describe, expect, it } from 'vitest';
import { parseCatalogText } from '../src/core/catalog';

describe('catalog intake', () => {
  it('flags project-specific identifiers and terrain exclusions', () => {
    const records = parseCatalogText('| EQP-AXE-T4-EMBER | Faction Axe | T4 | Equipment > Weapons |\n| ENV-MAIN-TERRAIN | Main Island Terrain | n/a | Environment > Terrain |');
    expect(records[0]?.flags).toContain('project-specific-id-style');
    expect(records[1]?.scopeLane).toBe('terrain-world');
  });

  it('flags duplicate aliases, naming conflicts, tier conflicts, UI-only records, and stale renderer references', () => {
    const records = parseCatalogText([
      '| DEMO-AXE-01 | Iron Axe | T2 | Equipment > Weapons > Axe | Standard Shader |',
      '| DEMO-AXE-01 | Ember Hatchet | T4 | Equipment > Weapons > Axe | |',
      '| DEMO-CRATE-01 | Dock Crate | T2 | Props > Storage | |',
      '| DEMO-CRATE-02 | Dock Crate | T3 | Props > Storage | |',
      '| HUD-AXE-ICON | Axe Icon | n/a | UI > Icons | ui-only no 3D |'
    ].join('\n'));
    expect(records[0]?.flags).toEqual(expect.arrayContaining(['stale-renderer-reference', 'source-id-name-conflict', 'tier-conflict']));
    expect(records[1]?.flags).toEqual(expect.arrayContaining(['source-id-name-conflict', 'tier-conflict']));
    expect(records[2]?.flags).toEqual(expect.arrayContaining(['possible-duplicate-alias', 'tier-conflict']));
    expect(records[3]?.flags).toEqual(expect.arrayContaining(['possible-duplicate-alias', 'tier-conflict']));
    expect(records[4]?.flags).toContain('non-3d-record');
  });
});


it('does not classify Unity as UI', () => {
  const records = parseCatalogText('| EQP-AXE-T2-IRON | Iron Axe | T2 | Equipment > Weapons > Axe | Unity HDRP |', 'game-sample-catalog');
  expect(records[0]?.scopeLane).toBe('generate-3d');
});

it('preserves normalized benchmark family keys instead of mistaking hyphenated labels for source IDs', () => {
  const [record] = parseCatalogText('Single-edged daggers | weapon/single-edged-dagger | Handheld hard-surface | 1 | M4 | Planned', 'game-sample-catalog');
  expect(record.sourceId).toBeUndefined();
  expect(record.displayName).toBe('Single-edged daggers');
  expect(record.proposedFamilySlug).toBe('single-edged-dagger');
  expect(record.normalizedDomain).toBe('handheld-hard-surface');
});
