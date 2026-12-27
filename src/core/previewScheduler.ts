export interface PreviewFrameHost {
  request: (callback: FrameRequestCallback) => number;
  cancel: (id: number) => void;
}

/** One frame owner. Events during a frame coalesce with its damping/animation tail. */
export function createPreviewScheduler(draw: (time: number) => boolean, host: PreviewFrameHost = {
  request: callback => requestAnimationFrame(callback),
  cancel: id => cancelAnimationFrame(id)
}) {
  let pending: number | undefined;
  let visible = true;
  let disposed = false;
  let drawing = false;
  let dirty = false;

  const request = () => {
    if (disposed) return;
    dirty = true;
    if (!visible || drawing || pending !== undefined) return;
    pending = host.request(frame);
  };
  const frame: FrameRequestCallback = time => {
    pending = undefined;
    if (disposed || !visible) return;
    dirty = false;
    drawing = true;
    let continueRendering: boolean;
    try { continueRendering = draw(time); }
    finally { drawing = false; }
    if (continueRendering || dirty) request();
  };
  return {
    request,
    setVisible(next: boolean) {
      if (disposed || visible === next) return;
      visible = next;
      if (!visible && pending !== undefined) { host.cancel(pending); pending = undefined; }
      if (visible) request();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (pending !== undefined) host.cancel(pending);
      pending = undefined;
    }
  };
}
