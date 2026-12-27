import type { ThreePreviewProps } from './ThreePreview';
import { LazyContent } from './LazyContent';

const loadPreview = () => import('./ThreePreview').then(module => ({ default: module.ThreePreview }));

export function ThreePreview(props: ThreePreviewProps) {
  return <LazyContent load={loadPreview} label="3D preview" componentProps={props} />;
}
