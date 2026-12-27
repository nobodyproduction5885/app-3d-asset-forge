import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AppPage } from '../src/types';
import { AppShell } from '../src/components/AppShell';

vi.mock('../src/state/AppState', () => ({
  useAppState: () => ({
    state: { settings: { activeProject: 'Local project' } },
    actions: {},
    activeFamily: { spec: { family: { familySlug: 'sample-axe', displayName: 'Sample Axe' } } },
    workspace: {
      status: {
        backendKind: 'native', lifecycle: 'ready-clean', workspaceName: 'My Workspace',
        workspaceRootDisplay: 'C:\\Work\\My Workspace.forgeworkspace',
        access: 'writer', activeLine: 'main', activeRevisionId: 'a'.repeat(64),
        dirty: false, error: null, recoveryRequired: false, externalConflict: false
      },
      controller: { currentSnapshot: { recovery: [] } },
      browserPersistence: { state: 'saved' }
    }
  })
}));

function renderShell(page: AppPage): string {
  return renderToStaticMarkup(createElement(AppShell, {
    page,
    onNavigate: vi.fn(),
    children: createElement('div', null, 'Current page')
  }));
}

describe('Everyday Asset Forge navigation', () => {
  it('keeps the asset workflow visible in a sensible order', () => {
    const html = renderShell('studio');
    const labels = ['Library', 'Create', 'Family Studio', 'Validate &amp; Export', 'Collections', 'Settings'];
    let position = -1;
    for (const label of labels) {
      const next = html.indexOf(`>${label}</span>`, position + 1);
      expect(next, label).toBeGreaterThan(position);
      position = next;
    }
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('More tools');
    expect(html).toContain('Editable · Saved');
    expect(html).toContain('title="sample-axe"');
    expect(html).not.toContain('no revision');
    expect(html).not.toContain('writer · main ·');
  });

  it('hides specialist navigation until needed without losing its links', () => {
    const html = renderShell('studio');
    const detail = html.match(/<details[^>]*class="sidebar__more"[^>]*>/)?.[0];
    expect(detail).toBeDefined();
    expect(detail).not.toContain('open=""');
    for (const label of ['Catalog Intake', 'Revision History', 'Build Cache', 'Benchmark Roadmap']) {
      expect(html).toContain(`>${label}</span>`);
    }
    expect(html).toContain('aria-label="Toggle navigation"');
  });

  it('opens the specialist section for its selected page and accurately labels export', () => {
    const html = renderShell('catalog');
    const detail = html.match(/<details[^>]*class="sidebar__more"[^>]*>/)?.[0];
    expect(detail).toContain('open=""');
    expect(html).toMatch(/class="is-active" aria-current="page"[^>]*>[^<]*<svg/);
    const actions = html.slice(html.indexOf('class="app-toolbar__actions"'));
    expect(actions).toContain('Validate &amp; Export');
  });

  it('reveals the active specialist by keyed remount without an effect-driven state update', async () => {
    const { readFile } = await import('node:fs/promises');
    const appShell = await readFile('src/components/AppShell.tsx', 'utf8');
    expect(appShell).toContain("key={specialistPage ? `specialist-${page}` : 'primary'}");
    expect(appShell).toContain('initiallyOpen={specialistPage}');
    expect(appShell).toContain('onToggle={(event) => setOpen(event.currentTarget.open)}');
    expect(appShell).not.toContain('useEffect(');
  });

  it('keeps the sidebar navigation scrollable when specialist tools expand', async () => {
    const css = await import('node:fs/promises').then(({ readFile }) => readFile('src/styles.css', 'utf8'));
    expect(css).toMatch(/\.sidebar__nav\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/);
    expect(css).toContain('.sidebar__more summary:focus-visible');
  });
});
