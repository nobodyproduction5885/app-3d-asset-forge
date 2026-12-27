import { useEffect, useMemo, useState } from 'react';
import type { AssetCandidate, AssetFamilySpec } from '../types';
import { getHandheldInitialRepresentatives } from '../core/candidates';
import { hashObject } from '../core/hash';
import { evaluateHandheldDiversity } from '../core/handheldDiversity';

export default function HandheldDiversityReview({ spec, candidates }: { spec: AssetFamilySpec; candidates: AssetCandidate[] }) {
  const [board, setBoard] = useState<{ image: string; manifest: string; inputKey: string; names: string[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const review = useMemo(() => {
    try {
      const initial = getHandheldInitialRepresentatives(candidates);
      return { initial, report: evaluateHandheldDiversity(spec, initial), error: '' };
    } catch (cause) {
      return { initial: [] as AssetCandidate[], report: undefined, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }, [spec, candidates]);
  const initial = review.initial;
  const inputKey = hashObject({ spec, candidates: initial.map((candidate) => candidate.id) });
  const currentBoard = board?.inputKey === inputKey ? board : undefined;
  useEffect(() => () => {
    if (board) { URL.revokeObjectURL(board.image); URL.revokeObjectURL(board.manifest); }
  }, [board]);

  const renderBoard = async (view: 'perspective' | 'front' | 'side') => {
    setBusy(true); setError(''); setBoard(undefined);
    let renderer: InstanceType<typeof import('../core/browserFamilyBoard')['BrowserFamilyBoardRenderer']> | undefined;
    try {
      const [{ createHandheldBoardRequest }, { BrowserFamilyBoardRenderer }] = await Promise.all([import('../core/handheldBoard'), import('../core/browserFamilyBoard')]);
      const request = await createHandheldBoardRequest(spec, initial, view);
      renderer = new BrowserFamilyBoardRenderer();
      const result = await renderer.renderCandidates(request);
      setBoard({
        inputKey, names: initial.map((candidate) => candidate.name),
        image: URL.createObjectURL(new Blob([result.bytes.buffer as ArrayBuffer], { type: 'image/png' })),
        manifest: URL.createObjectURL(new Blob([JSON.stringify({ schemaVersion: '1.0', reviewKind: 'handheld-directions', humanArtApproval: 'pending', board: result.manifest, candidates: initial, diversity: review.report }, null, 2)], { type: 'application/json' }))
      });
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { renderer?.dispose(); setBusy(false); }
  };
  const passed = review.report?.passed;
  return <div className="panel handheld-diversity-review">
    <div className="panel-heading"><div><span>Initial structural directions</span><strong>{passed ? 'Diversity floor passed' : 'Diversity warning: initial set is not accepted'}</strong></div><span>{review.report?.pairs.filter((pair) => pair.passed).length ?? 0}/{review.report?.pairs.length ?? 0} pairs</span></div>
    <p>Final geometry is compared using part inventory, functional proportions, topology and three silhouettes. Refinements stay within their selected thesis and are excluded from this initial-direction gate. Human art and engine approval remain pending.</p>
    {review.error ? <p role="alert">{review.error}</p> : null}
    {!passed && review.report ? <p role="alert">At least four initial directions and every pair must pass. {review.report.pairs.filter((pair) => !pair.passed).map((pair) => `${initial.find((item) => item.id === pair.left)?.name} / ${initial.find((item) => item.id === pair.right)?.name}`).join('; ')}</p> : null}
    <div className="preview-toolbar">{(['perspective', 'front', 'side'] as const).map((view) => <button type="button" className="secondary-button" key={view} disabled={busy || initial.length < 4 || !!review.error} onClick={() => void renderBoard(view)}>Render {view} direction board</button>)}</div>
    {busy ? <p role="status">Rendering synchronized final LOD0 GLBs…</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {currentBoard ? <figure><img src={currentBoard.image} alt={`${spec.family.displayName}: synchronized initial structural directions`} /><figcaption>{currentBoard.names.map((name, index) => <span key={index}>{index + 1}. {name}</span>)}</figcaption><p><a href={currentBoard.image} download={`${spec.family.classification.archetype}-directions.png`}>Download board</a> · <a href={currentBoard.manifest} download={`${spec.family.classification.archetype}-direction-evidence.json`}>Download evidence</a></p></figure> : null}
  </div>;
}
