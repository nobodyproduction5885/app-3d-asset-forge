import { createElement as h, StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ThreePreview } from '../../src/components/ThreePreview';
import { createFamilySpecFromDescription } from '../../src/core/spec';
import { generateCandidates } from '../../src/core/candidates';

// Only the existing production preview is mounted; no alternate renderer or scheduler.
const axe = createFamilySpecFromDescription('Utility axe', 'single-bit-utility-axe');
const beacon = createFamilySpecFromDescription('Signal beacon', 'signal-beacon');
const axeCandidate = generateCandidates(axe, 1, 1)[0]!;
const beaconCandidate = generateCandidates(beacon, 1, 1)[0]!;

function PreviewAcceptance() {
  const [mounted, setMounted] = useState(false);
  const [rotate, setRotate] = useState(false);
  const [interactive, setInteractive] = useState(true);
  const [signal, setSignal] = useState(false);
  const [overlay, setOverlay] = useState<'none' | 'uv-checker' | 'normals-tangents' | 'pivot' | 'sockets' | 'colliders'>('none');
  return h('main', null,
    h('nav', null,
      h('button', { onClick: () => setMounted(value => !value), 'aria-pressed': mounted }, 'Mounted'),
      h('button', { onClick: () => setRotate(value => !value), 'aria-pressed': rotate }, 'Auto rotate'),
      h('button', { onClick: () => setInteractive(value => !value), 'aria-pressed': interactive }, 'Interactive'),
      h('button', { onClick: () => setSignal(value => !value), 'aria-pressed': signal }, 'Beacon'),
      h('select', { 'aria-label': 'Overlay', value: overlay, onChange: event => setOverlay((event.currentTarget as HTMLSelectElement).value as typeof overlay) },
        ...['none', 'uv-checker', 'normals-tangents', 'pivot', 'sockets', 'colliders'].map(value => h('option', { key: value }, value)))),
    mounted ? h(ThreePreview, { spec: signal ? beacon : axe, candidate: signal ? beaconCandidate : axeCandidate, interactive, autoRotate: rotate, overlay }) : h('p', null, 'Preview unmounted'),
    h('div', { className: 'spacer' }), h('p', null, 'Offscreen witness'));
}

createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(PreviewAcceptance)));
