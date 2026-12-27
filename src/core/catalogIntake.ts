import generatorCapabilityManifest from '../data/generator-capabilities-v3.json';
import type {
  CatalogCapabilityState,
  CatalogDemandFacet,
  CatalogFacetKind,
  CatalogIntakeState,
  CatalogMappingDecision,
  CatalogMappingDisposition,
  CatalogMappingLedger,
  CatalogParseIssue,
  CatalogParseResult,
  CatalogPhysicalMapping,
  CatalogPhysicalRelationship,
  CatalogProjectBinding,
  CatalogSnapshotDiff,
  CatalogSnapshotDiffEntry,
  CatalogSourceRecord,
  CatalogSourceRole,
  ConsumerSourceDocument,
  ConsumerSourceSnapshot,
  NormalizedDomain
} from '../types';
import { canonicalJson, canonicalJsonSha256, sha256Bytes } from '../workspace/contracts';
import { assertCatalogIntake, createEmptyCatalogIntake } from './catalogContracts';
import {
  CATALOG_PARSER_VERSION,
  capabilityIdentity,
  decisionIdentity,
  diffId,
  diffIdentity,
  documentIdentity,
  ledgerHash,
  ledgerId,
  manifestIdentity,
  mappingIdentity,
  parseSemanticHash,
  snapshotIdentity
} from './catalogIdentity';
import { canonicalJsonSha256Sync } from './syncHash';
import { catalogTemplateEvidence } from './catalogTemplateEvidence';
import { slugify } from './ids';
import { inferDomain, proposeFamilySlug } from './taxonomy';

export { CATALOG_PARSER_VERSION } from './catalogIdentity';
export const CATALOG_LIMITS = {
  maxDocuments: 16,
  maxDocumentBytes: 2 * 1024 * 1024,
  maxLinesPerDocument: 100_000,
  maxTablesPerDocument: 512,
  maxFieldsPerRow: 32,
  maxFieldCharacters: 16_384,
  maxRecords: 50_000,
  maxFacets: 100_000,
  maxIssues: 4_096
} as const;

export class CatalogImportGate {
  private sequence = 0;

  begin(): number {
    this.sequence += 1;
    return this.sequence;
  }

  cancel(): void {
    this.sequence += 1;
  }

  isCurrent(token: number): boolean {
    return token === this.sequence;
  }
}

async function gitBlobSha1(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('Cryptographic SHA-1 is unavailable; Git blob identity cannot be verified.');
  const header = new TextEncoder().encode('blob ' + bytes.byteLength + '\0');
  const object = new Uint8Array(header.byteLength + bytes.byteLength);
  object.set(header);
  object.set(bytes, header.byteLength);
  const digest = await globalThis.crypto.subtle.digest('SHA-1', object);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface CatalogRawDocumentInput {
  path: string;
  role: CatalogSourceRole;
  text: string;
  gitBlobSha?: string | null;
}

export interface CatalogSnapshotInput {
  authority: 'git-object' | 'local-files';
  repository: string;
  branch: string;
  commitSha: string | null;
  treeSha: string | null;
  parserVersion?: string;
  documents: CatalogRawDocumentInput[];
}

interface ParsedRow {
  sourceKind: CatalogSourceRecord['sourceKind'];
  sourceKey: string | null;
  displayName: string;
  tier: string | null;
  sourceStatus: string | null;
  section: string;
  subsection: string | null;
  tableHeaderId: string;
  rowOrdinal: number;
  lineStart: number;
  lineEnd: number;
  rawFields: Record<string, string>;
}

interface ParsedDocument {
  document: ConsumerSourceDocument;
  rows: ParsedRow[];
  ignoredTableCount: number;
  issues: CatalogParseIssue[];
}

const supportedTemplateIds = new Set(generatorCapabilityManifest.capabilities.map((entry) => entry.templateId));
const templateRules: Array<{ pattern: RegExp; templateId: string }> = [
  { pattern: /\b(?:axe|axes|hatchet|hatchets)\b/i, templateId: 'single-bit-utility-axe' },
  { pattern: /\b(?:sword|swords|greatsword|greatswords|flameblade)\b/i, templateId: 'straight-blade-sword' },
  { pattern: /\b(?:pickaxe|pickaxes|mining pick)\b/i, templateId: 'hafted-pickaxe' },
  { pattern: /\b(?:hammer|hammers|mallet|mallets)\b/i, templateId: 'hafted-hammer' },
  { pattern: /\b(?:spear|spears|javelin|javelins|halberd|halberds|polearm|polearms|poleaxe|poleaxes)\b/i, templateId: 'shafted-spear' },
  { pattern: /\b(?:shield|shields|buckler|bucklers)\b/i, templateId: 'round-shield' },
  { pattern: /\bfoundation(?:s)?\b/i, templateId: 'modular-foundation' },
  { pattern: /\bwall(?:s)?\b/i, templateId: 'modular-wall' },
  { pattern: /\bbeacon(?:s)?\b/i, templateId: 'signal-beacon' },
  { pattern: /\b(?:crate|crates|storage box|storage boxes)\b/i, templateId: 'storage-crate' },
  { pattern: /\b(?:humanoid|human survivor|player character)\b/i, templateId: 'humanoid-base' },
  { pattern: /\b(?:wolf|wolves|fox|foxes|canid)\b/i, templateId: 'quadruped-canid' },
  { pattern: /\b(?:sloop|sloops|single-mast vessel)\b/i, templateId: 'single-mast-sloop' },
  { pattern: /\b(?:cannon|cannons|carronade|carronades|swivel gun|swivel guns)\b/i, templateId: 'deck-cannon' }
];

const deliverableColumns = new Map<string, CatalogFacetKind>([
  ['icon', 'derive-2d'],
  ['icon-path', 'derive-2d'],
  ['icon-file', 'derive-2d'],
  ['3d', 'generate-3d'],
  ['model', 'generate-3d'],
  ['anim', 'generate-animation'],
  ['animation', 'generate-animation'],
  ['vfx', 'generate-vfx'],
  ['audio', 'external-audio'],
  ['data', 'project-data'],
  ['data-definition', 'project-data'],
  ['prefab', 'project-integration'],
  ['runtime-link', 'project-integration']
]);

function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanCell(value: string): string {
  const normalized = normalizeText(value);
  const inlineCode = String.fromCharCode(96);
  return normalized.startsWith(inlineCode) && normalized.endsWith(inlineCode) ? normalized.slice(1, -1).trim() : normalized;
}

function normalizeHeader(value: string): string {
  return slugify(cleanCell(value)
    .replace(/\u00a0/g, ' ')
    .replace(/\//g, ' ')
    .replace(/\bfile\s+prompt\b/i, 'file prompt'));
}

function splitMarkdownRow(line: string): string[] {
  const source = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cell = '';
  let escaped = false;
  let inCode = false;
  const inlineCode = String.fromCharCode(96);
  for (const character of source) {
    if (escaped) {
      cell += character;
      escaped = false;
    } else if (character === '\\') {
      cell += character;
      escaped = true;
    } else if (character === inlineCode) {
      cell += character;
      inCode = !inCode;
    } else if (character === '|' && !inCode) {
      cells.push(cleanCell(cell));
      cell = '';
    } else {
      cell += character;
    }
  }
  cells.push(cleanCell(cell));
  return cells;
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s/g, '')));
}

function boundedIssue(issues: CatalogParseIssue[], issue: CatalogParseIssue): void {
  if (issues.length < CATALOG_LIMITS.maxIssues) issues.push(issue);
}

function headingParts(line: string): { level: number; text: string } | null {
  const match = line.match(/^(#{1,6})\s+(.+?)\s*$/);
  return match ? { level: match[1]!.length, text: cleanCell(match[2]!) } : null;
}

function currentSection(headings: Map<number, string>): { section: string; subsection: string | null } {
  const section = headings.get(2) ?? headings.get(1) ?? 'Unsectioned';
  const deeper = [...headings.entries()].filter(([level]) => level > 2).sort((left, right) => right[0] - left[0])[0]?.[1] ?? null;
  return { section, subsection: deeper };
}

function tableKind(role: CatalogSourceRole, section: string, subsection: string | null, headers: string[]): CatalogSourceRecord['sourceKind'] | null {
  const headerSet = new Set(headers);
  const context = (section + ' ' + (subsection ?? '')).toLowerCase();
  if ((headerSet.has('asset-key') || headerSet.has('icon-file')) && (headerSet.has('name') || headerSet.has('display-name'))) return 'derived';
  if (role === 'icon-catalog') return null;
  if (!headerSet.has('asset-id')) return null;
  const major = Number(section.match(/^(\d+)\./)?.[1]);
  if (role === 'primary-catalog' && major >= 3 && major <= 15 && !/iconcatalog import/.test(context)) return 'primary';
  return null;
}

function extractStatus(fields: Record<string, string>): string | null {
  const explicit = fields.status;
  if (explicit) return explicit;
  const values = ['3d', 'model', 'icon', 'anim', 'animation', 'audio', 'vfx', 'data']
    .map((key) => fields[key])
    .filter((value): value is string => Boolean(value));
  return values.length > 0 ? values.join(' / ') : null;
}

function parseTableRows(
  lines: string[],
  startIndex: number,
  role: CatalogSourceRole,
  headings: Map<number, string>,
  issues: CatalogParseIssue[],
  path: string,
  tableHeaderId: string
): { rows: ParsedRow[]; nextIndex: number; ignored: boolean } {
  const headers = splitMarkdownRow(lines[startIndex]!).map(normalizeHeader);
  const location = currentSection(headings);
  const sourceKind = tableKind(role, location.section, location.subsection, headers);
  const rows: ParsedRow[] = [];
  let index = startIndex + 2;
  let ordinal = 0;
  while (index < lines.length && /^\s*\|/.test(lines[index]!)) {
    const cells = splitMarkdownRow(lines[index]!);
    if (isSeparatorRow(cells) || cells.map(normalizeHeader).join('|') === headers.join('|')) {
      index += 1;
      continue;
    }
    ordinal += 1;
    if (sourceKind && cells.length <= CATALOG_LIMITS.maxFieldsPerRow) {
      const rawFields: Record<string, string> = {};
      headers.forEach((header, cellIndex) => {
        const value = cells[cellIndex] ?? '';
        rawFields[header || 'column-' + (cellIndex + 1)] = value.slice(0, CATALOG_LIMITS.maxFieldCharacters);
      });
      const sourceKey = rawFields['asset-id'] || rawFields['asset-key'] || rawFields['icon-file'] || null;
      const displayName = rawFields['display-name'] || rawFields.name || rawFields.faction || rawFields.role || rawFields.type || rawFields.subtype || sourceKey;
      if (displayName) {
        rows.push({
          sourceKind,
          sourceKey,
          displayName,
          tier: rawFields.tier || null,
          sourceStatus: extractStatus(rawFields),
          section: location.section,
          subsection: location.subsection,
          tableHeaderId,
          rowOrdinal: ordinal,
          lineStart: index + 1,
          lineEnd: index + 1,
          rawFields
        });
      }
    } else if (sourceKind) {
      boundedIssue(issues, { code: 'ROW_FIELD_LIMIT', severity: 'error', path, line: index + 1, message: 'The row exceeds the bounded field limit.' });
    }
    index += 1;
  }
  return { rows, nextIndex: index, ignored: sourceKind === null };
}

async function parseDocument(input: CatalogRawDocumentInput, snapshotInput: CatalogSnapshotInput): Promise<ParsedDocument> {
  const bytes = new TextEncoder().encode(input.text);
  const normalizedPath = input.path.replace(/\\/g, '/').replace(/^\.\//, '');
  const contentSha256 = await sha256Bytes(bytes);
  if (snapshotInput.authority === 'git-object') {
    const actualBlobSha = await gitBlobSha1(bytes);
    if (actualBlobSha !== input.gitBlobSha) throw new Error('Catalog document ' + normalizedPath + ' bytes do not match supplied Git blob ' + input.gitBlobSha + '; received ' + actualBlobSha + '.');
  }
  const withoutId: Omit<ConsumerSourceDocument, 'documentId'> = {
    schemaVersion: '2.0',
    path: normalizedPath,
    role: input.role,
    gitBlobSha: input.gitBlobSha ?? null,
    contentSha256,
    byteLength: bytes.byteLength
  };
  const document: ConsumerSourceDocument = {
    ...withoutId,
    documentId: canonicalJsonSha256Sync(documentIdentity({
      repository: snapshotInput.repository,
      branch: snapshotInput.branch,
      commitSha: snapshotInput.commitSha,
      treeSha: snapshotInput.treeSha,
      parserVersion: snapshotInput.parserVersion ?? CATALOG_PARSER_VERSION
    }, withoutId))
  };
  const issues: CatalogParseIssue[] = [];
  if (bytes.byteLength > CATALOG_LIMITS.maxDocumentBytes) {
    return {
      document,
      rows: [],
      ignoredTableCount: 0,
      issues: [{ code: 'DOCUMENT_BYTE_LIMIT', severity: 'error', path: input.path, line: null, message: 'The source document exceeds the 2 MiB parser limit.' }]
    };
  }
  const lines = input.text.split(/\r?\n/);
  if (lines.length > CATALOG_LIMITS.maxLinesPerDocument) {
    return {
      document,
      rows: [],
      ignoredTableCount: 0,
      issues: [{ code: 'DOCUMENT_LINE_LIMIT', severity: 'error', path: input.path, line: null, message: 'The source document exceeds the bounded line limit.' }]
    };
  }
  const rows: ParsedRow[] = [];
  const headings = new Map<number, string>();
  let ignoredTableCount = 0;
  let tableCount = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const heading = headingParts(lines[index]!);
    if (heading) {
      headings.set(heading.level, heading.text);
      for (const level of [...headings.keys()]) if (level > heading.level) headings.delete(level);
      continue;
    }
    const next = lines[index + 1];
    if (/^\s*\|/.test(lines[index]!) && next && isSeparatorRow(splitMarkdownRow(next))) {
      tableCount += 1;
      if (tableCount > CATALOG_LIMITS.maxTablesPerDocument) {
        boundedIssue(issues, { code: 'TABLE_LIMIT', severity: 'error', path: input.path, line: index + 1, message: 'The source exceeds the bounded table limit.' });
        break;
      }
      const tableHeaderId = await canonicalJsonSha256({
        contract: 'asset-forge-markdown-table-header-v1',
        headers: splitMarkdownRow(lines[index]!).map(normalizeHeader)
      });
      const parsed = parseTableRows(lines, index, input.role, headings, issues, input.path, tableHeaderId);
      rows.push(...parsed.rows);
      if (parsed.ignored) ignoredTableCount += 1;
      index = parsed.nextIndex - 1;
    }
  }
  if (input.role === 'icon-catalog') rows.push(...await parseIconChecklist(lines));
  if (input.role === 'secondary-hints') rows.push(...await parseSecondaryHints(lines));
  return { document, rows, ignoredTableCount, issues };
}

async function parseIconChecklist(lines: string[]): Promise<ParsedRow[]> {
  const rows: ParsedRow[] = [];
  const headings = new Map<number, string>();
  let ordinal = 0;
  const headerId = await canonicalJsonSha256({ contract: 'asset-forge-icon-checklist-v1', headers: ['name', 'tier', 'status', 'icon-file', 'prompt'] });
  for (let index = 0; index < lines.length; index += 1) {
    const heading = headingParts(lines[index]!);
    if (heading) {
      headings.set(heading.level, heading.text);
      for (const level of [...headings.keys()]) if (level > heading.level) headings.delete(level);
      continue;
    }
    const match = lines[index]!.match(/^\s*-\s*\[([^\]]*)\]\s+\*\*(.+?)\*\*(?:\s+\(([^)]+)\))?/);
    if (!match) continue;
    ordinal += 1;
    const rawFields: Record<string, string> = {
      name: cleanCell(match[2]!),
      tier: cleanCell(match[3] ?? ''),
      status: /x|✔/i.test(match[1] ?? '') ? 'done' : 'todo'
    };
    let end = index;
    for (let lookahead = index + 1; lookahead < Math.min(lines.length, index + 8); lookahead += 1) {
      const line = lines[lookahead]!;
      if (/^\s*-\s*\[[^\]]*\]\s+\*\*/.test(line) || /^#{1,6}\s+/.test(line)) break;
      const file = line.match(/^\s+-\s+\*\*File\*\*:\s*(.+)$/i);
      const prompt = line.match(/^\s+-\s+\*\*Prompt\*\*:\s*(.+)$/i);
      if (file) rawFields['icon-file'] = cleanCell(file[1]!);
      if (prompt) rawFields.prompt = cleanCell(prompt[1]!);
      end = lookahead;
    }
    const location = currentSection(headings);
    rows.push({
      sourceKind: 'derived',
      sourceKey: rawFields['icon-file'] || null,
      displayName: rawFields.name!,
      tier: rawFields.tier || null,
      sourceStatus: rawFields.status,
      section: location.section,
      subsection: location.subsection,
      tableHeaderId: headerId,
      rowOrdinal: ordinal,
      lineStart: index + 1,
      lineEnd: end + 1,
      rawFields
    });
  }
  return rows;
}

async function parseSecondaryHints(lines: string[]): Promise<ParsedRow[]> {
  const rows: ParsedRow[] = [];
  const headings = new Map<number, string>();
  const headerId = await canonicalJsonSha256({ contract: 'asset-forge-secondary-checklist-v1', headers: ['hint'] });
  let ordinal = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const heading = headingParts(lines[index]!);
    if (heading) {
      headings.set(heading.level, heading.text);
      for (const level of [...headings.keys()]) if (level > heading.level) headings.delete(level);
      continue;
    }
    const match = lines[index]!.match(/^\s{0,2}[-*+]\s+(?:\[[^\]]*\]\s+)?(.+)$/);
    if (!match) continue;
    const displayName = cleanCell(match[1]!.replace(/^\*\*(.+?)\*\*.*/, '$1').replace(/[.:]\s.*$/, ''));
    if (!displayName || /^(owner|status|version|source\/tasklist)$/i.test(displayName)) continue;
    ordinal += 1;
    const location = currentSection(headings);
    rows.push({
      sourceKind: 'secondary-hint',
      sourceKey: null,
      displayName,
      tier: match[1]!.match(/\bT\d+\b/i)?.[0] ?? null,
      sourceStatus: null,
      section: location.section,
      subsection: location.subsection,
      tableHeaderId: headerId,
      rowOrdinal: ordinal,
      lineStart: index + 1,
      lineEnd: index + 1,
      rawFields: { hint: cleanCell(match[1]!) }
    });
  }
  return rows;
}

function exactCompatibleTemplateIds(context: string): string[] {
  return templateRules
    .filter((rule) => rule.pattern.test(context) && supportedTemplateIds.has(rule.templateId))
    .map((rule) => rule.templateId)
    .filter((value, index, values) => values.indexOf(value) === index)
    .sort();
}

function exactTemplateContext(record: CatalogSourceRecord, parserVersion: string): string {
  // A unit equipped with a weapon is not a request to generate that weapon.
  if (parserVersion !== '3.0.0' && (/^TROOP-/i.test(record.sourceKey ?? '') || /\b(cohort|battalion|squadron)\b/i.test(record.displayName))) return '';
  const context = [
    record.displayName,
    record.rawFields['display-name'],
    record.rawFields.name,
    record.rawFields.type,
    record.rawFields.subtype,
    record.rawFields['category-path']
  ].filter(Boolean).join(' ');
  // Preserve 3.0/3.1 lexical evidence. Compound or unspecified polearms have
  // no proven template; neither a simple spear nor an axe is a substitute.
  if (parserVersion === '3.2.0' && /\b(?:halberds?|pole[ -]?(?:axe?s?|arms?))\b/i.test(context)) return '';
  return context;
}

function conceptKey(value: string): string {
  return slugify(value)
    .replace(/(?:^|-)(?:t\d+|tier-?\d+|common|rare|epic|legendary|mythic|ember|iron|crystal|pirate|choir|neutral|stone|steel|wood|wooden|mithril|dragon)(?=-|$)/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function relationshipFor(record: CatalogSourceRecord, facets: CatalogDemandFacet[]): CatalogPhysicalRelationship {
  const context = [record.displayName, record.rawFields.type, record.rawFields.subtype, record.rawFields['category-path']]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (!facets.some((facet) => facet.kind === 'generate-3d')) return 'no-physical-asset';
  if (/\b(?:damaged|destroyed|broken|weathered|ruined|condition|construction stage|collapse)\b/.test(context)) return 'condition-damage-state';
  if (/\b(?:assembly|component|module|kit|set of)\b|\sand\s|\/|,/.test(context)) return 'assembly-component';
  if (/\b(?:greatsword|double-bit|halberd|poleaxe|crossbow|longbow|tower shield|kite shield)\b/.test(context)) return 'structural-direction';
  if (/\b(?:tier|t\d+|faction|ember|iron clan|crystal|recolor|material|stone|steel|wood|mithril|rarity)\b/.test(context)) return 'construction-material-variant';
  return 'canonical-family';
}

function projectBindingsFor(record: CatalogSourceRecord): CatalogProjectBinding[] {
  const bindings: CatalogProjectBinding[] = [];
  if (record.sourceKey) bindings.push({ key: 'source-key', value: record.sourceKey });
  for (const [key, value] of Object.entries(record.rawFields)) {
    if (!value || deliverableColumns.has(key) || key === 'display-name' || key === 'name') continue;
    bindings.push({ key, value });
  }
  return bindings.sort((left, right) => left.key.localeCompare(right.key) || left.value.localeCompare(right.value));
}

function inferredFacetKind(record: CatalogSourceRecord): CatalogFacetKind {
  if (record.normalizedDomain === 'terrain-world') return 'terrain-world';
  if (record.normalizedDomain === 'audio') return 'external-audio';
  if (record.normalizedDomain === 'animation-packs') return 'generate-animation';
  if (record.normalizedDomain === 'vfx-destruction') return 'generate-vfx';
  if (record.normalizedDomain === 'ui-system' || record.normalizedDomain === 'derived-visual-media') return 'derive-2d';
  if (record.normalizedDomain === 'project-data') return 'project-data';
  return 'generate-3d';
}

async function facetsForRecord(record: CatalogSourceRecord): Promise<CatalogDemandFacet[]> {
  const candidates: Array<{ kind: CatalogFacetKind; sourceColumn: string; sourceValue: string; flags: string[] }> = [];
  if (record.sourceKind === 'derived') {
    candidates.push({
      kind: 'derive-2d',
      sourceColumn: record.rawFields['icon-file'] ? 'icon-file' : 'derived-source',
      sourceValue: record.rawFields['icon-file'] || record.sourceStatus || 'derived icon demand',
      flags: ['derived-demand-does-not-create-physical-family']
    });
  } else if (record.sourceKind === 'secondary-hint') {
    candidates.push({
      kind: inferredFacetKind(record),
      sourceColumn: 'hint',
      sourceValue: record.rawFields.hint ?? record.displayName,
      flags: ['secondary-hint-non-authoritative']
    });
  } else {
    for (const [column, value] of Object.entries(record.rawFields)) {
      const configured = deliverableColumns.get(column);
      if (!configured || !value || /^(?:n\/?a|none|-|opt)$/i.test(value)) continue;
      const kind = configured === 'generate-3d' && record.normalizedDomain === 'terrain-world' ? 'terrain-world' : configured;
      candidates.push({
        kind,
        sourceColumn: column,
        sourceValue: value,
        flags: /^(?:done|supported|available)$/i.test(value) ? ['source-status-is-not-acceptance'] : []
      });
    }
    const integrationEvidence = Object.values(record.rawFields).join(' ');
    if (/\b(?:prefab|scriptableobject|unity|unreal|runtime link|assets\/data)\b/i.test(integrationEvidence)) {
      candidates.push({
        kind: 'project-integration',
        sourceColumn: 'row-evidence',
        sourceValue: integrationEvidence.slice(0, CATALOG_LIMITS.maxFieldCharacters),
        flags: ['project-specific-integration']
      });
    }
    if (candidates.length === 0) candidates.push({
      kind: inferredFacetKind(record),
      sourceColumn: 'classification',
      sourceValue: record.displayName,
      flags: ['deliverable-not-explicit']
    });
  }

  const unique = new Map<string, typeof candidates[number]>();
  for (const candidate of candidates) unique.set(candidate.kind + ':' + candidate.sourceColumn, candidate);
  const facets: CatalogDemandFacet[] = [];
  for (const candidate of [...unique.values()].sort((left, right) => left.kind.localeCompare(right.kind) || left.sourceColumn.localeCompare(right.sourceColumn))) {
    const identity = {
      contract: 'asset-forge-catalog-demand-facet-v1',
      recordId: record.id,
      kind: candidate.kind,
      sourceColumn: candidate.sourceColumn
    };
    const normalizedFacetHash = await canonicalJsonSha256({
      ...identity,
      sourceValue: normalizeText(candidate.sourceValue),
      flags: [...candidate.flags].sort()
    });
    facets.push({
      schemaVersion: '1.0',
      id: await canonicalJsonSha256(identity),
      snapshotId: record.snapshotId,
      recordId: record.id,
      kind: candidate.kind,
      sourceColumn: candidate.sourceColumn,
      sourceValue: candidate.sourceValue,
      normalizedFacetHash,
      flags: [...candidate.flags].sort()
    });
  }
  return facets;
}

function recordFlags(row: ParsedRow, domain: NormalizedDomain): string[] {
  const context = (row.displayName + ' ' + Object.values(row.rawFields).join(' ')).toLowerCase();
  const flags: string[] = [];
  if (row.sourceKind === 'derived') flags.push('derived-demand');
  if (row.sourceKind === 'secondary-hint') flags.push('secondary-hint-non-authoritative');
  if (/\b(?: and |\/|,)\b/.test(' ' + row.displayName + ' ')) flags.push('multi-object-review');
  if (/\b(?:urp|standard shader|legacy renderer)\b/.test(context)) flags.push('stale-renderer-reference');
  if (/\b(?:ui-only|icon-only|no 3d)\b/.test(context)) flags.push('no-physical-asset');
  if (/\b(?:scriptableobject|data table|assets\/data)\b/.test(context)) flags.push('project-data-evidence');
  if (domain === 'terrain-world') flags.push('terrain-world-exclusion');
  if (domain === 'unclassified') flags.push('manual-classification-required');
  return [...new Set(flags)].sort();
}

async function materializeRecords(
  parsed: ParsedDocument[],
  snapshot: ConsumerSourceSnapshot
): Promise<CatalogSourceRecord[]> {
  const records: CatalogSourceRecord[] = [];
  const occurrences = new Map<string, number>();
  for (const parsedDocument of parsed.sort((left, right) => left.document.path.localeCompare(right.document.path))) {
    for (const row of parsedDocument.rows) {
      const baseIdentity = {
        contract: 'asset-forge-catalog-source-record-v3',
        snapshotId: snapshot.snapshotId,
        repository: snapshot.repository,
        path: parsedDocument.document.path,
        sourceKind: row.sourceKind,
        sourceKey: row.sourceKey ? normalizeText(row.sourceKey).toLowerCase() : null,
        fallbackSection: row.sourceKey ? null : row.section,
        fallbackName: row.sourceKey ? null : conceptKey(row.displayName)
      };
      const occurrenceKey = canonicalJson(baseIdentity);
      const occurrence = (occurrences.get(occurrenceKey) ?? 0) + 1;
      occurrences.set(occurrenceKey, occurrence);
      const id = await canonicalJsonSha256({ ...baseIdentity, occurrence });
      const context = row.displayName + ' ' + Object.values(row.rawFields).join(' ');
      const normalizedDomain = inferDomain(context);
      const normalizedRowHash = await canonicalJsonSha256({
        contract: 'asset-forge-catalog-normalized-row-v2',
        sourceKind: row.sourceKind,
        sourceKey: row.sourceKey,
        displayName: normalizeText(row.displayName),
        tier: row.tier,
        sourceStatus: row.sourceStatus,
        rawFields: row.rawFields
      });
      records.push({
        schemaVersion: '2.0',
        id,
        snapshotId: snapshot.snapshotId,
        documentId: parsedDocument.document.documentId,
        sourceKind: row.sourceKind,
        sourceKey: row.sourceKey,
        displayName: row.displayName,
        normalizedDomain,
        sourceStatus: row.sourceStatus,
        tier: row.tier,
        location: {
          repository: snapshot.repository,
          branch: snapshot.branch,
          commitSha: snapshot.commitSha,
          treeSha: snapshot.treeSha,
          path: parsedDocument.document.path,
          blobSha: parsedDocument.document.gitBlobSha,
          byteLength: parsedDocument.document.byteLength,
          section: row.section,
          subsection: row.subsection,
          tableHeaderId: row.tableHeaderId,
          rowOrdinal: row.rowOrdinal,
          lineStart: row.lineStart,
          lineEnd: row.lineEnd
        },
        rawFields: row.rawFields,
        normalizedRowHash,
        flags: recordFlags(row, normalizedDomain),
        confidence: row.sourceKind === 'primary' && normalizedDomain !== 'unclassified' ? 'high' : row.sourceKind === 'secondary-hint' ? 'low' : 'medium',
        presence: 'current'
      });
      if (records.length > CATALOG_LIMITS.maxRecords) throw new Error('Catalog record limit exceeded.');
    }
  }
  markDuplicateGroups(records);
  return records.sort((left, right) => left.id.localeCompare(right.id));
}

function markDuplicateGroups(records: CatalogSourceRecord[]): void {
  const bySourceKey = new Map<string, CatalogSourceRecord[]>();
  const byConcept = new Map<string, CatalogSourceRecord[]>();
  for (const record of records) {
    if (record.sourceKey) {
      const key = record.sourceKey.toLowerCase();
      bySourceKey.set(key, [...(bySourceKey.get(key) ?? []), record]);
    }
    const concept = conceptKey(record.displayName);
    if (concept) byConcept.set(concept, [...(byConcept.get(concept) ?? []), record]);
  }
  const add = (record: CatalogSourceRecord, flag: string) => {
    if (!record.flags.includes(flag)) record.flags = [...record.flags, flag].sort();
  };
  for (const group of bySourceKey.values()) {
    if (group.length < 2) continue;
    group.forEach((record) => add(record, 'duplicate-source-id'));
    if (new Set(group.map((record) => conceptKey(record.displayName))).size > 1) group.forEach((record) => add(record, 'source-id-name-conflict'));
  }
  for (const group of byConcept.values()) {
    if (group.length < 2) continue;
    group.forEach((record) => add(record, 'possible-duplicate-alias'));
    if (new Set(group.map((record) => record.tier).filter(Boolean)).size > 1) group.forEach((record) => add(record, 'same-concept-across-tiers'));
  }
}

export function compatibleCatalogTemplates(record: CatalogSourceRecord, kind: CatalogFacetKind, parserVersion: string): string[] {
  return kind === 'generate-3d'
    ? exactCompatibleTemplateIds(exactTemplateContext(record, parserVersion))
    : [];
}

async function capabilityForFacet(record: CatalogSourceRecord, facet: CatalogDemandFacet, parserVersion: string): Promise<CatalogCapabilityState> {
  const compatibleTemplateIds = compatibleCatalogTemplates(record, facet.kind, parserVersion);
  const state: CatalogCapabilityState['state'] = facet.kind === 'generate-3d'
    ? compatibleTemplateIds.length > 0 ? 'requires-template-selection' : 'unsupported'
    : ['external-audio', 'project-integration', 'terrain-world'].includes(facet.kind)
      ? 'external-pipeline'
      : facet.kind === 'project-data' ? 'not-applicable' : 'planning-only';
  const reason = facet.kind === 'generate-3d'
    ? compatibleTemplateIds.length > 0
      ? 'An exact declared compatibility exists, but a reviewer must explicitly select the generator template.'
      : 'No exact declared generator template is compatible with this physical demand.'
    : facet.kind === 'project-data'
      ? 'Project data is retained as evidence and bindings, not generated geometry.'
      : 'This facet is outside the currently proven physical generator path.';
  const withoutIdentity: Omit<CatalogCapabilityState, 'id' | 'canonicalHash'> = {
    schemaVersion: '2.0',
    snapshotId: facet.snapshotId,
    facetId: facet.id,
    state,
    compatibleTemplateIds,
    templateEvidence: compatibleTemplateIds.map(catalogTemplateEvidence),
    reason,
    technicalValidity: 'unverified',
    humanApproval: 'pending',
    engineAcceptance: 'pending',
    projectAcceptance: 'pending'
  };
  const canonicalHash = canonicalJsonSha256Sync(capabilityIdentity(withoutIdentity));
  return { ...withoutIdentity, id: canonicalHash, canonicalHash };
}

async function mappingsForRecords(
  records: CatalogSourceRecord[],
  facets: CatalogDemandFacet[],
  capabilities: CatalogCapabilityState[]
): Promise<CatalogPhysicalMapping[]> {
  const facetsByRecord = new Map<string, CatalogDemandFacet[]>();
  for (const facet of facets) facetsByRecord.set(facet.recordId, [...(facetsByRecord.get(facet.recordId) ?? []), facet]);
  const capabilityByFacet = new Map(capabilities.map((capability) => [capability.facetId, capability]));
  const primaryByConcept = new Map<string, CatalogSourceRecord>();
  for (const record of records) if (record.sourceKind === 'primary') {
    const key = conceptKey(record.displayName);
    if (key && !primaryByConcept.has(key)) primaryByConcept.set(key, record);
  }
  const mappings: CatalogPhysicalMapping[] = [];
  for (const record of records) {
    const recordFacets = facetsByRecord.get(record.id) ?? [];
    const linkedPrimary = record.sourceKind === 'derived' ? primaryByConcept.get(conceptKey(record.displayName)) : undefined;
    const relationship = linkedPrimary ? 'project-only-alias-binding' : relationshipFor(record, recordFacets);
    const physicalRecord = linkedPrimary ?? record;
    const physicalFacets = facetsByRecord.get(physicalRecord.id) ?? [];
    const exactTemplateIds = physicalFacets
      .filter((facet) => facet.kind === 'generate-3d')
      .flatMap((facet) => capabilityByFacet.get(facet.id)?.compatibleTemplateIds ?? []);
    const proposedFamilySlug = relationship === 'no-physical-asset' || relationship === 'unresolved'
      ? null
      : exactTemplateIds.length === 1
        ? slugify(physicalRecord.normalizedDomain + '-' + exactTemplateIds[0])
        : proposeFamilySlug(conceptKey(physicalRecord.displayName), physicalRecord.normalizedDomain);
    const recordIds = linkedPrimary ? [linkedPrimary.id, record.id].sort() : [record.id];
    const mappingFacetIds = [...new Set([...recordFacets, ...(linkedPrimary ? physicalFacets : [])].map((facet) => facet.id))].sort();
    const withoutIdentity: Omit<CatalogPhysicalMapping, 'id' | 'canonicalHash'> = {
      schemaVersion: '2.0',
      snapshotId: record.snapshotId,
      recordIds,
      facetIds: mappingFacetIds,
      relationship,
      proposedFamilySlug,
      parentFamilySlug: relationship === 'child-family' ? proposedFamilySlug : null,
      variantKey: relationship === 'construction-material-variant' || relationship === 'condition-damage-state' ? conceptKey(record.displayName).slice(0, 128) : null,
      componentKey: relationship === 'assembly-component' ? conceptKey(record.displayName).slice(0, 128) : null,
      projectBindings: projectBindingsFor(record),
      flags: [...record.flags].sort(),
      confidence: record.confidence,
      selectedTemplateId: null,
      capabilityId: null,
      supersedesMappingId: null
    };
    const canonicalHash = canonicalJsonSha256Sync(mappingIdentity(withoutIdentity));
    mappings.push({ ...withoutIdentity, id: canonicalHash, canonicalHash });
  }
  return mappings.sort((left, right) => left.id.localeCompare(right.id));
}

async function emptyLedger(snapshotId: string, decisions: CatalogMappingDecision[] = []): Promise<CatalogMappingLedger> {
  const ordered = [...decisions].sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
  return {
    schemaVersion: '2.0',
    id: ledgerId(snapshotId),
    snapshotId,
    decisions: ordered,
    ledgerHash: ledgerHash(snapshotId, ordered)
  };
}

async function createSnapshot(input: CatalogSnapshotInput, documents: ConsumerSourceDocument[]): Promise<ConsumerSourceSnapshot> {
  const orderedDocuments = [...documents].sort((left, right) => left.path.localeCompare(right.path));
  const withoutHashes: Omit<ConsumerSourceSnapshot, 'snapshotId' | 'manifestSha256'> = {
    schemaVersion: '2.0',
    parserVersion: input.parserVersion ?? CATALOG_PARSER_VERSION,
    authority: input.authority,
    authorityEvidence: {
      byteVerification: input.authority === 'git-object' ? 'git-blob-sha1' : 'sha256-content',
      repositoryAttestation: input.authority === 'git-object' ? 'external-unverified' : 'not-applicable'
    },
    repository: input.repository,
    branch: input.branch,
    commitSha: input.commitSha,
    treeSha: input.treeSha,
    documents: orderedDocuments
  };
  return {
    ...withoutHashes,
    snapshotId: canonicalJsonSha256Sync(snapshotIdentity(withoutHashes)),
    manifestSha256: canonicalJsonSha256Sync(manifestIdentity(withoutHashes))
  };
}

function assertSnapshotInput(input: CatalogSnapshotInput): void {
  if (!input.repository.trim() || !input.branch.trim()) throw new Error('Catalog source repository and branch labels are required.');
  if (input.repository !== input.repository.trim() || input.branch !== input.branch.trim()
    || /:\/\/|@|\\|[?#]|^[a-z]:|^\//i.test(input.repository)
    || /:\/\/|@\{|\\|[?#]|^\//i.test(input.branch)
    || input.repository.split('/').includes('..') || input.branch.split('/').includes('..')) {
    throw new Error('Catalog source repository and branch must be portable labels without credentials, URLs, absolute paths, or parent traversal.');
  }
  if (input.documents.length === 0 || input.documents.length > CATALOG_LIMITS.maxDocuments) throw new Error('Catalog source document count is outside the supported bounds.');
  // Only these executable implementations are registered. 3.0.0 retains its
  // original lexical classifier for historical replay; 3.1.0 excludes units,
  // and 3.2.0 additionally excludes unsupported compound/unspecified polearms.
  if (!['3.0.0', '3.1.0', CATALOG_PARSER_VERSION].includes(input.parserVersion ?? CATALOG_PARSER_VERSION)) throw new Error('Catalog parserVersion has no registered implementation.');
  const normalizedPaths = input.documents.map((document) => document.path.replace(/\\/g, '/').toLowerCase());
  if (input.documents.some((document) => document.path.includes('\\'))) throw new Error('Catalog source paths must not contain backslash aliases.');
  if (new Set(normalizedPaths).size !== normalizedPaths.length) throw new Error('Catalog source paths must be case-insensitively unique.');
  if (normalizedPaths.some((path) => !path || /^[a-z]:|^\/|(?:^|\/)\.\.(?:\/|$)/i.test(path))) throw new Error('Catalog source paths must be portable relative paths.');
  if (input.authority === 'git-object') {
    if (!/^[a-f0-9]{40}$/.test(input.commitSha ?? '') || !/^[a-f0-9]{40}$/.test(input.treeSha ?? '')) {
      throw new Error('Git-object catalog snapshots require exact 40-character commit and tree SHAs.');
    }
    if (input.documents.some((document) => !/^[a-f0-9]{40}$/.test(document.gitBlobSha ?? ''))) {
      throw new Error('Git-object catalog documents require exact 40-character blob SHAs.');
    }
  }
}

function diffEntry(priorRecordIds: string[], currentRecordIds: string[], reason: string): CatalogSnapshotDiffEntry {
  return {
    priorRecordIds: [...priorRecordIds].sort(),
    currentRecordIds: [...currentRecordIds].sort(),
    reason
  };
}

async function createSnapshotDiff(
  fromSnapshotId: string,
  toSnapshotId: string,
  fromParserVersion: string,
  toParserVersion: string,
  prior: CatalogSourceRecord[],
  current: CatalogSourceRecord[]
): Promise<CatalogSnapshotDiff> {
  const keyed = (source: CatalogSourceRecord[]) => {
    const result = new Map<string, CatalogSourceRecord>();
    const occurrences = new Map<string, number>();
    for (const record of source.filter((item) => item.presence === 'current').sort((left, right) =>
      left.location.path.localeCompare(right.location.path) || left.location.rowOrdinal - right.location.rowOrdinal)) {
      const base = canonicalJson({
        repository: record.location.repository,
        path: record.location.path,
        sourceKind: record.sourceKind,
        sourceKey: record.sourceKey ? normalizeText(record.sourceKey).toLowerCase() : null,
        fallbackSection: record.sourceKey ? null : record.location.section,
        fallbackName: record.sourceKey ? null : conceptKey(record.displayName)
      });
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      result.set(base + '#' + occurrence, record);
    }
    return result;
  };
  const priorByKey = keyed(prior);
  const currentByKey = keyed(current);
  const priorById = new Map(prior.filter((record) => record.presence === 'current').map((record) => [record.id, record]));
  const currentById = new Map(current.map((record) => [record.id, record]));
  const added: CatalogSnapshotDiffEntry[] = [];
  const removed: CatalogSnapshotDiffEntry[] = [];
  const changed: CatalogSnapshotDiffEntry[] = [];
  const unchanged: CatalogSnapshotDiffEntry[] = [];
  for (const [key, record] of currentByKey) {
    const previous = priorByKey.get(key);
    if (!previous) added.push(diffEntry([], [record.id], 'Stable source identity appears only in the later snapshot.'));
    else if (previous.normalizedRowHash === record.normalizedRowHash) unchanged.push(diffEntry([previous.id], [record.id], 'Stable source identity and normalized row hash are unchanged.'));
    else changed.push(diffEntry([previous.id], [record.id], 'Stable source identity remains while normalized source fields changed.'));
  }
  for (const [key, record] of priorByKey) {
    if (!currentByKey.has(key)) removed.push(diffEntry([record.id], [], 'Stable source identity is absent from the later snapshot.'));
  }

  const addedRecords = added.map((entry) => currentById.get(entry.currentRecordIds[0]!)!).filter(Boolean);
  const removedRecords = removed.map((entry) => priorById.get(entry.priorRecordIds[0]!)!).filter(Boolean);
  const probableRenames: CatalogSnapshotDiffEntry[] = [];
  for (const before of removedRecords) {
    const after = addedRecords.find((candidate) =>
      candidate.location.path === before.location.path
      && candidate.location.tableHeaderId === before.location.tableHeaderId
      && candidate.location.rowOrdinal === before.location.rowOrdinal
      && candidate.normalizedDomain === before.normalizedDomain);
    if (after) probableRenames.push(diffEntry([before.id], [after.id], 'Table position and domain are stable while the source identity changed; review as a probable rename.'));
  }

  const aliases: CatalogSnapshotDiffEntry[] = [];
  const currentConcepts = new Map<string, CatalogSourceRecord[]>();
  for (const record of current) {
    const key = conceptKey(record.displayName);
    if (key) currentConcepts.set(key, [...(currentConcepts.get(key) ?? []), record]);
  }
  for (const [key, group] of currentConcepts) {
    if (group.length > 1) aliases.push(diffEntry([], group.map((record) => record.id), 'Multiple current records normalize to concept ' + key + '.'));
  }

  const priorConcepts = new Map<string, CatalogSourceRecord[]>();
  for (const record of priorById.values()) {
    const key = conceptKey(record.displayName);
    if (key) priorConcepts.set(key, [...(priorConcepts.get(key) ?? []), record]);
  }
  const splits: CatalogSnapshotDiffEntry[] = [];
  const combined: CatalogSnapshotDiffEntry[] = [];
  for (const key of new Set([...priorConcepts.keys(), ...currentConcepts.keys()])) {
    const before = priorConcepts.get(key) ?? [];
    const after = currentConcepts.get(key) ?? [];
    if (before.length === 1 && after.length > 1) splits.push(diffEntry(before.map((record) => record.id), after.map((record) => record.id), 'One prior concept now has multiple source records.'));
    if (before.length > 1 && after.length === 1) combined.push(diffEntry(before.map((record) => record.id), after.map((record) => record.id), 'Multiple prior records now resolve to one source concept.'));
  }

  const identity: Omit<CatalogSnapshotDiff, 'id' | 'diffHash'> = {
    schemaVersion: '2.0',
    fromSnapshotId,
    toSnapshotId,
    fromParserVersion,
    toParserVersion,
    added,
    removed,
    changed,
    probableRenames,
    aliases,
    splits,
    combined,
    unchanged
  };
  const diffHash = canonicalJsonSha256Sync(diffIdentity(identity));
  return {
    schemaVersion: '2.0',
    id: diffId(fromSnapshotId, toSnapshotId),
    fromSnapshotId,
    toSnapshotId,
    fromParserVersion,
    toParserVersion,
    added,
    removed,
    changed,
    probableRenames,
    aliases,
    splits,
    combined,
    unchanged,
    diffHash
  };
}

function latestDecisionMap(ledgers: CatalogMappingLedger[]): Map<string, CatalogMappingDecision> {
  const result = new Map<string, CatalogMappingDecision>();
  for (const ledger of ledgers) {
    for (const decision of ledger.decisions) {
      const existing = result.get(decision.mappingId);
      if (!existing || decision.sequence > existing.sequence) result.set(decision.mappingId, decision);
    }
  }
  return result;
}

async function reconcileCatalogIntake(
  previous: CatalogIntakeState,
  snapshot: ConsumerSourceSnapshot,
  records: CatalogSourceRecord[],
  facets: CatalogDemandFacet[],
  capabilities: CatalogCapabilityState[],
  mappings: CatalogPhysicalMapping[],
  parseResult: CatalogParseResult
): Promise<CatalogIntakeState> {
  if (previous.snapshots.some((item) => item.snapshotId === snapshot.snapshotId)) return structuredClone(previous);
  const previousActiveRecords = previous.records.filter((record) => record.presence === 'current');
  const currentIds = new Set(records.map((record) => record.id));
  const absent = previous.records
    .filter((record) => !currentIds.has(record.id))
    .map((record) => record.presence === 'absent' ? record : { ...record, presence: 'absent' as const });
  const reconciledRecords = [...records, ...absent].sort((left, right) => left.id.localeCompare(right.id));

  const reconciledFacets = [...facets, ...previous.facets].sort((left, right) => left.id.localeCompare(right.id));
  const reconciledMappings = [...mappings, ...previous.mappings].sort((left, right) => left.id.localeCompare(right.id));
  const reconciledCapabilities = [...capabilities, ...previous.capabilities].sort((left, right) => left.id.localeCompare(right.id));
  const currentLedger = await emptyLedger(snapshot.snapshotId);
  const priorSnapshotId = previous.activeSnapshotId;
  const diff = priorSnapshotId
    ? await createSnapshotDiff(
      priorSnapshotId,
      snapshot.snapshotId,
      previous.snapshots.find((item) => item.snapshotId === priorSnapshotId)!.parserVersion,
      snapshot.parserVersion,
      previousActiveRecords,
      records
    )
    : null;
  return {
    schemaVersion: '3.0',
    kind: 'asset-forge-catalog-source',
    snapshots: [...previous.snapshots, snapshot],
    activeSnapshotId: snapshot.snapshotId,
    records: reconciledRecords,
    facets: reconciledFacets,
    capabilities: reconciledCapabilities,
    mappings: reconciledMappings,
    ledgers: [...previous.ledgers, currentLedger],
    diffs: diff ? [...previous.diffs, diff] : [...previous.diffs],
    parseResults: [...previous.parseResults, parseResult],
    legacyRecords: [...previous.legacyRecords]
  };
}

export async function parseCatalogSnapshot(
  input: CatalogSnapshotInput,
  previous: CatalogIntakeState = createEmptyCatalogIntake()
): Promise<CatalogIntakeState> {
  assertSnapshotInput(input);
  assertCatalogIntake(previous);
  const parsed = await Promise.all(input.documents.map((document) => parseDocument(document, input)));
  const snapshot = await createSnapshot(input, parsed.map((item) => item.document));
  if (previous.snapshots.some((item) => item.snapshotId === snapshot.snapshotId)) return structuredClone(previous);
  const records = await materializeRecords(parsed, snapshot);
  const facets = (await Promise.all(records.map(facetsForRecord))).flat();
  if (facets.length > CATALOG_LIMITS.maxFacets) throw new Error('Catalog facet limit exceeded.');
  facets.sort((left, right) => left.id.localeCompare(right.id));
  const recordsById = new Map(records.map((record) => [record.id, record]));
  const capabilities = await Promise.all(facets.map((facet) => capabilityForFacet(recordsById.get(facet.recordId)!, facet, snapshot.parserVersion)));
  capabilities.sort((left, right) => left.id.localeCompare(right.id));
  const mappings = await mappingsForRecords(records, facets, capabilities);
  const issues = parsed.flatMap((item) => item.issues);
  const counts = {
    recordCount: records.length,
    facetCount: facets.length,
    primaryCount: records.filter((record) => record.sourceKind === 'primary').length,
    secondaryCount: records.filter((record) => record.sourceKind === 'secondary-hint').length,
    derivedCount: records.filter((record) => record.sourceKind === 'derived').length,
    ignoredTableCount: parsed.reduce((total, item) => total + item.ignoredTableCount, 0)
  };
  const semanticHash = parseSemanticHash(snapshot.snapshotId, snapshot.parserVersion, records, facets, capabilities, mappings);
  const parseResult: CatalogParseResult = {
    schemaVersion: '2.0',
    snapshotId: snapshot.snapshotId,
    parserVersion: snapshot.parserVersion,
    status: issues.some((issue) => issue.severity === 'error') ? records.length > 0 ? 'partial' : 'failed' : 'complete',
    ...counts,
    issues,
    semanticHash
  };
  const next = await reconcileCatalogIntake(previous, snapshot, records, facets, capabilities, mappings, parseResult);
  assertCatalogIntake(next);
  return next;
}

export async function selectCatalogTemplate(
  intake: CatalogIntakeState,
  mappingId: string,
  templateId: string
): Promise<CatalogIntakeState> {
  assertCatalogIntake(intake);
  if (!activeCatalogMappings(intake).some((mapping) => mapping.id === mappingId)) throw new Error('Historical proposals cannot be edited. Select the active proposal.');
  const mapping = intake.mappings.find((item) => item.id === mappingId);
  if (!mapping) throw new Error('Catalog mapping was not found.');
  if (['no-physical-asset', 'unresolved', 'project-only-alias-binding'].includes(mapping.relationship)) {
    throw new Error('This mapping cannot select a physical generator template.');
  }
  const targetFacetIds = new Set(mapping.facetIds);
  const targetCapabilities = intake.capabilities.filter((capability) => targetFacetIds.has(capability.facetId));
  const physical = targetCapabilities.find((capability) => intake.facets.find((facet) => facet.id === capability.facetId)?.kind === 'generate-3d');
  if (!physical || !physical.compatibleTemplateIds.includes(templateId)) {
    throw new Error('The selected template is not in the exact declared compatibility set for this mapping.');
  }
  if (latestCatalogDisposition(intake, mappingId) === 'accepted') {
    throw new Error('An accepted proposal is read-only until its decision is explicitly superseded.');
  }
  const next = structuredClone(intake);
  const withoutIdentity: Omit<CatalogPhysicalMapping, 'id' | 'canonicalHash'> = {
    ...mapping,
    selectedTemplateId: templateId,
    capabilityId: physical.id,
    supersedesMappingId: mapping.id
  };
  const { id: _mappingId, canonicalHash: _mappingHash, ...mutable } = withoutIdentity as CatalogPhysicalMapping;
  void _mappingId;
  void _mappingHash;
  const canonicalHash = canonicalJsonSha256Sync(mappingIdentity(mutable));
  if (!next.mappings.some((item) => item.id === canonicalHash)) next.mappings.push({ ...mutable, id: canonicalHash, canonicalHash });
  next.mappings.sort((left, right) => left.id.localeCompare(right.id));
  assertCatalogIntake(next);
  return next;
}

export async function reviseCatalogMapping(
  intake: CatalogIntakeState,
  mappingId: string,
  patch: Partial<Pick<CatalogPhysicalMapping,
    'relationship' | 'proposedFamilySlug' | 'parentFamilySlug' | 'variantKey' | 'componentKey' | 'confidence'>>
): Promise<CatalogIntakeState> {
  assertCatalogIntake(intake);
  if (!activeCatalogMappings(intake).some((mapping) => mapping.id === mappingId)) throw new Error('Historical proposals cannot be edited. Select the active proposal.');
  const disposition = latestCatalogDisposition(intake, mappingId);
  if (disposition === 'accepted') {
    throw new Error('Supersede the accepted decision before revising this mapping proposal.');
  }
  const next = structuredClone(intake);
  const mapping = next.mappings.find((item) => item.id === mappingId);
  if (!mapping) throw new Error('Catalog mapping was not found.');
  if (mapping.recordIds.some((id) => intake.records.find((record) => record.id === id)?.sourceKind === 'derived')
    && patch.relationship && !['no-physical-asset', 'project-only-alias-binding', 'unresolved'].includes(patch.relationship)) {
    throw new Error('Derived/source alias proposals remain non-physical; review the separately linked primary proposal for generation.');
  }
  const revised = { ...mapping, ...patch, supersedesMappingId: mapping.id };
  for (const field of ['proposedFamilySlug', 'parentFamilySlug'] as const) {
    const value = revised[field];
    revised[field] = value ? slugify(value) || null : null;
  }
  for (const field of ['variantKey', 'componentKey'] as const) {
    const value = revised[field];
    revised[field] = value ? normalizeText(value).slice(0, 128) : null;
  }
  if (revised.relationship === 'no-physical-asset' || revised.relationship === 'unresolved') {
    revised.proposedFamilySlug = null; revised.parentFamilySlug = null; revised.variantKey = null; revised.componentKey = null;
    revised.selectedTemplateId = null; revised.capabilityId = null;
  } else if (revised.relationship === 'canonical-family' || revised.relationship === 'structural-direction' || revised.relationship === 'project-only-alias-binding') {
    revised.parentFamilySlug = null; revised.variantKey = null; revised.componentKey = null;
  } else if (revised.relationship === 'child-family') {
    revised.variantKey = null; revised.componentKey = null;
  } else if (revised.relationship === 'construction-material-variant' || revised.relationship === 'condition-damage-state') {
    revised.parentFamilySlug = null; revised.componentKey = null;
  } else if (revised.relationship === 'assembly-component') {
    revised.parentFamilySlug = null; revised.variantKey = null;
  }
  const { id: _revisedId, canonicalHash: _revisedHash, ...bare } = revised;
  void _revisedId;
  void _revisedHash;
  const canonicalHash = canonicalJsonSha256Sync(mappingIdentity(bare));
  if (!next.mappings.some((item) => item.id === canonicalHash)) next.mappings.push({ ...bare, id: canonicalHash, canonicalHash });
  next.mappings.sort((left, right) => left.id.localeCompare(right.id));
  assertCatalogIntake(next);
  return next;
}

export async function recordCatalogDecisions(
  intake: CatalogIntakeState,
  mappingIds: string[],
  disposition: Extract<CatalogMappingDisposition, 'accepted' | 'rejected' | 'deferred' | 'superseded'>,
  rationale: string
): Promise<CatalogIntakeState> {
  assertCatalogIntake(intake);
  if (!intake.activeSnapshotId) throw new Error('No active source snapshot is available for mapping review.');
  const activeSnapshotId = intake.activeSnapshotId;
  const uniqueMappingIds = [...new Set(mappingIds)].sort();
  if (uniqueMappingIds.length === 0) throw new Error('At least one mapping must be selected.');
  const mappings = new Map(intake.mappings.map((mapping) => [mapping.id, mapping]));
  const mappingSet = new Set(mappings.keys());
  if (uniqueMappingIds.some((id) => !mappingSet.has(id))) throw new Error('Mapping review includes an unknown mapping.');
  const activeIds = new Set(activeCatalogMappings(intake).map((mapping) => mapping.id));
  if (uniqueMappingIds.some((id) => !activeIds.has(id))) throw new Error('Historical proposals are read-only; review must target exact active proposals.');
  if (disposition !== 'superseded' && uniqueMappingIds.some((id) => latestCatalogDisposition(intake, id) === 'accepted')) throw new Error('Accepted decisions require explicit supersession before further review.');
  if (uniqueMappingIds.some((id) => mappings.get(id)?.snapshotId !== activeSnapshotId)) throw new Error('Mapping review must stay within the active snapshot.');
  if (disposition === 'accepted') {
    for (const mappingId of uniqueMappingIds) {
      const mapping = mappings.get(mappingId)!;
      if (mapping.relationship !== 'no-physical-asset' && mapping.relationship !== 'unresolved' && !mapping.proposedFamilySlug) {
        throw new Error('Accepted physical mappings require an explicit family slug.');
      }
      if (mapping.relationship === 'child-family' && !mapping.parentFamilySlug) throw new Error('Accepted child-family mappings require an explicit parent family slug.');
      if (['construction-material-variant', 'condition-damage-state'].includes(mapping.relationship) && !mapping.variantKey) {
        throw new Error('Accepted variant/state mappings require an explicit variant key.');
      }
      if (mapping.relationship === 'assembly-component' && !mapping.componentKey) throw new Error('Accepted assembly-component mappings require an explicit component key.');
      if (mapping.selectedTemplateId !== null) {
        if (!mapping.capabilityId) throw new Error('Selected templates require exact capability evidence.');
        const capability = intake.capabilities.find((item) => item.id === mapping.capabilityId);
        if (!capability || !capability.compatibleTemplateIds.includes(mapping.selectedTemplateId)) throw new Error('Accepted mapping template evidence is outside the exact compatibility set.');
      }
    }
  }
  const next = structuredClone(intake);
  let ledger = next.ledgers.find((item) => item.snapshotId === activeSnapshotId);
  if (!ledger) {
    ledger = await emptyLedger(activeSnapshotId);
    next.ledgers.push(ledger);
  }
  let sequence = Math.max(0, ...ledger.decisions.map((decision) => decision.sequence));
  for (const mappingId of uniqueMappingIds) {
    const prior = [...ledger.decisions].reverse().find((decision) => decision.mappingId === mappingId);
    sequence += 1;
    const mapping = mappings.get(mappingId)!;
    const capability = mapping.capabilityId ? intake.capabilities.find((item) => item.id === mapping.capabilityId) ?? null : null;
    const withoutId: Omit<CatalogMappingDecision, 'id'> = {
      schemaVersion: '2.0',
      snapshotId: activeSnapshotId,
      mappingId,
      mappingCanonicalHash: mapping.canonicalHash,
      recordEvidence: mapping.recordIds.map((recordId) => {
        const record = intake.records.find((item) => item.id === recordId)!;
        return { recordId, normalizedRowHash: record.normalizedRowHash, canonicalHash: canonicalJsonSha256Sync({ ...record, presence: 'current' }) };
      }).sort((left, right) => left.recordId.localeCompare(right.recordId)),
      facetEvidence: mapping.facetIds.map((facetId) => {
        const facet = intake.facets.find((item) => item.id === facetId)!;
        return { facetId, normalizedFacetHash: facet.normalizedFacetHash };
      }).sort((left, right) => left.facetId.localeCompare(right.facetId)),
      selectedTemplateId: mapping.selectedTemplateId,
      capabilityId: mapping.capabilityId,
      capabilityCanonicalHash: capability?.canonicalHash ?? null,
      disposition,
      rationale: normalizeText(rationale),
      sequence,
      supersedesDecisionId: prior?.id ?? null
    };
    ledger.decisions.push({ ...withoutId, id: canonicalJsonSha256Sync(decisionIdentity(withoutId)) });
  }
  ledger.decisions.sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
  ledger.ledgerHash = ledgerHash(ledger.snapshotId, ledger.decisions);
  assertCatalogIntake(next);
  return next;
}

export async function recordCatalogDecision(
  intake: CatalogIntakeState,
  mappingId: string,
  disposition: Extract<CatalogMappingDisposition, 'accepted' | 'rejected' | 'deferred' | 'superseded'>,
  rationale: string
): Promise<CatalogIntakeState> {
  return recordCatalogDecisions(intake, [mappingId], disposition, rationale);
}

export function latestCatalogDisposition(intake: CatalogIntakeState, mappingId: string): CatalogMappingDisposition {
  return latestDecisionMap(intake.ledgers).get(mappingId)?.disposition ?? 'proposed';
}

export function activeCatalogMappings(intake: CatalogIntakeState): CatalogPhysicalMapping[] {
  const historical = new Set(intake.mappings.map((mapping) => mapping.supersedesMappingId).filter(Boolean));
  return intake.mappings.filter((mapping) => mapping.snapshotId === intake.activeSnapshotId && !historical.has(mapping.id));
}

export function summarizeCatalogIntake(intake: CatalogIntakeState) {
  const activeSnapshotId = intake.activeSnapshotId;
  const records = intake.records.filter((record) => record.snapshotId === activeSnapshotId && record.presence === 'current');
  const recordIds = new Set(records.map((record) => record.id));
  const facets = intake.facets.filter((facet) => recordIds.has(facet.recordId));
  const facetIds = new Set(facets.map((facet) => facet.id));
  const mappings = activeCatalogMappings(intake).filter((mapping) => mapping.recordIds.some((id) => recordIds.has(id)));
  const counts = (values: string[]) => values.reduce<Record<string, number>>((result, value) => {
    result[value] = (result[value] ?? 0) + 1;
    return result;
  }, {});
  return {
    records: records.length,
    facets: facets.length,
    flagged: records.filter((record) => record.flags.length > 0).length,
    primary: records.filter((record) => record.sourceKind === 'primary').length,
    secondary: records.filter((record) => record.sourceKind === 'secondary-hint').length,
    derived: records.filter((record) => record.sourceKind === 'derived').length,
    byDomain: counts(records.map((record) => record.normalizedDomain)),
    byFacet: counts(facets.map((facet) => facet.kind)),
    byCapability: counts(intake.capabilities.filter((capability) => facetIds.has(capability.facetId)).map((capability) => capability.state)),
    byDisposition: counts(mappings.map((mapping) => latestCatalogDisposition(intake, mapping.id))),
    byRelationship: counts(mappings.map((mapping) => mapping.relationship))
  };
}

export function catalogSourceReferenceExport(intake: CatalogIntakeState): unknown {
  return {
    schemaVersion: '2.0',
    kind: 'asset-forge-catalog-source-references',
    parserVersions: [...new Set(intake.snapshots.map((snapshot) => snapshot.parserVersion))].sort(),
    activeSnapshotId: intake.activeSnapshotId,
    snapshots: intake.snapshots
  };
}

export function catalogMappingLedgerExport(intake: CatalogIntakeState): unknown {
  return {
    schemaVersion: '2.0',
    kind: 'asset-forge-catalog-mapping-ledgers',
    activeSnapshotId: intake.activeSnapshotId,
    ledgers: intake.ledgers,
    mappings: intake.mappings.map((mapping) => ({
      id: mapping.id,
      canonicalHash: mapping.canonicalHash,
      snapshotId: mapping.snapshotId,
      recordIds: mapping.recordIds,
      relationship: mapping.relationship,
      proposedFamilySlug: mapping.proposedFamilySlug,
      parentFamilySlug: mapping.parentFamilySlug,
      variantKey: mapping.variantKey,
      componentKey: mapping.componentKey,
      projectBindings: mapping.projectBindings,
      flags: mapping.flags,
      confidence: mapping.confidence,
      selectedTemplateId: mapping.selectedTemplateId,
      capabilityId: mapping.capabilityId,
      supersedesMappingId: mapping.supersedesMappingId
    }))
  };
}

export async function catalogIntakeSemanticHash(intake: CatalogIntakeState): Promise<string> {
  assertCatalogIntake(intake);
  return canonicalJsonSha256(intake);
}
