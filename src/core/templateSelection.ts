import { archetypeTemplates, type ArchetypeTemplate } from '../data/templates';
import { generatorCapabilityManifest, type GeneratorCapabilityEntry } from './generators';

export type TemplateSelectionFilter = 'all' | 'guided' | 'game-ready' | 'prototype-ready' | 'draft';

export interface TemplateSelectionOption {
  template: ArchetypeTemplate;
  capability?: GeneratorCapabilityEntry;
  assistedComparison: boolean;
}

const ASSISTED_COMPARISON_TEMPLATE_ID = 'single-bit-utility-axe';
const capabilityByTemplateId = new Map(generatorCapabilityManifest.capabilities.map((entry) => [entry.templateId, entry]));

export const templateSelectionOptions: readonly TemplateSelectionOption[] = archetypeTemplates.map((template) => ({
  template,
  capability: capabilityByTemplateId.get(template.id),
  assistedComparison: template.id === ASSISTED_COMPARISON_TEMPLATE_ID
}));

export function templateQualityLabel(option: TemplateSelectionOption): string {
  const quality = option.capability?.supportedQualityCeiling;
  if (!quality) return 'Generator unavailable';
  if (quality === 'game-ready') return 'Game-ready ceiling';
  if (quality === 'prototype-ready') return 'Prototype-ready ceiling';
  if (quality === 'draft') return 'Draft ceiling';
  return `${quality.replaceAll('-', ' ')} ceiling`;
}

export function templateStageLabel(option: TemplateSelectionOption): string {
  const stage = option.capability?.stage;
  if (!stage) return 'Unavailable';
  if (stage === 'realtime-production') return 'Realtime production';
  if (stage === 'procedural-baseline') return 'Procedural baseline';
  return 'Blockout';
}

export function filterTemplateOptions(
  options: readonly TemplateSelectionOption[],
  query: string,
  filter: TemplateSelectionFilter
): TemplateSelectionOption[] {
  const normalized = query.trim().toLowerCase();
  return options.filter((option) => {
    const { template, capability } = option;
    const searchable = [
      template.label,
      template.description,
      template.classification.archetype,
      template.classification.form,
      ...template.keywords,
      ...template.classification.capabilities
    ].join(' ').toLowerCase();
    const queryMatch = !normalized || searchable.includes(normalized);
    const filterMatch = filter === 'all'
      || (filter === 'guided' && option.assistedComparison)
      || capability?.supportedQualityCeiling === filter;
    return queryMatch && filterMatch;
  });
}

export function templateFilterCount(filter: TemplateSelectionFilter): number {
  return filterTemplateOptions(templateSelectionOptions, '', filter).length;
}
