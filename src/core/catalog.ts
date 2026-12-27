import type { CatalogSourceRecordV1, NormalizedDomain } from '../types';
import { createId, slugify } from './ids';
import { classifyScope, detectCatalogFlags, inferDomain, proposeFamilySlug } from './taxonomy';

function cleanCell(value: string): string {
  return value.trim().replace(/^`|`$/g, '');
}

function addFlag(record: CatalogSourceRecordV1, flag: string): void {
  if (!record.flags.includes(flag)) record.flags.push(flag);
}

function normalizedName(record: CatalogSourceRecordV1): string {
  return record.displayName.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function distinctTiers(records: CatalogSourceRecordV1[]): Set<string> {
  return new Set(records.map((record) => record.tier?.toLowerCase()).filter((tier): tier is string => Boolean(tier)));
}

interface ParsedCatalogLine {
  sourceId?: string;
  displayName: string;
  tier?: string;
  category?: string;
  raw: string;
  proposedFamilySlug?: string;
  normalizedDomain?: NormalizedDomain;
  sourceStatus?: string;
}

const demandDomainMap: Record<string, NormalizedDomain> = {
  'handheld hard-surface': 'handheld-hard-surface',
  'flexible equipment': 'flexible-weapons',
  'mechanical equipment': 'handheld-hard-surface',
  'projectiles and ammunition': 'projectiles-ammunition',
  'inventory and world props': 'inventory-world-props',
  'inventory and derived media': 'inventory-world-props',
  'wearables and derived media': 'wearables',
  'camp and workstation props': 'camp-workstation-props',
  'flexible placeables': 'camp-workstation-props',
  'placeables and landmarks': 'camp-workstation-props',
  'modular structures': 'modular-fortifications',
  'settlement buildings': 'settlement-buildings',
  'naval structures': 'settlement-buildings',
  'humanoids': 'humanoids',
  'creatures': 'creatures',
  'naval vehicles': 'naval-vehicles',
  'ship assemblies': 'ship-assemblies',
  'mounted and siege weapons': 'mounted-siege-weapons',
  'small vehicles and props': 'inventory-world-props',
  'animation packs': 'animation-packs',
  'vfx and destruction': 'vfx-destruction',
  'derived visual media': 'derived-visual-media',
  'ui and system': 'ui-system',
  'audio': 'audio',
  'terrain and world': 'terrain-world',
  'project data': 'project-data'
};

function normalizedDemandRow(cells: string[], line: string): ParsedCatalogLine | undefined {
  if (cells.length < 6 || !cells[1].includes('/') || !/^\d+$/.test(cells[3]) || !/^m\d+$/i.test(cells[4])) return undefined;
  const familyPath = cells[1].split('/').map(slugify).filter(Boolean);
  const domain = demandDomainMap[cells[2].toLowerCase()] ?? inferDomain(`${cells[0]} ${cells[2]}`);
  return {
    displayName: cells[0],
    category: cells[2],
    raw: line.trim(),
    proposedFamilySlug: familyPath.at(-1),
    normalizedDomain: domain,
    sourceStatus: cells[5]
  };
}

function parseMarkdownRow(line: string): ParsedCatalogLine | undefined {
  const cells = line
    .split('|')
    .map(cleanCell)
    .filter(Boolean);
  if (cells.length < 2) return undefined;
  if (cells.every((cell) => /^[-: ]+$/.test(cell))) return undefined;
  if (/asset id|display name|source label|name/i.test(cells[0]) && /name|tier|category|family/i.test(cells.slice(1).join(' '))) return undefined;

  const normalized = normalizedDemandRow(cells, line);
  if (normalized) return normalized;

  const sourceId = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+$/i.test(cells[0]) && !/\s/.test(cells[0]) ? cells[0] : undefined;
  const displayName = sourceId ? cells[1] : cells[0];
  const tier = cells.find((cell) => /^t\d+(?:[–-]t?\d+)?$/i.test(cell) || /^(legendary|base|n\/a)$/i.test(cell));
  const category = cells.find((cell) => cell.includes('>'));
  return { sourceId, displayName, tier, category, raw: line.trim() };
}

function parseBullet(line: string): ParsedCatalogLine | undefined {
  const trimmed = line.replace(/^[-*+]\s*/, '').trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const bold = trimmed.match(/^\*\*(.+?)\*\*/)?.[1];
  return { displayName: bold ?? trimmed.split(/[—–:]/)[0].trim(), raw: line.trim() };
}

export function parseCatalogText(text: string, sourceProject = 'imported-project'): CatalogSourceRecordV1[] {
  const records: CatalogSourceRecordV1[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = line.includes('|') ? parseMarkdownRow(line) : /^\s*[-*+]\s+/.test(line) ? parseBullet(line) : undefined;
    if (!parsed?.displayName) continue;
    const context = [parsed.sourceId, parsed.displayName, parsed.category, parsed.tier, parsed.raw].filter(Boolean).join(' ');
    const scopeLane = classifyScope(context);
    const normalizedDomain = parsed.normalizedDomain ?? inferDomain(context, scopeLane);
    const flags = detectCatalogFlags({ sourceId: parsed.sourceId, tier: parsed.tier, rawText: context, lane: scopeLane, domain: normalizedDomain });
    if (parsed.sourceStatus && !/supported|available/i.test(parsed.sourceStatus) && !flags.includes('generator-not-yet-supported')) flags.push('generator-not-yet-supported');
    records.push({
      id: createId('source'),
      sourceProject,
      sourceId: parsed.sourceId,
      displayName: parsed.displayName,
      rawCategory: parsed.category,
      tier: parsed.tier,
      rawText: parsed.raw,
      scopeLane,
      normalizedDomain,
      proposedFamilySlug: parsed.proposedFamilySlug ?? (normalizedDomain === 'unclassified' ? undefined : proposeFamilySlug(parsed.displayName, normalizedDomain)),
      flags,
      confidence: normalizedDomain === 'unclassified' ? 'low' : flags.filter((flag) => flag !== 'generator-not-yet-supported').length > 1 ? 'medium' : 'high',
      ignored: false
    });
  }

  const byNormalizedName = new Map<string, CatalogSourceRecordV1[]>();
  for (const record of records) {
    const key = normalizedName(record);
    const group = byNormalizedName.get(key) ?? [];
    group.push(record);
    byNormalizedName.set(key, group);
  }
  for (const group of byNormalizedName.values()) {
    if (group.length > 1) {
      for (const record of group) {
        addFlag(record, 'possible-duplicate-alias');
        if (distinctTiers(group).size > 1) addFlag(record, 'tier-conflict');
      }
    }
  }


  const bySourceId = new Map<string, CatalogSourceRecordV1[]>();
  const byFamilySlug = new Map<string, CatalogSourceRecordV1[]>();
  for (const record of records) {
    if (record.sourceId) {
      const group = bySourceId.get(record.sourceId.toLowerCase()) ?? [];
      group.push(record);
      bySourceId.set(record.sourceId.toLowerCase(), group);
    }
    if (record.proposedFamilySlug) {
      const group = byFamilySlug.get(record.proposedFamilySlug) ?? [];
      group.push(record);
      byFamilySlug.set(record.proposedFamilySlug, group);
    }
  }
  for (const group of bySourceId.values()) {
    if (new Set(group.map(normalizedName)).size > 1) group.forEach((record) => addFlag(record, 'source-id-name-conflict'));
    if (distinctTiers(group).size > 1) group.forEach((record) => addFlag(record, 'tier-conflict'));
  }
  for (const group of byFamilySlug.values()) {
    if (group.length < 2 || new Set(group.map(normalizedName)).size < 2) continue;
    group.forEach((record) => {
      addFlag(record, 'possible-duplicate-alias');
      addFlag(record, 'family-naming-conflict');
      if (distinctTiers(group).size > 1) addFlag(record, 'tier-conflict');
    });
  }
  return records;
}

export function summarizeCatalog(records: CatalogSourceRecordV1[]) {
  const active = records.filter((record) => !record.ignored);
  const byLane: Record<string, number> = {};
  const byDomain: Record<string, number> = {};
  let flagged = 0;
  for (const record of active) {
    byLane[record.scopeLane] = (byLane[record.scopeLane] ?? 0) + 1;
    byDomain[record.normalizedDomain] = (byDomain[record.normalizedDomain] ?? 0) + 1;
    if (record.flags.length > 0) flagged += 1;
  }
  return { total: active.length, flagged, byLane, byDomain };
}
