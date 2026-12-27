import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TemplatePicker } from '../src/components/TemplatePicker';
import {
  filterTemplateOptions,
  templateFilterCount,
  templateQualityLabel,
  templateSelectionOptions,
  templateStageLabel
} from '../src/core/templateSelection';

describe('Create template selection', () => {
  it('covers every declared template with capability metadata', () => {
    expect(templateSelectionOptions.length).toBe(14);
    expect(templateSelectionOptions.every((option) => option.capability?.templateId === option.template.id)).toBe(true);
  });

  it('keeps guided comparison explicitly limited to the utility axe', () => {
    const guided = filterTemplateOptions(templateSelectionOptions, '', 'guided');
    expect(guided.map((option) => option.template.id)).toEqual(['single-bit-utility-axe']);
    expect(templateFilterCount('guided')).toBe(1);
  });

  it('filters by honest quality ceilings', () => {
    expect(filterTemplateOptions(templateSelectionOptions, '', 'game-ready').map((option) => option.template.id)).toEqual([
      'single-bit-utility-axe',
      'modular-foundation',
      'modular-wall',
      'signal-beacon'
    ]);
    expect(templateFilterCount('prototype-ready')).toBe(7);
    expect(templateFilterCount('draft')).toBe(3);
  });

  it('searches labels, descriptions, keywords, forms and capabilities', () => {
    expect(filterTemplateOptions(templateSelectionOptions, 'mining', 'all').map((option) => option.template.id)).toEqual(['hafted-pickaxe']);
    expect(filterTemplateOptions(templateSelectionOptions, 'watercraft', 'all').map((option) => option.template.id)).toEqual(['single-mast-sloop']);
    expect(filterTemplateOptions(templateSelectionOptions, 'snapping', 'all').map((option) => option.template.id)).toEqual(['modular-foundation', 'modular-wall']);
  });

  it('presents maturity without overstating support', () => {
    const axe = templateSelectionOptions.find((option) => option.template.id === 'single-bit-utility-axe')!;
    const sword = templateSelectionOptions.find((option) => option.template.id === 'straight-blade-sword')!;
    const humanoid = templateSelectionOptions.find((option) => option.template.id === 'humanoid-base')!;
    expect(templateStageLabel(axe)).toBe('Realtime production');
    expect(templateQualityLabel(axe)).toBe('Game-ready ceiling');
    expect(templateStageLabel(sword)).toBe('Procedural baseline');
    expect(templateQualityLabel(sword)).toBe('Prototype-ready ceiling');
    expect(templateStageLabel(humanoid)).toBe('Blockout');
    expect(templateQualityLabel(humanoid)).toBe('Draft ceiling');
  });

  it('marks guided and local template surfaces distinctly', () => {
    const guided = renderToStaticMarkup(createElement(TemplatePicker, {
      selectedId: 'single-bit-utility-axe', disabled: false, onSelect: vi.fn()
    }));
    expect(guided).toContain('template-picker is-guided');
    expect(guided).toContain('Guided workflow available');
    expect(guided).toContain('id="template-search"');
    expect(guided).toContain('name="template-search"');

    const local = renderToStaticMarkup(createElement(TemplatePicker, {
      selectedId: 'humanoid-base', disabled: false, onSelect: vi.fn()
    }));
    expect(local).toContain('template-picker is-local');
    expect(local).toContain('Local generator');
    expect(local).toContain('Draft ceiling');
    expect(local).toContain('hidden=""');
  });
});
