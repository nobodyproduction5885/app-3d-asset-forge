// Installed Playwright is supplied by the caller; this probe wraps browser APIs, not app code.
export function installProbe() {
  const stats = { requested: 0, executed: 0, cancelled: 0, clears: 0, contextsCreated: 0, contextsLost: 0, duplicateLosses: 0, firstContextMs: null, firstRenderMs: null };
  const pending = new Set();
  const request = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = callback => { let id; id = request(time => { pending.delete(id); stats.executed++; callback(time); }); pending.add(id); stats.requested++; return id; };
  window.cancelAnimationFrame = id => { if (pending.delete(id)) stats.cancelled++; cancel(id); };
  const contexts = new WeakSet();
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (...args) {
    const context = getContext.apply(this, args);
    if (context && /^(webgl|webgl2)$/.test(args[0]) && !contexts.has(context)) {
      contexts.add(context); stats.contextsCreated++; stats.firstContextMs ??= performance.now();
      const clear = context.clear.bind(context), extension = context.getExtension.bind(context);
      let lost = false;
      context.clear = (...values) => { stats.clears++; stats.firstRenderMs ??= performance.now(); return clear(...values); };
      context.getExtension = name => { const ext = extension(name); if (ext && name === 'WEBGL_lose_context' && !ext.__probed) {
        const lose = ext.loseContext.bind(ext); ext.__probed = true;
        ext.loseContext = () => { if (lost) stats.duplicateLosses++; else { lost = true; stats.contextsLost++; } return lose(); };
      } return ext; };
    }
    return context;
  };
  const observers = { ResizeObserver: 0, IntersectionObserver: 0 };
  for (const name of Object.keys(observers)) {
    const Original = window[name];
    if (!Original) continue;
    window[name] = class extends Original {
      targets = new Set();
      observe(target, options) { if (!this.targets.size) observers[name]++; this.targets.add(target); return super.observe(target, options); }
      unobserve(target) { if (this.targets.delete(target) && !this.targets.size) observers[name]--; return super.unobserve(target); }
      disconnect() { if (this.targets.size) observers[name]--; this.targets.clear(); return super.disconnect(); }
    };
  }
  const listeners = new Map(), ids = new WeakMap(); let serial = 0;
  const identity = object => { if (!ids.has(object)) ids.set(object, ++serial); return ids.get(object); };
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  const key = (target, name, fn, options) => `${identity(target)}:${name}:${identity(fn)}:${typeof options === 'boolean' ? options : !!options?.capture}`;
  const watched = target => target === window || target === document || target instanceof HTMLCanvasElement;
  EventTarget.prototype.addEventListener = function (name, fn, options) { if (fn && watched(this)) listeners.set(key(this, name, fn, options), { target: this === window ? 'window' : this === document ? 'document' : 'canvas', name, fn: fn.name, stack: new Error().stack.split('\n').slice(2, 4) }); return add.call(this, name, fn, options); };
  EventTarget.prototype.removeEventListener = function (name, fn, options) { if (fn && watched(this)) listeners.delete(key(this, name, fn, options)); return remove.call(this, name, fn, options); };
  window.__perfProbe = () => ({ ...stats, pending: pending.size, liveContexts: stats.contextsCreated - stats.contextsLost, observers: { ...observers }, listeners: listeners.size, listenerDetails: [...listeners.values()], canvases: document.querySelectorAll('.three-preview canvas').length, visibility: document.visibilityState });
}
