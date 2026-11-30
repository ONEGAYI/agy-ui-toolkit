import { DEFAULT_CONFIG, SCROLL_KEEPER_ID } from '../../config.mjs';
import { buildPageBootstrap, pageValue } from '../page-runtime.mjs';
import { computeIsAtBottom, computeRestoreTarget, isAnchorCandidateVisible, parseCascadeIdsFromPath,
  pickTopAnchor, shouldIgnoreSave } from './logic.mjs';

// 整个工厂连同纯函数一起序列化；测试与 Chrome 执行的是同一份代码。
function mountScrollKeeper({ config = {}, initialPositions = {} } = {}, defaults) {
  const panelSelector = '[data-testid="conversation-view"][data-cascade-id]';
  const viewportSelector = '[data-testid="autoscroll-viewport"]';
  const viewportPath = '[data-autoscroll-overlay-host] > ' + viewportSelector;
  const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Space', ' ']);
  const inputs = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
  const bindings = new Map();
  const userTouchedPanels = new WeakSet();
  const positions = new Map(Object.entries(initialPositions));
  let options = { ...defaults, ...config };
  let scanRoot;
  let fallbackRoot;
  let scanTimer;
  let unloadTimer;
  let unloading = false;
  let disposed = false;

  const now = () => performance.now();
  const measure = (viewport) => {
    const { scrollTop, scrollHeight, clientHeight } = viewport;
    return { scrollTop: Math.max(0, scrollTop), scrollHeight, clientHeight };
  };
  const steps = (viewport) => viewport.querySelectorAll('[data-step-index]');
  const findViewport = (panel) => panel.querySelector(viewportPath) || panel.querySelector(viewportSelector);
  const indexOfStep = (node) => {
    const value = node.getAttribute('data-step-index');
    const index = value === null || !value.trim() ? NaN : Number(value);
    return Number.isSafeInteger(index) && index >= 0 ? index : null;
  };
  const rectOf = (node, stepIndex) => {
    const { top, bottom } = node.getBoundingClientRect();
    return { stepIndex, top, bottom };
  };

  function prune() {
    if (positions.size <= options.maxSavedConversations) return;
    const ordered = [...positions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const record of ordered.slice(options.maxSavedConversations)) positions.delete(record.cascadeId);
  }

  const samePosition = (record, previous) => previous
    && Object.keys(record).every((key) => key === 'updatedAt' || record[key] === previous[key]);

  function takeSnapshot(binding) {
    const { viewport, cascadeId } = binding;
    if (binding.awaitingUserScroll || !viewport.isConnected
      || binding.panel.getAttribute('data-cascade-id') !== cascadeId) return;
    const metrics = measure(viewport);
    if (shouldIgnoreSave(metrics, { isRestoring: binding.restore !== null, isUnloading: unloading || disposed,
      existing: positions.get(cascadeId) })) return;
    const viewportTop = viewport.getBoundingClientRect().top;
    const candidates = [];
    for (const node of steps(viewport)) {
      const stepIndex = indexOfStep(node);
      if (stepIndex === null) continue;
      const rect = rectOf(node, stepIndex);
      candidates.push(rect);
      if (isAnchorCandidateVisible(rect, viewportTop)) break;
    }
    const anchor = pickTopAnchor(viewportTop, candidates);
    const maxTop = metrics.scrollHeight - metrics.clientHeight;
    const record = {
      cascadeId, isAtBottom: computeIsAtBottom(metrics, options.bottomThresholdPx),
      stepIndex: anchor?.stepIndex ?? null, offsetFromViewportTop: anchor?.offsetFromViewportTop ?? null,
      ...metrics, scrollRatio: maxTop > 0 ? Math.min(metrics.scrollTop / maxTop, 1) : 0, updatedAt: Date.now(),
    };
    if (samePosition(record, binding.pending ?? binding.published)) return;
    positions.set(cascadeId, record);
    prune();
    binding.pending = record;
  }

  function sendRecord(record) {
    try {
      const bridge = window.__agyUiToolkitBridge;
      if (typeof bridge !== 'function') return false;
      bridge(JSON.stringify({ module: 'scroll-keeper', type: 'save', payload: record }));
      return true;
    } catch {
      return false;
    }
  }

  function publish(binding) {
    const record = binding.pending;
    if (!record) return;
    if (!samePosition(record, binding.published)) {
      binding.publishedAt = now();
      if (!sendRecord(record)) return;
      binding.published = record;
    }
    binding.pending = null;
  }

  function clearSaveTimers(binding) {
    clearTimeout(binding.throttle);
    clearTimeout(binding.debounce);
    binding.throttle = binding.debounce = undefined;
  }

  function isProgrammatic(binding) {
    const { programmatic, viewport } = binding;
    return programmatic && now() < programmatic.until && Math.abs(viewport.scrollTop - programmatic.top) <= 2;
  }

  function onScroll(binding) {
    if (binding.restore || binding.awaitingUserScroll || disposed || unloading || isProgrammatic(binding)) return;
    binding.skipCapture = false;
    // 缓存立即采样，桥接限频；React 可以在下一条滚动事件后立刻卸载旧 DOM。
    takeSnapshot(binding);
    if (!binding.pending) return;
    const delay = 150 - (now() - binding.publishedAt);
    if (delay <= 0) {
      clearTimeout(binding.throttle);
      binding.throttle = undefined;
      publish(binding);
    } else if (binding.throttle === undefined) {
      binding.throttle = setTimeout(() => {
        binding.throttle = undefined;
        publish(binding);
      }, delay);
    }
    clearTimeout(binding.debounce);
    binding.debounce = setTimeout(() => flush(binding, true), 250);
  }

  function flush(binding, sample) {
    clearSaveTimers(binding);
    if (sample && !binding.skipCapture && !isProgrammatic(binding)) takeSnapshot(binding);
    publish(binding);
  }

  class RestoreSession {
    constructor(binding, saved) {
      this.binding = binding;
      this.saved = saved;
      this.phase = 'waiting';
      this.deadline = now() + options.restoreWindowMs;
      this.probes = 0;
      this.noProgress = 0;
      this.historyExhausted = false;
      this.waitingForSteps = false;
      this.stableSince = null;
      this.children = new Set();
      this.mutations = new MutationObserver(() => {
        this.watchChildren();
        this.schedule();
      });
      this.resize = new ResizeObserver(() => this.schedule());
      this.resize.observe(binding.viewport);
      this.watchChildren();
      this.mutations.observe(binding.viewport,
        { childList: true, subtree: true, attributes: true, attributeFilter: ['data-step-index'] });
      this.arm(this.deadline);
      this.schedule();
    }

    watchChildren() {
      const current = new Set(this.binding.viewport.children);
      for (const child of this.children) if (!current.has(child)) this.resize.unobserve(child);
      for (const child of current) if (!this.children.has(child)) this.resize.observe(child);
      this.children = current;
    }

    schedule() {
      if (this.frame !== undefined || this.phase === 'idle') return;
      this.frame = requestAnimationFrame(() => {
        this.frame = undefined;
        this.tick();
      });
    }

    arm(deadline) {
      if (this.timer !== undefined && this.timerAt === deadline) return;
      clearTimeout(this.timer);
      this.timerAt = deadline;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.tick();
      }, Math.max(0, deadline - now()));
    }

    jump(top) {
      this.binding.programmatic = { top, until: now() + 200 };
      this.binding.viewport.scrollTo({ top, behavior: 'instant' });
    }

    describe(metrics) {
      const { viewport } = this.binding;
      let minStepIndex = null;
      const stepRects = [];
      for (const step of steps(viewport)) {
        const index = indexOfStep(step);
        if (index === null) continue;
        minStepIndex = minStepIndex === null ? index : Math.min(index, minStepIndex);
        if (index === this.saved.stepIndex) stepRects.push(rectOf(step, index));
      }
      return { ...metrics, minStepIndex, stepRects, viewportTop: viewport.getBoundingClientRect().top };
    }

    paginate(snapshot, time) {
      if (this.phase !== 'history') {
        this.phase = 'history';
        this.deadline = time + options.paginateTimeoutMs;
      }
      if (snapshot.scrollTop <= 2 && !this.lifting) {
        // 仍在顶部时先离开哨兵一帧，下一次 top=0 才能重新触发 IntersectionObserver。
        this.lifting = true;
        this.jump(Math.min(snapshot.clientHeight, snapshot.scrollHeight - snapshot.clientHeight));
        this.arm(this.deadline);
        this.schedule();
        return;
      }
      this.lifting = false;
      this.probes++;
      const duration = Math.min(750, Math.max(1, Math.floor(options.paginateTimeoutMs / Math.max(2, options.maxPaginateSteps))));
      this.probe = { min: snapshot.minStepIndex, end: Math.min(this.deadline, time + duration) };
      this.jump(0);
      this.arm(this.probe.end);
    }

    tick() {
      if (this.phase === 'idle') return;
      const binding = this.binding;
      if (!binding.viewport.isConnected || binding.panel.getAttribute('data-cascade-id') !== binding.cascadeId) {
        this.cancel('detached');
        return;
      }
      const time = now();
      const metrics = measure(binding.viewport);
      if (metrics.scrollHeight <= metrics.clientHeight || metrics.clientHeight < 50) {
        if (time >= this.deadline) this.cancel('no_overflow');
        else this.arm(this.deadline);
        return;
      }
      if (this.phase !== 'history' && time >= this.deadline) {
        this.cancel('timeout');
        return;
      }
      const snapshot = this.describe(metrics);
      if (this.probe) {
        const progressed = snapshot.minStepIndex !== null && snapshot.minStepIndex < this.probe.min;
        if (progressed || snapshot.stepRects.length) this.noProgress = 0;
        else if (options.autoPaginateHistory && time < this.probe.end) {
          this.arm(this.probe.end);
          return;
        } else this.noProgress++;
        this.probe = null;
      }

      if (!options.autoPaginateHistory || this.probes >= options.maxPaginateSteps
        || this.noProgress >= 2 || (this.phase === 'history' && time >= this.deadline)) this.historyExhausted = true;
      snapshot.autoPaginateHistory = !this.historyExhausted && (this.phase !== 'settling' || this.waitingForSteps);
      const result = computeRestoreTarget(this.saved, snapshot);
      if (result.action === 'paginate_up') {
        this.paginate(snapshot, time);
        return;
      }
      if (result.action === 'skip') {
        this.cancel(result.reason);
        return;
      }
      if (this.phase !== 'settling') {
        this.phase = 'settling';
        this.deadline = time + options.restoreWindowMs;
        this.stableSince = null;
        this.waitingForSteps = this.saved.stepIndex != null && this.probes === 0;
      }
      // 视口先有溢出不代表历史已加载；先定位兜底，等首批步骤再决定是否翻页。
      this.waitingForSteps &&= !this.historyExhausted && snapshot.minStepIndex === null;
      if (Math.abs(metrics.scrollTop - result.top) > 2) {
        this.stableSince = null;
        this.jump(result.top);
      } else {
        this.stableSince ??= time;
        const nearBottom = computeIsAtBottom({ ...metrics, scrollTop: result.top }, options.bottomThresholdPx);
        if (!this.waitingForSteps && !nearBottom && time - this.stableSince >= options.settleMs) {
          this.cancel('settled');
          return;
        }
      }
      this.arm(this.deadline);
      this.schedule();
    }

    cancel(reason) {
      if (this.phase === 'idle') return;
      this.phase = 'idle';
      this.binding.lastRestoreReason = reason;
      if (reason === 'settled' || reason === 'timeout' || reason === 'no_overflow' || reason === 'no_target') {
        this.binding.awaitingUserScroll = true;
      }
      if (this.binding.restore === this) this.binding.restore = null;
      this.resize.disconnect();
      this.mutations.disconnect();
      clearTimeout(this.timer);
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    }
  }

  function unbind(binding, save) {
    binding.viewport.removeEventListener('scroll', binding.scroll);
    binding.restore?.cancel('unbound');
    if (save) flush(binding, false);
    else clearSaveTimers(binding);
    bindings.delete(binding.viewport);
  }

  function bind(viewport, panel, cascadeId) {
    const binding = { viewport, panel, cascadeId, restore: null, pending: null, publishedAt: -Infinity, skipCapture: true };
    binding.scroll = () => onScroll(binding);
    bindings.set(viewport, binding);
    viewport.addEventListener('scroll', binding.scroll, { passive: true });
    const touchedPanel = userTouchedPanels.delete(panel);
    const touchedViewport = userTouchedPanels.delete(viewport);
    const saved = positions.get(cascadeId);
    if (saved && !saved.isAtBottom && !touchedPanel && !touchedViewport) binding.restore = new RestoreSession(binding, saved);
  }

  const mainObserver = new MutationObserver(scheduleScan);
  const rootObserver = new MutationObserver(scheduleScan);
  function observeRoots() {
    const fallback = document.querySelector('#root') || document.documentElement || document;
    const main = document.querySelector('[data-main-content-body]') || fallback;
    if (scanRoot !== main || fallbackRoot !== fallback) {
      mainObserver.disconnect();
      rootObserver.disconnect();
      mainObserver.observe(main, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-cascade-id'] });
      if (main !== fallback) rootObserver.observe(fallback, { subtree: true, childList: true });
      scanRoot = main;
      fallbackRoot = fallback;
    }
  }

  function scan() {
    if (disposed || !options.enabled) return;
    observeRoots();
    const live = new Map();
    for (const panel of document.querySelectorAll(panelSelector)) {
      const cascadeId = panel.getAttribute('data-cascade-id');
      const viewport = findViewport(panel);
      if (viewport?.isConnected && cascadeId) live.set(viewport, { panel, cascadeId });
    }
    for (const [viewport, binding] of bindings) {
      const next = live.get(viewport);
      if (next?.cascadeId !== binding.cascadeId || next.panel !== binding.panel) unbind(binding, true);
    }
    for (const [viewport, { panel, cascadeId }] of live) {
      if (!bindings.has(viewport)) bind(viewport, panel, cascadeId);
    }
  }

  function scheduleScan() {
    if (disposed || !options.enabled || scanTimer !== undefined) return;
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      scan();
    }, 80);
  }

  function yieldToUser(binding) {
    binding.restore?.cancel('user_input');
    binding.awaitingUserScroll = false;
    binding.programmatic = undefined;
  }

  function rememberInput(panel, viewport) {
    userTouchedPanels.add(panel);
    if (viewport) userTouchedPanels.add(viewport);
  }

  function onInput(event) {
    if (!options.enabled) return;
    const keyboard = event.type === 'keydown';
    if (keyboard && !scrollKeys.has(event.code) && !scrollKeys.has(event.key)) return;
    const panel = event.target?.closest?.(panelSelector);
    if (panel) {
      const viewport = findViewport(panel);
      const binding = bindings.get(viewport);
      if (binding?.panel === panel && binding.cascadeId === panel.getAttribute('data-cascade-id')) yieldToUser(binding);
      else rememberInput(panel, viewport);
    } else if (keyboard) {
      const { pathname, search } = window.location;
      const { focusedId } = parseCascadeIdsFromPath(pathname, search);
      if (!focusedId) return;
      for (const binding of bindings.values()) if (binding.cascadeId === focusedId) yieldToUser(binding);
      for (const panel of document.querySelectorAll(panelSelector)) {
        if (panel.getAttribute('data-cascade-id') !== focusedId) continue;
        const viewport = findViewport(panel);
        const binding = bindings.get(viewport);
        if (binding?.panel !== panel || binding.cascadeId !== focusedId) rememberInput(panel, viewport);
      }
    }
  }

  const flushAll = () => { for (const binding of bindings.values()) flush(binding, true); };
  const onVisibility = () => { if (document.visibilityState === 'hidden') flushAll(); };
  function beforeUnload() {
    flushAll();
    unloading = true;
    clearTimeout(unloadTimer);
    unloadTimer = setTimeout(() => { unloading = false; }, 0);
  }

  function pause(save) {
    clearTimeout(scanTimer);
    scanTimer = undefined;
    mainObserver.disconnect();
    rootObserver.disconnect();
    scanRoot = fallbackRoot = undefined;
    for (const binding of bindings.values()) unbind(binding, save);
  }

  for (const event of inputs) window.addEventListener(event, onInput, { capture: true, passive: true });
  window.navigation?.addEventListener?.('currententrychange', scheduleScan);
  window.addEventListener('popstate', scheduleScan);
  window.addEventListener('beforeunload', beforeUnload);
  document.addEventListener('visibilitychange', onVisibility);
  prune();
  scan();

  return {
    dispatch(command, payload) {
      if (command === 'configure') {
        options = { ...options, ...payload };
        prune();
        if (options.enabled) {
          scan();
          for (const binding of bindings.values()) binding.restore?.schedule();
        } else pause(true);
        return true;
      }
      if (command === 'clear' && (payload?.all || payload?.cascadeId)) {
        if (payload.all) positions.clear();
        else positions.delete(payload.cascadeId);
        for (const binding of bindings.values()) {
          if (!payload.all && payload.cascadeId !== binding.cascadeId) continue;
          binding.restore?.cancel('cleared');
          clearSaveTimers(binding);
          binding.pending = binding.published = null;
          binding.publishedAt = -Infinity;
          binding.skipCapture = true;
        }
        return true;
      }
      if (command === 'rescan') {
        scheduleScan();
        return true;
      }
      if (command === 'snapshot') {
        return { positions: Object.fromEntries(positions), panels: [...bindings.values()].map((binding) => ({
          cascadeId: binding.cascadeId, phase: binding.restore?.phase ?? 'idle', lastRestoreReason: binding.lastRestoreReason,
        })) };
      }
      return false;
    },
    dispose(republish = true) {
      if (disposed) return;
      for (const binding of bindings.values()) {
        // bridge 调用成功不代表宿主收到；补报时保留采集时间，让清盘屏障仍然生效。
        const latest = binding.pending ?? (republish && !binding.skipCapture ? binding.published : null);
        if (latest) sendRecord(latest);
      }
      disposed = true;
      pause(false);
      clearTimeout(unloadTimer);
      for (const event of inputs) window.removeEventListener(event, onInput, true);
      window.navigation?.removeEventListener?.('currententrychange', scheduleScan);
      window.removeEventListener('popstate', scheduleScan);
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

export function scrollKeeperFactorySource() {
  const helpers = [computeIsAtBottom, computeRestoreTarget, isAnchorCandidateVisible, parseCascadeIdsFromPath,
    pickTopAnchor, shouldIgnoreSave].join('\n');
  return '(options => {\n' + helpers + '\nreturn (' + mountScrollKeeper + ')(options,'
    + pageValue(DEFAULT_CONFIG.modules[SCROLL_KEEPER_ID]) + ');\n})';
}

export function buildScrollKeeperScript({ config, initialPositions } = {}) {
  return buildPageBootstrap({ [SCROLL_KEEPER_ID]: scrollKeeperFactorySource() },
    { [SCROLL_KEEPER_ID]: { config, initialPositions } });
}
