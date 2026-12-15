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
  const mediaTags = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'HR', 'IFRAME', 'INPUT', 'TEXTAREA']);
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
  const measureWidth = (viewport) => {
    if (!viewport?.isConnected || viewport.clientHeight < 50) return null;
    const width = Number.isFinite(viewport.clientWidth) ? viewport.clientWidth : viewport.getBoundingClientRect?.().width;
    return Number.isFinite(width) && width > 0 ? width : null;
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
  const styleOf = (node) => (typeof getComputedStyle === 'function' ? getComputedStyle(node) : null);
  const elemOf = (node) => (node?.nodeType === 3 ? node.parentNode : node);
  const rectHeight = (rect) => rect.height ?? Math.max(0, (rect.bottom ?? 0) - (rect.top ?? 0));
  const rectWidth = (rect) => rect.width ?? Math.max(0, (rect.right ?? 0) - (rect.left ?? 0));
  const isEmptyRect = (rect) => !rect || (rectHeight(rect) <= 0 && rectWidth(rect) <= 0);
  const isAttachedToViewport = (viewport, node) => {
    const host = elemOf(node);
    return Boolean(host?.isConnected && viewport.contains(host));
  };

  const charRect = (range, textNode, index) => {
    const text = textNode.nodeValue;
    const code = text.charCodeAt(index);
    if (code >= 0xdc00 && code <= 0xdfff) return null;
    const end = Math.min(text.length, index + (code >= 0xd800 && code <= 0xdbff ? 2 : 1));
    range.setStart(textNode, index);
    range.setEnd(textNode, end);
    return range.getBoundingClientRect();
  };

  function findFirstVisibleTextChar(textNode, viewportTop, viewportBottom) {
    const text = textNode.nodeValue;
    if (!text || !/\S/.test(text) || typeof document.createRange !== 'function') return null;
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const box = range.getBoundingClientRect();
    if (!box || rectHeight(box) <= 0 || box.bottom <= viewportTop + 4 || box.top >= viewportBottom) return null;

    let lo = 1;
    let hi = text.length;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      range.setStart(textNode, 0);
      range.setEnd(textNode, mid);
      const rect = range.getBoundingClientRect();
      if (rect && rectHeight(rect) > 0 && rect.bottom > viewportTop + 4) {
        best = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (best < 1) return null;

    let start = best - 1;
    if (start > 0 && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--;
    for (let i = start; i < text.length; i++) {
      const rect = charRect(range, textNode, i);
      if (rect && rectHeight(rect) > 0 && rect.bottom > viewportTop + 4) {
        return { kind: 'range', node: textNode, charIndex: i, offsetFromViewportTop: rect.top - viewportTop };
      }
    }
    return null;
  }

  function captureLineAnchor(viewport) {
    const vpRect = viewport?.getBoundingClientRect?.();
    if (!vpRect || !viewport.isConnected) return null;
    const viewportTop = vpRect.top;
    const viewportBottom = vpRect.bottom ?? (viewportTop + viewport.clientHeight);

    function walk(node) {
      if (!node) return null;
      if (node.nodeType === 3) return findFirstVisibleTextChar(node, viewportTop, viewportBottom);
      // React DOM 的 childNodes 常含 Comment 等非元素节点，传给 getComputedStyle 会抛 TypeError。
      if (node.nodeType !== 1) return null;
      const style = node === viewport ? null : styleOf(node);
      if (style && (style.display === 'none' || style.visibility === 'hidden'
        || style.position === 'sticky' || style.position === 'fixed')) return null;
      const contents = style?.display === 'contents';
      const rect = node === viewport || contents ? null : node.getBoundingClientRect?.();
      if (rect) {
        if (isEmptyRect(rect)) return null;
        if (rect.bottom <= viewportTop + 4 || rect.top >= viewportBottom) return null;
      }
      const children = node.childNodes ?? node.children;
      if (children?.length) {
        for (const child of children) {
          const hit = walk(child);
          if (hit) return hit;
        }
      }
      if (node !== viewport && rect && rectHeight(rect) > 0 && rect.bottom > viewportTop + 4
        && (mediaTags.has(node.tagName) || (!children?.length && node.hasAttribute?.('data-step-index')))) {
        return { kind: 'element', node, offsetFromViewportTop: rect.top - viewportTop };
      }
      return null;
    }

    let fallbackStep = null;
    let hasSteps = false;
    for (const step of steps(viewport)) {
      hasSteps = true;
      const index = indexOfStep(step);
      if (index === null) continue;
      const rect = step.getBoundingClientRect();
      if (!isAnchorCandidateVisible(rect, viewportTop)) continue;
      fallbackStep ??= { kind: 'element', node: step, offsetFromViewportTop: rect.top - viewportTop };
      if (rect.top >= viewportBottom) break;
      const hit = walk(step);
      if (hit) return hit;
    }
    if (fallbackStep) return fallbackStep;
    return hasSteps ? null : walk(viewport);
  }

  function measureLineAnchor(viewport, anchor, metrics) {
    if (!anchor || !isAttachedToViewport(viewport, anchor.node)) return null;
    const vpRect = viewport.getBoundingClientRect?.();
    if (!vpRect) return null;
    let rect;
    if (anchor.kind === 'range') {
      if (typeof document.createRange !== 'function') return null;
      const text = anchor.node.nodeValue;
      if (!text || anchor.charIndex >= text.length) return null;
      rect = charRect(document.createRange(), anchor.node, anchor.charIndex);
      if (isEmptyRect(rect)) rect = elemOf(anchor.node)?.getBoundingClientRect?.();
    } else {
      rect = anchor.node.getBoundingClientRect?.();
    }
    if (isEmptyRect(rect)) return null;
    const max = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
    const top = Math.max(0, Math.min(metrics.scrollTop + (rect.top - vpRect.top) - anchor.offsetFromViewportTop, max));
    return { action: 'scroll_to_anchor', top };
  }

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
    binding.lineAnchor = captureLineAnchor(viewport);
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
    if (binding.restore || disposed || unloading || isProgrammatic(binding)) return;
    if (syncWidthChange(binding) || binding.awaitingUserScroll) return;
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
    constructor(binding, saved, mode = 'restore', lineAnchor = null) {
      this.binding = binding;
      this.saved = saved;
      this.mode = mode;
      this.lineAnchor = lineAnchor;
      this.phase = 'waiting';
      this.deadline = now() + options.restoreWindowMs;
      this.probes = 0;
      this.noProgress = 0;
      this.historyExhausted = mode === 'resize';
      this.followDisengaged = mode === 'resize';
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

    onWidthChange(time) {
      if (this.phase === 'idle') return;
      if (this.phase !== 'history') this.deadline = Math.max(this.deadline, time + options.restoreWindowMs);
      this.stableSince = null;
      this.arm(this.deadline);
      this.schedule();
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

    jump(top, { overshoot = true } = {}) {
      const { viewport } = this.binding;
      const before = viewport.scrollTop;
      // 从测量锚点到实际跳转之间内容可能收缩，按当前可达位置判断是否被反拉。
      const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      const target = Math.max(0, Math.min(top, max));
      const upward = before > target + 1;
      const settled = () => Math.abs(viewport.scrollTop - target) <= 2;
      const canNotify = typeof Event === 'function' && typeof viewport.dispatchEvent === 'function';
      const canOvershoot = canNotify && overshoot && target + 4 <= max;

      // AGY 2.39 的 ResizeObserver 会在原生 scroll 前跟底，须让宿主在本帧先看到位移。
      const notify = () => {
        if (canNotify) viewport.dispatchEvent(new Event('scroll'));
      };
      const move = (position) => {
        this.binding.programmatic = { top: position, until: now() + 200 };
        viewport.scrollTo({ top: position, behavior: 'instant' });
        notify();
      };

      // 只有向上的位移才能解除跟底；初始位置偏上时先越过目标再回跳。
      if (!this.followDisengaged && !upward && canOvershoot) move(target + 4);
      move(target);
      // 收缩或改宽时宿主可能同步弹回并刷新基线；只重试一次，避免与外部监听器互拉。
      if (this.mode !== 'resize' && !settled()) move(target);
      if (canNotify && settled() && (upward || canOvershoot)) this.followDisengaged = true;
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
        this.jump(Math.min(snapshot.clientHeight, snapshot.scrollHeight - snapshot.clientHeight), { overshoot: false });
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
      const lineResult = this.mode === 'resize' ? measureLineAnchor(binding.viewport, this.lineAnchor, metrics) : null;
      const result = lineResult ?? computeRestoreTarget(this.saved, snapshot);
      if (result.action === 'paginate_up') {
        this.paginate(snapshot, time);
        return;
      }
      this.lifting = false;
      if (result.action === 'skip') {
        this.cancel(result.reason);
        return;
      }
      if (this.phase !== 'settling') {
        this.phase = 'settling';
        this.deadline = time + options.restoreWindowMs;
        this.stableSince = null;
        this.waitingForSteps = this.mode !== 'resize' && this.saved?.stepIndex != null && this.probes === 0;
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
      if (this.mode === 'restore' && (reason === 'settled' || reason === 'timeout') && !this.saved?.isAtBottom
        && measureWidth(this.binding.viewport) !== null) {
        this.binding.lineAnchor = captureLineAnchor(this.binding.viewport);
      }
      if (this.mode !== 'resize'
        && (reason === 'settled' || reason === 'timeout' || reason === 'no_overflow' || reason === 'no_target')) {
        this.binding.awaitingUserScroll = true;
      }
      if (this.binding.restore === this) this.binding.restore = null;
      this.resize.disconnect();
      this.mutations.disconnect();
      clearTimeout(this.timer);
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    }
  }

  const anchorRecord = (binding) => {
    const saved = positions.get(binding.cascadeId);
    return saved && !saved.isAtBottom ? saved : null;
  };

  function syncWidthChange(binding) {
    if (disposed || unloading || !options.enabled) return false;
    const width = measureWidth(binding.viewport);
    if (width === null) return false;
    if (binding.lastWidth === null) {
      binding.lastWidth = width;
      return false;
    }
    // 比较上次已确认宽度而非逐帧覆盖，避免动画或慢速拖拽按 1px 步进时漏检。
    if (Math.abs(width - binding.lastWidth) < 2) return false;
    binding.lastWidth = width;
    if (binding.restore) {
      binding.restore.onWidthChange(now());
      return true;
    }
    const saved = anchorRecord(binding);
    if (saved) binding.restore = new RestoreSession(binding, saved, 'resize', binding.lineAnchor);
    // 只要伴随有效宽度变化，就拦住当帧可能漂移的 scroll 采样，避免覆盖贴底/空记录或原锚点。
    return true;
  }

  const viewportResizeObserver = new ResizeObserver((entries) => {
    if (disposed || !options.enabled || !Array.isArray(entries)) return;
    for (const entry of entries) {
      const binding = bindings.get(entry.target);
      if (binding) syncWidthChange(binding);
    }
  });

  function unbind(binding, save) {
    binding.viewport.removeEventListener('scroll', binding.scroll);
    viewportResizeObserver.unobserve(binding.viewport);
    binding.restore?.cancel('unbound');
    if (save) flush(binding, false);
    else clearSaveTimers(binding);
    bindings.delete(binding.viewport);
  }

  function bind(viewport, panel, cascadeId) {
    const binding = {
      viewport, panel, cascadeId, restore: null, pending: null, publishedAt: -Infinity, skipCapture: true,
      lastWidth: measureWidth(viewport),
    };
    binding.scroll = () => onScroll(binding);
    bindings.set(viewport, binding);
    viewport.addEventListener('scroll', binding.scroll, { passive: true });
    viewportResizeObserver.observe(viewport);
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
    const width = measureWidth(binding.viewport);
    if (width !== null) binding.lastWidth = width;
  }

  function rememberInput(panel, viewport) {
    userTouchedPanels.add(panel);
    if (viewport) userTouchedPanels.add(viewport);
  }

  function refreshLineAnchors() {
    if (disposed || unloading || !options.enabled) return;
    for (const binding of bindings.values()) {
      if (binding.restore || binding.awaitingUserScroll || !anchorRecord(binding)) continue;
      const width = measureWidth(binding.viewport);
      if (width === null || binding.lastWidth === null || Math.abs(width - binding.lastWidth) >= 2) continue;
      binding.lineAnchor = captureLineAnchor(binding.viewport);
    }
  }

  function onInput(event) {
    if (!options.enabled) return;
    const keyboard = event.type === 'keydown';
    if (event.type === 'pointerdown' || keyboard) refreshLineAnchors();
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
    viewportResizeObserver.disconnect();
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
          binding.lineAnchor = null;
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
