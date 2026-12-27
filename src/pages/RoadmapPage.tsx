import { ArrowRight, CheckCircle2, Circle, Hammer, Layers3, LockKeyhole, Route } from 'lucide-react';
import type { AppPage } from '../types';
import { PageHeader } from '../components/PageHeader';
import { StatusPill } from '../components/StatusPill';
import { assetForgeRoadmap } from '../data/roadmap';

export function RoadmapPage({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  return (
    <section>
      <PageHeader
        title="Benchmark roadmap"
        description="A production capability ladder driven by real asset families, not a promise that every asset class is already solved."
        actions={<button type="button" className="primary-button" onClick={() => onNavigate('studio')}><Hammer size={16} /> Continue active benchmark</button>}
      />
      <div className="roadmap-principles panel">
        <div><Route size={18} /><strong>Capability before quantity</strong><span>Each benchmark earns a reusable generator, validator, or publishing capability.</span></div>
        <div><Layers3 size={18} /><strong>Families before isolated assets</strong><span>Variants share lineage, sockets, material slots, and technical policy.</span></div>
        <div><LockKeyhole size={18} /><strong>Honest maturity</strong><span>Draft, game-ready, project-ready, and hero-candidate remain separate gates.</span></div>
      </div>
      <div className="roadmap-timeline">
        {assetForgeRoadmap.map((phase) => {
          const active = phase.benchmarks.some((benchmark) => benchmark.status === 'active');
          const available = phase.benchmarks.some((benchmark) => benchmark.status === 'available');
          const status = active ? 'active' : available ? 'available' : 'planned';
          return (
            <article key={phase.id} className={`roadmap-phase panel roadmap-phase--${status}`}>
              <div className="roadmap-phase__rail"><span>{phase.order}</span><i /></div>
              <div className="roadmap-phase__main">
                <div className="roadmap-phase__heading"><div><span>Phase {phase.order}</span><h2>{phase.title}</h2></div><StatusPill tone={active ? 'accent' : available ? 'success' : 'neutral'}>{status}</StatusPill></div>
                <p>{phase.objective}</p>
                <div className="capability-list capability-list--large">{phase.capabilities.map((capability) => <span key={capability}>{capability}</span>)}</div>
                <div className="benchmark-grid">
                  {phase.benchmarks.map((benchmark) => (
                    <div key={benchmark.familySlug} className="benchmark-card">
                      <div><strong>{benchmark.name}</strong><StatusPill tone={benchmark.status === 'active' ? 'accent' : benchmark.status === 'available' ? 'success' : 'neutral'}>{benchmark.status}</StatusPill></div>
                      <code>{benchmark.familySlug}</code>
                      <span className="field-label">Examples</span><p>{benchmark.examples.join(' · ')}</p>
                      <span className="field-label">Proves</span><ul>{benchmark.proves.map((item) => <li key={item}>{item}</li>)}</ul>
                    </div>
                  ))}
                </div>
                <div className="exit-gate"><span className="field-label">Exit gate</span><div>{phase.exitGate.map((gate) => <span key={gate}>{status === 'planned' ? <Circle size={13} /> : <CheckCircle2 size={13} />}{gate}</span>)}</div></div>
              </div>
            </article>
          );
        })}
      </div>
      <div className="roadmap-next panel"><div><strong>Current practical focus</strong><p>Complete static families and the offline foothold kit before expanding into settlement grammar, humanoid deformation, creatures, or hero vehicles.</p></div><button type="button" className="primary-button" onClick={() => onNavigate('studio')}>Open Family Studio <ArrowRight size={15} /></button></div>
    </section>
  );
}
