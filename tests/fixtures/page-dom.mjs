import vm from 'node:vm';

const panelSelector = '[data-testid="conversation-view"][data-cascade-id]';
const viewportSelector = '[data-testid="autoscroll-viewport"]';
const exactViewport = '[data-autoscroll-overlay-host] > ' + viewportSelector;
const subagentConvSelector = '[data-testid="subagent-tab-conversation"][data-cascade-id]';
const hasClass = (node, name) => typeof node.className === 'string' && node.className.split(/\s+/).includes(name);

const selectors = {
  '#root': (node) => node.kind === 'root',
  '#root .agy-shell': (node) => node.kind === 'shell',
  '[data-main-content-body]': (node) => node.kind === 'body',
  '[data-testid="conversation-view"]': (node) => node.kind === 'panel',
  [panelSelector]: (node) => node.kind === 'panel' && Boolean(node.attrs['data-cascade-id']),
  [viewportSelector]: (node) => ['viewport', 'decoy'].includes(node.kind),
  [exactViewport]: (node) => node.kind === 'viewport' && node.parentNode?.kind === 'overlay',
  '[data-step-index]': (node) => node.kind === 'step',
  [subagentConvSelector]: (node) => node.attrs['data-testid'] === 'subagent-tab-conversation' && Boolean(node.attrs['data-cascade-id']),
  '[data-testid="subagent-tab-content"]': (node) => node.attrs['data-testid'] === 'subagent-tab-content',
  '[data-media-drop-scope="subpane"]': (node) => node.attrs['data-media-drop-scope'] === 'subpane',
  '[data-testid="subagent-tab-composer"]': (node) => node.attrs['data-testid'] === 'subagent-tab-composer',
  '[data-testid="agent-input-box"]': (node) => node.attrs['data-testid'] === 'agent-input-box',
  '.agy-composer-footer': (node) => hasClass(node, 'agy-composer-footer'),
  '[data-testid="agent-input-box"] .agy-composer-footer': (node) => hasClass(node, 'agy-composer-footer')
    && Boolean(node.closest('[data-testid="agent-input-box"]')),
  '[data-testid="model-selector-trigger"]': (node) => node.attrs['data-testid'] === 'model-selector-trigger',
  '[title="Subagent"]': (node) => node.attrs.title === 'Subagent',
  '[title]': (node) => Object.hasOwn(node.attrs, 'title'),
  '[data-agy-ui-toolkit="subagent-model-badge"]': (node) => node.attrs['data-agy-ui-toolkit'] === 'subagent-model-badge',
  '[data-agy-ui-toolkit-style="subagent-model-badge"]': (node) => node.attrs['data-agy-ui-toolkit-style'] === 'subagent-model-badge',
  '[data-agy-ui-toolkit-tooltip="subagent-model-badge"]': (node) => node.attrs['data-agy-ui-toolkit-tooltip'] === 'subagent-model-badge',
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
  dispatchEvent(event) {
    this.emit(event.type, event);
    return true;
  }
  emit(name, event = {}) {
    const payload = event instanceof Event ? event : { type: name, target: this, ...event };
    for (const fn of [...(this.listeners.get(name) ?? [])]) fn(payload);
  }
  count(name) { return this.listeners.get(name)?.size ?? 0; }
}

class TextNode {
  nodeType = 3;
  parentNode = null;

  constructor(value = '', measureRange = null) {
    this.nodeValue = String(value);
    this._measureRange = measureRange;
  }

  get textContent() { return this.nodeValue; }
  get isConnected() { return Boolean(this.parentNode?.isConnected); }
}

class CommentNode {
  nodeType = 8;
  parentNode = null;

  constructor(value = '') { this.nodeValue = String(value); }
  get textContent() { return ''; }
  get isConnected() { return Boolean(this.parentNode?.isConnected); }
}

class Element extends Events {
  nodeType = 1;
  parentNode = null;
  children = [];
  childNodes = [];
  className = '';
  style = {};
  #text = '';

  constructor(kind, attrs = {}, { tagName = 'DIV', className = '', onMutate = null } = {}) {
    super();
    this.kind = kind;
    this.tagName = tagName.toUpperCase();
    this.className = className;
    this.attrs = { ...attrs };
    this._onMutate = onMutate;
    this.style.setProperty = (k, v) => { this.style[k] = v; };
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.remove(node);
    this.childNodes.push(node);
    if (node.nodeType === 1) this.children.push(node);
    node.parentNode = this;
    this._onMutate?.(this);
    return node;
  }

  remove(node) {
    if (node === undefined) {
      this.parentNode?.remove(this);
      return;
    }
    const nodeIndex = this.childNodes.indexOf(node);
    if (nodeIndex === -1) return;
    this.childNodes.splice(nodeIndex, 1);
    if (node.nodeType === 1) {
      const elemIndex = this.children.indexOf(node);
      if (elemIndex !== -1) this.children.splice(elemIndex, 1);
    }
    node.parentNode = null;
    this._onMutate?.(this);
  }

  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) this.remove(child);
    this.#text = '';
    for (const node of nodes) {
      if (typeof node === 'string') this.#text += node;
      else if (node) this.appendChild(node);
    }
  }

  get textContent() {
    if (this.childNodes.length === 0) return this.#text;
    return this.#text + this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    for (const child of [...this.childNodes]) this.remove(child);
    this.#text = value == null ? '' : String(value);
  }

  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index >= 0 ? (this.parentNode.children[index + 1] ?? null) : null;
  }

  get isConnected() { return this.kind === 'document' || Boolean(this.parentNode?.isConnected); }
  contains(node) {
    return node === this || this.childNodes.some((child) => (child.nodeType === 1 ? child.contains(node) : child === node));
  }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'data-cascade-id') this._onMutate?.(this);
  }
  removeAttribute(name) { delete this.attrs[name]; }
  hasAttribute(name) { return Object.hasOwn(this.attrs, name); }

  getBoundingClientRect() {
    return this._rect ?? { top: 0, left: 0, right: this.clientWidth ?? 0, bottom: this.clientHeight ?? 24,
      width: this.clientWidth ?? 0, height: this.clientHeight ?? 24 };
  }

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
  let autoMutation = false;

  const makeEl = (kind, attrs = {}, opts = {}) => new Element(kind, attrs, {
    ...opts,
    onMutate: (target) => {
      if (!autoMutation) return;
      queueMutation(target);
    },
  });

  const document = makeEl('document');
  document.visibilityState = 'visible';
  const head = makeEl('head', {}, { tagName: 'HEAD' });
  const root = makeEl('root');
  const shell = makeEl('shell');
  const body = makeEl('body');
  document.head = head;
  document.documentElement = root;
  document.body = makeEl('document-body', {}, { tagName: 'BODY' });
  document.append(head, document.body);
  document.body.append(root);
  if (host) root.append(shell);
  shell.append(body);
  document.createElement = (tag) => makeEl(tag.toLowerCase(), {}, { tagName: tag });
  document.createTextNode = (text, measureRange) => new TextNode(text, measureRange);
  document.createComment = (text) => new CommentNode(text);
  document.createRange = () => {
    let targetNode = null;
    let start = 0;
    let end = 0;
    return {
      selectNodeContents(node) {
        targetNode = node;
        start = 0;
        end = node?.nodeType === 3 ? node.nodeValue.length : (node?.childNodes?.length ?? 0);
      },
      setStart(node, offset) { targetNode = node; start = offset; },
      setEnd(node, offset) { targetNode = node; end = offset; },
      getBoundingClientRect() {
        if (targetNode?.nodeType === 3 && targetNode._measureRange) {
          return targetNode._measureRange(start, end);
        }
        return targetNode?.getBoundingClientRect?.() ?? { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
      },
    };
  };

  const window = new Events();
  window.Event = globalThis.Event;
  window.top = window;
  window.innerWidth = 1280;
  window.innerHeight = 800;
  window.location = { protocol: 'http:', hostname: 'localhost', pathname: '/c/a', search: '' };
  window.navigation = new Events();
  const messages = [];
  window.__agyUiToolkitBridge = (message) => messages.push(JSON.parse(message));

  class Observer {
    targets = new Map();
    records = [];
    flushing = false;

    constructor(callback) { this.callback = callback; }
    observe(target, options) {
      this.targets.set(target, options);
      observers.add(this);
    }
    unobserve(target) { this.targets.delete(target); }
    takeRecords() {
      const drained = this.records;
      this.records = [];
      return drained;
    }
    disconnect() {
      this.targets.clear();
      this.records = [];
      observers.delete(this);
    }
  }
  class MutationObserver extends Observer {}
  class ResizeObserver extends Observer {}

  function queueMutation(target) {
    for (const observer of [...observers]) {
      if (!(observer instanceof MutationObserver)) continue;
      if ([...observer.targets].some(([element, options]) =>
        element === target || (options?.subtree && element.contains(target)))) {
        observer.records.push({ target });
        if (!observer.flushing) {
          observer.flushing = true;
          queueMicrotask(() => {
            observer.flushing = false;
            const batch = observer.takeRecords();
            if (batch.length) observer.callback(batch);
          });
        }
      }
    }
  }

  const context = vm.createContext({
    window, document, MutationObserver, ResizeObserver, URLSearchParams, Event: globalThis.Event,
    getComputedStyle: (node) => {
      if (node?.nodeType !== 1) throw new TypeError("Failed to execute 'getComputedStyle' on 'Window': parameter 1 is not of type 'Element'.");
      return node._computedStyle ?? node.style ?? {};
    },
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

  function buildFooter({ role = 'cli-dev', roleTitle = 'Subagent', footerWidth = 460, withRolePill = true,
    withRobotIcon = true, withEmptySlot = true, hasModelSelector = false } = {}) {
    const inputBox = makeEl('input-box', { 'data-testid': 'agent-input-box' });
    const footer = makeEl('footer', {}, { className: 'agy-composer-footer flex w-full items-center justify-between gap-1 p-0.5' });
    footer.clientWidth = footerWidth;
    footer._rect = { top: 720, left: 500, right: 500 + footerWidth, bottom: 748, width: footerWidth, height: 28 };
    const leftGroup = makeEl('div', {}, { className: 'flex min-w-0 flex-1 items-center gap-0' });
    const addBtn = makeEl('button', { 'aria-label': '添加到上下文' }, { tagName: 'BUTTON' });
    const innerGroup = makeEl('div', {}, { className: 'flex items-center gap-0 min-w-0' });
    const rolePill = withRolePill ? makeEl('div', { title: roleTitle }, { className: 'py-1 px-2 flex items-center gap-1 rounded-md' }) : null;
    if (rolePill) {
      if (withRobotIcon) {
        const icon = makeEl('span', { 'aria-hidden': 'true' }, { tagName: 'SPAN', className: 'google-symbols' });
        icon.textContent = 'robot_2';
        rolePill.append(icon);
      }
      const nameSpan = makeEl('span', {}, { tagName: 'SPAN', className: 'text-sm select-none' });
      nameSpan.textContent = role;
      rolePill.append(nameSpan);
    }
    const slot = withEmptySlot ? makeEl('div', {}, { className: 'flex items-center gap-1 min-w-0' }) : null;
    if (slot && hasModelSelector) {
      const trigger = makeEl('button', { 'data-testid': 'model-selector-trigger' }, { tagName: 'BUTTON' });
      trigger.textContent = 'Gemini 4 Neon';
      slot.append(trigger);
    }
    if (rolePill) innerGroup.append(rolePill);
    if (slot) innerGroup.append(slot);
    leftGroup.append(addBtn, innerGroup);
    const rightGroup = makeEl('div', {}, { className: 'flex items-center gap-1' });
    footer.append(leftGroup, rightGroup);
    inputBox.append(footer);
    const setFooterWidth = (width) => {
      footer.clientWidth = width;
      footer._rect = { ...footer._rect, right: footer._rect.left + width, width };
      notify('resize', footer);
    };
    return { inputBox, footer, leftGroup, innerGroup, rolePill, slot, setFooterWidth };
  }

  function addPanel(id, { scrollHeight = 2100, clientHeight = 350, clientWidth = 1000,
    scrollTop = scrollHeight - clientHeight, asyncScroll = false, decoy = false, wrap = true,
    steps = [[42, 420], [43, 520]] } = {}) {
    const panel = makeEl('panel', { 'data-cascade-id': id });
    const viewport = makeEl('viewport');
    const content = makeEl('content');
    const overlay = makeEl('overlay');
    if (decoy) panel.append(makeEl('decoy'));
    if (wrap) {
      panel.append(overlay);
      overlay.append(viewport);
    } else panel.append(viewport);
    viewport.append(content);
    Object.assign(viewport, { scrollHeight, clientHeight, clientWidth, scrollTop, top: 30, calls: [] });
    viewport.getBoundingClientRect = () => ({
      top: viewport.top, bottom: viewport.top + viewport.clientHeight, width: viewport.clientWidth,
    });
    let scrollTimer;
    const emitScroll = () => {
      scrollTimer = undefined;
      viewport.emit('scroll');
    };
    const scroll = (top, defer) => {
      const prev = viewport.scrollTop;
      viewport.scrollTop = Math.max(0, Math.min(top, viewport.scrollHeight - viewport.clientHeight));
      if (!defer) {
        clock.clear(scrollTimer);
        return emitScroll();
      }
      // rAF 与同帧 ResizeObserver 都可改位置，同一视口的原生事件合并到下一帧。
      if (viewport.scrollTop === prev || scrollTimer !== undefined) return;
      scrollTimer = clock.set(emitScroll, 16);
    };
    viewport.nativeScroll = (top) => scroll(top, false);
    viewport.scrollTo = ({ top, behavior }) => {
      const previous = viewport.scrollTop;
      viewport.calls.push({ top, behavior });
      scroll(top, asyncScroll);
      viewport.onProgrammaticScroll?.(top, previous);
    };
    const applySteps = (newSteps) => {
      for (const child of [...content.children]) content.remove(child);
      for (const [index, offset, height = 100, builder] of newSteps) {
        const step = makeEl('step', { 'data-step-index': String(index) });
        step.getBoundingClientRect = () => {
          const top = viewport.top + offset - viewport.scrollTop;
          return { top, bottom: top + height };
        };
        if (typeof builder === 'function') {
          builder(step, { viewport, offset, makeEl, createTextNode: document.createTextNode, createComment: document.createComment });
        }
        content.append(step);
      }
    };
    viewport.setSteps = (newSteps) => {
      applySteps(newSteps);
      notify('mutation', content);
    };
    viewport.resizeContent = () => notify('resize', content);
    viewport.resizeViewport = (width = viewport.clientWidth, { scrollHeight: nextHeight, clientHeight: nextClientHeight,
      steps: nextSteps } = {}) => {
      viewport.clientWidth = width;
      if (nextHeight !== undefined) viewport.scrollHeight = nextHeight;
      if (nextClientHeight !== undefined) viewport.clientHeight = nextClientHeight;
      if (nextSteps !== undefined) applySteps(nextSteps);
      notify('resize', viewport);
    };
    viewport.setSteps(steps);
    body.append(panel);
    notify('mutation', body);
    return { panel, viewport, decoy: panel.children.find((node) => node.kind === 'decoy') };
  }

  function addSubagentTab(cascadeId, { role = 'cli-dev', roleTitle = 'Subagent', footerWidth = 460,
    withRolePill = true, withRobotIcon = true, withEmptySlot = true } = {}) {
    const tabContent = makeEl('div', { 'data-testid': 'subagent-tab-content' });
    const subpane = makeEl('div', { 'data-media-drop-scope': 'subpane' });
    const conversation = makeEl('div', { 'data-testid': 'subagent-tab-conversation', 'data-cascade-id': cascadeId });
    const composer = makeEl('div', { 'data-testid': 'subagent-tab-composer', 'data-side-panel-composer': '' });
    const footerParts = buildFooter({ role, roleTitle, footerWidth, withRolePill, withRobotIcon, withEmptySlot, hasModelSelector: false });
    composer.append(footerParts.inputBox);
    subpane.append(conversation, composer);
    tabContent.append(subpane);
    body.append(tabContent);
    notify('mutation', body);
    return {
      tabContent, subpane, conversation, composer, ...footerParts,
      remove() { body.remove(tabContent); notify('mutation', body); },
    };
  }

  function addFullViewConversation(cascadeId, { role = 'cli-dev', roleTitle = 'Subagent', footerWidth = 520,
    isSubagent = true, withRobotIcon = isSubagent, hasModelSelector = !isSubagent } = {}) {
    const panel = makeEl('panel', { 'data-testid': 'conversation-view', 'data-cascade-id': cascadeId });
    const footerParts = buildFooter({ role, roleTitle, footerWidth, withRolePill: isSubagent, withRobotIcon, hasModelSelector });
    panel.append(footerParts.inputBox);
    body.append(panel);
    notify('mutation', body);
    return {
      panel, ...footerParts,
      remove() { body.remove(panel); notify('mutation', body); },
    };
  }

  return {
    window, document, clock, messages, observers, addPanel, addSubagentTab, addFullViewConversation,
    setAutoMutation(enabled) { autoMutation = enabled; },
    addSidebar() {
      const sidebar = makeEl('sidebar');
      shell.append(sidebar);
      notify('mutation', shell);
      return sidebar;
    },
    addHost() { root.append(shell); notify('mutation', root); },
    removeHost() { root.remove(shell); notify('mutation', root); },
    removePanel(panel) { body.remove(panel); notify('mutation', body); },
    evaluate(source) { return vm.runInContext(source, context, { timeout: 500 }); },
    command(command, payload, module = 'scroll-keeper') {
      return window.__agyUiToolkit.dispatch({ module, command, payload });
    },
  };
}
