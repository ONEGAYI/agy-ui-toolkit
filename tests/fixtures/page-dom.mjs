import vm from 'node:vm';

const panelSelector = '[data-testid="conversation-view"][data-cascade-id]';
const viewportSelector = '[data-testid="autoscroll-viewport"]';
const exactViewport = '[data-autoscroll-overlay-host] > ' + viewportSelector;
const selectors = {
  '#root': (node) => node.kind === 'root',
  '#root .agy-shell': (node) => node.kind === 'shell',
  '[data-main-content-body]': (node) => node.kind === 'body',
  '[data-testid="conversation-view"]': (node) => node.kind === 'panel',
  [panelSelector]: (node) => node.kind === 'panel' && node.attrs['data-cascade-id'],
  [viewportSelector]: (node) => ['viewport', 'decoy'].includes(node.kind),
  [exactViewport]: (node) => node.kind === 'viewport' && node.parentNode?.kind === 'overlay',
  '[data-step-index]': (node) => node.kind === 'step',
};

class Clock {
  now = 0;
  nextId = 0;
  jobs = new Map();

  set = (callback, delay = 0) => {
    const id = ++this.nextId;
    this.jobs.set(id, { at: this.now + delay, callback });
    return id;
  };
  clear = (id) => this.jobs.delete(id);

  advance(ms) {
    const end = this.now + ms;
    while (true) {
      const next = [...this.jobs].filter(([, job]) => job.at <= end)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      const [id, job] = next;
      this.jobs.delete(id);
      this.now = job.at;
      job.callback();
    }
    this.now = end;
  }
}

class Events {
  listeners = new Map();
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
  emit(name, event = {}) {
    for (const fn of [...(this.listeners.get(name) ?? [])]) fn({ type: name, target: this, ...event });
  }
  count(name) { return this.listeners.get(name)?.size ?? 0; }
}

class Element extends Events {
  parentNode = null;
  children = [];

  constructor(kind, attrs = {}) {
    super();
    this.kind = kind;
    this.attrs = attrs;
  }

  append(node) { this.children.push(node); node.parentNode = this; }
  remove(node) {
    this.children.splice(this.children.indexOf(node), 1);
    node.parentNode = null;
  }
  get isConnected() { return this.kind === 'document' || Boolean(this.parentNode?.isConnected); }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  getAttribute(name) { return this.attrs[name] ?? null; }

  closest(selector) {
    const matches = selectors[selector];
    if (!matches) throw new Error('未知模拟选择器: ' + selector);
    for (let node = this; node; node = node.parentNode) if (matches(node)) return node;
    return null;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    const matcher = selectors[selector];
    if (!matcher) throw new Error('未知模拟选择器: ' + selector);
    function walk(node) {
      return node.children.flatMap((child) => [...(matcher(child) ? [child] : []), ...walk(child)]);
    }
    return walk(this);
  }
}

export function createPage({ host = true } = {}) {
  const clock = new Clock();
  const observers = new Set();
  const document = new Element('document');
  document.visibilityState = 'visible';
  const root = new Element('root');
  const shell = new Element('shell');
  const body = new Element('body');
  document.documentElement = root;
  document.body = new Element('document-body');
  document.append(document.body);
  document.body.append(root);
  if (host) root.append(shell);
  shell.append(body);
  const window = new Events();
  window.top = window;
  window.location = { protocol: 'http:', hostname: 'localhost', pathname: '/c/a', search: '' };
  window.navigation = new Events();
  const messages = [];
  window.__agyUiToolkitBridge = (message) => messages.push(JSON.parse(message));

  class Observer {
    targets = new Map();

    constructor(callback) { this.callback = callback; }
    observe(target, options) {
      this.targets.set(target, options);
      observers.add(this);
    }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); observers.delete(this); }
  }
  class MutationObserver extends Observer {}
  class ResizeObserver extends Observer {}

  const context = vm.createContext({
    window, document, MutationObserver, ResizeObserver, URLSearchParams,
    performance: { now: () => clock.now },
    setTimeout: clock.set, clearTimeout: clock.clear,
    requestAnimationFrame: (fn) => clock.set(() => fn(clock.now), 16),
    cancelAnimationFrame: clock.clear,
  });

  function notify(kind, target) {
    const isMutation = kind === 'mutation';
    for (const observer of [...observers]) {
      if (isMutation !== (observer instanceof MutationObserver)) continue;
      if ([...observer.targets].some(([element, options]) =>
        element === target || (options?.subtree && element.contains(target)))) {
        observer.callback([{ target }]);
      }
    }
  }

  function addPanel(id, { scrollHeight = 2100, clientHeight = 350, scrollTop = scrollHeight - clientHeight,
    decoy = false, wrap = true, steps = [[42, 420], [43, 520]] } = {}) {
    const panel = new Element('panel', { 'data-cascade-id': id });
    const viewport = new Element('viewport');
    const content = new Element('content');
    const overlay = new Element('overlay');
    if (decoy) panel.append(new Element('decoy'));
    if (wrap) {
      panel.append(overlay);
      overlay.append(viewport);
    } else panel.append(viewport);
    viewport.append(content);
    Object.assign(viewport, { scrollHeight, clientHeight, scrollTop, top: 30, calls: [] });
    viewport.getBoundingClientRect = () => ({ top: viewport.top, bottom: viewport.top + viewport.clientHeight });
    viewport.nativeScroll = (top) => {
      viewport.scrollTop = Math.max(0, Math.min(top, viewport.scrollHeight - viewport.clientHeight));
      viewport.emit('scroll');
    };
    viewport.scrollTo = ({ top, behavior }) => {
      const previous = viewport.scrollTop;
      viewport.calls.push({ top, behavior });
      viewport.nativeScroll(top);
      viewport.onProgrammaticScroll?.(top, previous);
    };
    viewport.setSteps = (newSteps) => {
      for (const child of [...content.children]) content.remove(child);
      for (const [index, offset, height = 100] of newSteps) {
        const step = new Element('step', { 'data-step-index': String(index) });
        step.getBoundingClientRect = () => {
          const top = viewport.top + offset - viewport.scrollTop;
          return { top, bottom: top + height };
        };
        content.append(step);
      }
      notify('mutation', content);
    };
    viewport.resizeContent = () => notify('resize', content);
    viewport.setSteps(steps);
    body.append(panel);
    notify('mutation', body);
    return { panel, viewport, decoy: panel.children.find((node) => node.kind === 'decoy') };
  }

  return {
    window, document, clock, messages, observers, addPanel,
    addSidebar() {
      const sidebar = new Element('sidebar');
      shell.append(sidebar);
      notify('mutation', shell);
      return sidebar;
    },
    addHost() { root.append(shell); notify('mutation', root); },
    removeHost() { root.remove(shell); notify('mutation', root); },
    removePanel(panel) { body.remove(panel); notify('mutation', body); },
    evaluate(source) { return vm.runInContext(source, context, { timeout: 500 }); },
    command(command, payload) { return window.__agyUiToolkit.dispatch({ module: 'scroll-keeper', command, payload }); },
  };
}
