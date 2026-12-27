import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  filterTemplateOptions,
  templateFilterCount,
  templateQualityLabel,
  templateSelectionOptions,
  templateStageLabel,
  type TemplateSelectionFilter
} from '../core/templateSelection';
import './TemplatePicker.css';

const filters: Array<{ id: TemplateSelectionFilter; label: string }> = [
  { id: 'all', label: 'All templates' },
  { id: 'guided', label: 'Guided workflow' },
  { id: 'game-ready', label: 'Game-ready' },
  { id: 'prototype-ready', label: 'Prototype' },
  { id: 'draft', label: 'Blockout' }
];

export function TemplatePicker({ selectedId, disabled, onSelect }: {
  selectedId: string;
  disabled: boolean;
  onSelect: (templateId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<TemplateSelectionFilter>('all');
  const selected = templateSelectionOptions.find((option) => option.template.id === selectedId);
  const guided = selected?.assistedComparison === true;
  const visible = useMemo(() => filterTemplateOptions(templateSelectionOptions, query, filter), [query, filter]);

  const choose = (templateId: string) => {
    onSelect(templateId);
    setQuery('');
    setFilter('all');
    setOpen(false);
  };

  const clearBrowse = () => {
    setQuery('');
    setFilter('all');
  };

  return <section className={`template-picker ${guided ? 'is-guided' : 'is-local'}`} aria-label="Asset type">
    <div className="template-picker__selected">
      <div className="template-picker__identity">
        <span>Asset type</span>
        <strong>{selected?.template.label ?? 'Unknown template'}</strong>
        <small>{guided ? 'Guided workflow available' : 'Local generator'}</small>
      </div>
      <div className="template-picker__selected-actions">
        <span className={`template-picker__mode ${guided ? 'is-guided' : ''}`}>{guided ? 'Guided' : 'Local'}</span>
        <button
          type="button"
          className="ghost-button template-picker__change"
          disabled={disabled}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >{open ? 'Done' : 'Change'}</button>
      </div>
    </div>

    <div className="template-picker__browser" hidden={!open}>
      <div className="template-picker__tools">
        <label className="template-picker__search" htmlFor="template-search">
          <Search size={15} aria-hidden="true" />
          <span className="sr-only">Search asset templates</span>
          <input
            id="template-search"
            name="template-search"
            type="search"
            value={query}
            disabled={disabled}
            placeholder="Search templates"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="template-picker__filter" htmlFor="template-filter">
          <span className="sr-only">Filter templates</span>
          <select
            id="template-filter"
            name="template-filter"
            disabled={disabled}
            value={filter}
            onChange={(event) => setFilter(event.target.value as TemplateSelectionFilter)}
          >
            {filters.map((item) => <option key={item.id} value={item.id}>{item.label} ({templateFilterCount(item.id)})</option>)}
          </select>
        </label>
      </div>

      <p className="template-picker__guidance">
        Pick the asset type first. Guided means Asset Forge will walk you through direction comparison; Local means it builds directly from this template.
      </p>

      <div className="template-picker__grid" aria-live="polite">
        {visible.length ? visible.map((option) => {
          const { template } = option;
          const selectedTemplate = template.id === selectedId;
          return <button
            key={template.id}
            type="button"
            disabled={disabled}
            className={selectedTemplate ? 'is-selected' : ''}
            aria-pressed={selectedTemplate}
            onClick={() => choose(template.id)}
          >
            <span className="template-picker__card-top">
              <strong>{template.label}</strong>
              <span className={`template-picker__mode ${option.assistedComparison ? 'is-guided' : ''}`}>{option.assistedComparison ? 'Guided' : 'Local'}</span>
            </span>
            <span className="template-picker__description">{template.description}</span>
            <span className="template-picker__meta">{templateStageLabel(option)} · {templateQualityLabel(option)}</span>
          </button>;
        }) : <div className="template-picker__empty">
          <span>No templates match the current search and filter.</span>
          <button type="button" className="ghost-button" onClick={clearBrowse}>Clear search & filter</button>
        </div>}
      </div>
    </div>
  </section>;
}
