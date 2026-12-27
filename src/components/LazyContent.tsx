import { Component, Suspense, lazy, useState, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';

class LoadErrorBoundary extends Component<{ label: string; onRetry: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (this.state.failed) return <div className="panel empty-state" role="alert">
      <h2>Unable to open {this.props.label}</h2>
      <p>Your workspace is still open. Check your connection and retry this view.</p>
      <button type="button" className="primary-button" onClick={this.props.onRetry}>Retry {this.props.label}</button>
    </div>;
    return this.props.children;
  }
}

type Loader<P extends object> = () => Promise<{ default: ComponentType<P> }>;
const views = new WeakMap<Loader<any>, LazyExoticComponent<ComponentType<any>>>();

function getView<P extends object>(load: Loader<P>) {
  let View = views.get(load);
  if (!View) { View = lazy(load); views.set(load, View); }
  return View as LazyExoticComponent<ComponentType<P>>;
}

/** Keep successful lazy wrappers across navigation; only an explicit retry discards one. */
export function LazyContent<P extends object>({ load, label, componentProps }: {
  load: Loader<P>;
  label: string;
  componentProps: P;
}) {
  const [{ View, attempt }, setView] = useState(() => ({ View: getView(load), attempt: 0 }));
  return <LoadErrorBoundary key={attempt} label={label} onRetry={() => { views.delete(load); setView(({ attempt }) => ({ View: getView(load), attempt: attempt + 1 })); }}>
    <Suspense fallback={<div className="panel empty-state" role="status" aria-live="polite" aria-busy="true">Loading {label}…</div>}>
      <View {...componentProps} />
    </Suspense>
  </LoadErrorBoundary>;
}
