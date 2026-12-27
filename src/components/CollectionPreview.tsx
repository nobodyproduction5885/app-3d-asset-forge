import { useLayoutEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { FamilyRecord } from '../types';
import type { CollectionSource } from '../core/collections';
import { disposePreviewControls } from '../core/previewControls';
import { createCollectionSourceScene, disposeCollectionScene, frameCollectionScene } from '../core/collectionPreview';

export function CollectionPreview({ source, families }: { source: CollectionSource; families: FamilyRecord[] }) {
  const mount = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const host = mount.current;
    if (!host) return;
    const scene = new THREE.Scene();
    let renderer: THREE.WebGLRenderer | undefined;
    let controls: OrbitControls | undefined;
    let observer: ResizeObserver | undefined;
    let disposed = false;
    let draw: (() => void) | undefined;
    try {
      const root = createCollectionSourceScene(source, families);
      scene.add(root);
      renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      host.appendChild(renderer.domElement);
      const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 5000);
      const center = frameCollectionScene(scene, root, camera);
      controls = new OrbitControls(camera, renderer.domElement);
      controls.target.copy(center); controls.update();
      draw = () => { if (!disposed) renderer?.render(scene, camera); };
      controls.addEventListener('change', draw);
      const resize = () => { const width = Math.max(host.clientWidth, 1); renderer?.setSize(width, 420); camera.aspect = width / 420; camera.updateProjectionMatrix(); draw?.(); };
      observer = new ResizeObserver(resize); observer.observe(host); resize();
      queueMicrotask(() => { if (!disposed) setError(''); });
    } catch (failure) { queueMicrotask(() => { if (!disposed) setError(failure instanceof Error ? failure.message : String(failure)); }); }
    return () => {
      disposed = true; observer?.disconnect();
      if (controls) { if (draw) controls.removeEventListener('change', draw); disposePreviewControls(controls); }
      disposeCollectionScene(scene);
      if (renderer) { renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove(); }
    };
  }, [source, families]);
  return <div><div className="collection-preview" ref={mount} role="img" aria-label="Collection source preview at relative scale in meters" />{error ? <p role="alert">Preview unavailable: {error}</p> : null}<p className="muted">One shared camera · 1 meter grid · source preview. Delivery preview uses the verified final GLBs.</p></div>;
}
