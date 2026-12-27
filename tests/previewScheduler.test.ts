import { describe, expect, it, vi } from 'vitest';
import { createPreviewScheduler, type PreviewFrameHost } from '../src/core/previewScheduler';

function frameHost() {
  let next = 0;
  const pending = new Map<number, FrameRequestCallback>();
  const host: PreviewFrameHost = { request: callback => { pending.set(++next, callback); return next; }, cancel: id => { pending.delete(id); } };
  return { host, pending, tick() { const frames = [...pending]; pending.clear(); frames.forEach(([, callback]) => callback(16)); } };
}

describe('preview frame ownership', () => {
  it('coalesces input and resize bursts and leaves static content with no scheduled work', () => {
    const frames = frameHost(), draw = vi.fn(() => false);
    const scheduler = createPreviewScheduler(draw, frames.host);
    for (let i = 0; i < 100; i++) scheduler.request();
    expect(frames.pending.size).toBe(1);
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(frames.pending.size).toBe(0);
  });

  it('settles the controls damping tail without creating a second chain for change events', () => {
    const frames = frameHost(); let updates = 0;
    const scheduler = createPreviewScheduler(() => {
      if (++updates < 5) { scheduler.request(); return true; }
      return false;
    }, frames.host);
    scheduler.request();
    for (let i = 0; i < 5; i++) { expect(frames.pending.size).toBe(1); frames.tick(); }
    expect(frames.pending.size).toBe(0);
  });

  it('pauses continuous animation while hidden and resumes exactly one chain', () => {
    const frames = frameHost(), draw = vi.fn(() => true);
    const scheduler = createPreviewScheduler(draw, frames.host);
    scheduler.request(); frames.tick();
    scheduler.setVisible(false);
    scheduler.request(); scheduler.request(); frames.tick();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(frames.pending.size).toBe(0);
    scheduler.setVisible(true); scheduler.setVisible(true); scheduler.request();
    expect(frames.pending.size).toBe(1);
    frames.tick();
    expect(draw).toHaveBeenCalledTimes(2);
    scheduler.dispose();
    expect(frames.pending.size).toBe(0);
  });

  it('does not revive an unmounted preview from stale callbacks or events', () => {
    const frames = frameHost(), draw = vi.fn(() => true);
    const scheduler = createPreviewScheduler(draw, frames.host);
    scheduler.request();
    const stale = [...frames.pending.values()][0]!;
    scheduler.dispose(); scheduler.dispose();
    scheduler.request(); scheduler.setVisible(false); scheduler.setVisible(true); stale(32);
    expect(frames.pending.size).toBe(0);
    expect(draw).not.toHaveBeenCalled();
  });

  it('can stop auto rotation and render a later input without restarting idle work', () => {
    const frames = frameHost(); let rotating = true;
    const scheduler = createPreviewScheduler(() => rotating, frames.host);
    scheduler.request(); frames.tick();
    rotating = false; frames.tick();
    expect(frames.pending.size).toBe(0);
    scheduler.request(); frames.tick();
    expect(frames.pending.size).toBe(0);
  });
});
