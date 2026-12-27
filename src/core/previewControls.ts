import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

/** Call during layout cleanup, before React detaches the controls' canvas. */
export function disposePreviewControls(controls: OrbitControls) {
  // Pinned Three 0.185 disconnect() omits the temporary listener installed while
  // Control is held. Keep this compatibility cleanup covered by real browser input.
  const root = controls.domElement?.getRootNode();
  root?.removeEventListener('keyup', (controls as unknown as { _interceptControlUp: EventListener })._interceptControlUp, true);
  controls.dispose();
}
