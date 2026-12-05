import { DEFAULT_CONFIG, SUBAGENT_MODEL_BADGE_ID } from '../../config.mjs';
import { buildPageBootstrap, pageValue } from '../page-runtime.mjs';
import { pickBadgeMode } from './format.mjs';

// 整个工厂连同 pickBadgeMode 一起序列化；测试与 Chrome 执行的是同一份代码。
function mountSubagentModelBadge({ config = {}, initialModels = {} } = {}, defaults) {
  const moduleId = 'subagent-model-badge';
  const badgeAttr = 'data-agy-ui-toolkit';
  const styleAttr = 'data-agy-ui-toolkit-style';
  const tooltipAttr = 'data-agy-ui-toolkit-tooltip';
  const subagentConvSelector = '[data-testid="subagent-tab-conversation"][data-cascade-id]';
  const fullViewSelector = '[data-testid="conversation-view"][data-cascade-id]';
  const composerSelector = '[data-testid="subagent-tab-composer"]';
  const footerSelector = '.agy-composer-footer';
  const inputFooterSelector = '[data-testid="agent-input-box"] .agy-composer-footer';
  const modelTriggerSelector = '[data-testid="model-selector-trigger"]';
  const badgeSelector = '[' + badgeAttr + '="' + moduleId + '"]';
  const styleSelector = '[' + styleAttr + '="' + moduleId + '"]';
  const subagentTitlePattern = /subagent|子代理|子智能体/i;
  const nonContainerTags = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SVG', 'IMG', 'PATH']);

  const cssText = [
    '.agy-ut-smb-badge{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px 0 4px;margin-left:2px;border-radius:999px;font-size:12px;line-height:1;font-weight:500;color:var(--secondary-foreground,inherit);background:color-mix(in srgb,var(--secondary-foreground,currentColor) 7%,transparent);border:1px solid color-mix(in srgb,var(--secondary-foreground,currentColor) 14%,transparent);user-select:none;max-width:100%;min-width:0;flex-shrink:1;white-space:nowrap;overflow:hidden;cursor:default;outline:none;transition:background-color .15s ease,border-color .15s ease,opacity .15s ease;box-sizing:border-box;vertical-align:middle;}',
    '.agy-ut-smb-badge:hover,.agy-ut-smb-badge:focus-visible{background:color-mix(in srgb,var(--secondary-foreground,currentColor) 12%,transparent);border-color:color-mix(in srgb,var(--secondary-foreground,currentColor) 24%,transparent);}',
    '.agy-ut-smb-badge[data-status="pending"]{opacity:.72;padding:0 7px;}',
    '.agy-ut-smb-badge[data-mode="narrow"]{padding:0 6px 0 3px;gap:4px;}',
    '.agy-ut-smb-badge[data-mode="tiny"]{padding:0 3px;gap:0;}',
    '.agy-ut-smb-keycap{display:inline-flex;align-items:baseline;gap:1px;padding:2px 4px;border-radius:5px;font-size:10.5px;line-height:1;font-weight:600;letter-spacing:-.01em;white-space:nowrap;background:color-mix(in srgb,var(--secondary-foreground,currentColor) 10%,transparent);border:1px solid color-mix(in srgb,var(--secondary-foreground,currentColor) 16%,transparent);flex-shrink:0;}',
    '.agy-ut-smb-badge[data-tiered="true"] .agy-ut-smb-keycap{border-style:dashed;}',
    '.agy-ut-smb-keycap-num{font-size:9px;opacity:.72;font-weight:600;}',
    '.agy-ut-smb-keycap-sym{font-weight:700;}',
    '.agy-ut-smb-keycap-star{font-size:9px;opacity:.85;margin-left:.5px;}',
    '.agy-ut-smb-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.agy-ut-smb-effort{flex-shrink:0;font-size:11px;font-weight:600;opacity:.95;}',
    '.agy-ut-smb-effort[data-tone="xhigh"]{color:rgb(139,92,246);}',
    '.agy-ut-smb-effort[data-tone="high"]{color:rgb(217,119,6);}',
    '.agy-ut-smb-effort[data-tone="medium"]{color:rgb(59,130,246);}',
    '.agy-ut-smb-effort[data-tone="low"]{color:var(--muted-foreground,#71717a);}',
    '.agy-ut-smb-dot{width:4px;height:4px;border-radius:999px;background:rgb(139,92,246);flex-shrink:0;}',
    '.agy-ut-smb-tooltip{position:fixed;z-index:2147483647;pointer-events:none;max-width:340px;padding:8px 10px;border-radius:10px;background:var(--popover,var(--background,#18181b));color:var(--popover-foreground,var(--foreground,#fafafa));border:1px solid var(--border,rgba(128,128,128,.24));box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:12px;line-height:1.45;display:flex;flex-direction:column;gap:4px;}',
    '.agy-ut-smb-tt-title{font-weight:600;word-break:break-word;}',
    '.agy-ut-smb-tt-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;padding:2px 6px;border-radius:5px;background:color-mix(in srgb,var(--secondary-foreground,currentColor) 9%,transparent);word-break:break-all;}',
    '.agy-ut-smb-tt-history{font-size:11px;opacity:.82;word-break:break-all;}',
    '.agy-ut-smb-tt-meta{font-size:10.5px;opacity:.68;}',
  ].join('');

  const models = new Map(Object.entries(initialModels));
  const bindings = new Map();
  let options = { ...defaults, ...config };
  let observedRoot;
  let scanTimer;
  let styleEl = null;
  let tooltipEl = null;
  let hoveredBinding = null;
  let lastSubscribedKey = null;
  let disposed = false;

  const isOwnNode = (node) => node?.getAttribute?.(badgeAttr) === moduleId
    || node?.getAttribute?.(tooltipAttr) === moduleId
    || node?.getAttribute?.(styleAttr) === moduleId;

  const isValidSlotContainer = (node) => Boolean(node) && !isOwnNode(node) && !nonContainerTags.has(node.tagName);

  const markNoTranslate = (node) => {
    node.setAttribute('translate', 'no');
    node.setAttribute('data-no-translate', 'true');
    node.setAttribute('data-ag-no-i18n', '');
    node.setAttribute('data-agy-no-translate', 'true');
    node.setAttribute('data-antigravity-zh-skip', '1');
  };

  const mainObserver = new MutationObserver((records) => {
    if (Array.isArray(records) && records.length && records.every((record) =>
      record?.target?.closest?.(badgeSelector) || record?.target?.closest?.('[' + tooltipAttr + '="' + moduleId + '"]'))) {
      return;
    }
    scheduleScan();
  });

  function withSelfMutation(fn) {
    try {
      return fn();
    } finally {
      // 同步排空自身 DOM 修改刚入队的 mutation 记录，防止微任务回调触发多余扫描。
      mainObserver.takeRecords?.();
    }
  }

  function ensureStyle() {
    if (styleEl?.isConnected) return;
    const host = document.head || document.documentElement || document.body;
    if (!host) return;
    withSelfMutation(() => {
      const existing = host.querySelector?.(styleSelector);
      if (existing) {
        styleEl = existing;
        return;
      }
      const el = document.createElement('style');
      el.setAttribute(styleAttr, moduleId);
      el.textContent = cssText;
      host.appendChild(el);
      styleEl = el;
    });
  }

  function removeStyle() {
    withSelfMutation(() => {
      styleEl?.remove?.();
      styleEl = null;
    });
  }

  function sendBridge(type, payload) {
    try {
      const bridge = window.__agyUiToolkitBridge;
      if (typeof bridge !== 'function') return false;
      bridge(JSON.stringify({ module: moduleId, type, payload }));
      return true;
    } catch {
      return false;
    }
  }

  function syncSubscriptions(cascadeIds, force = false) {
    const unique = [...new Set(cascadeIds)].sort();
    const key = unique.join(',');
    if (!force && key === lastSubscribedKey) return;
    lastSubscribedKey = key;
    sendBridge('subscribe', { cascadeIds: unique, force });
  }

  function footerWidthOf(footer) {
    const rectWidth = footer.getBoundingClientRect?.().width;
    if (Number.isFinite(rectWidth) && rectWidth > 0) return rectWidth;
    return Number.isFinite(footer.clientWidth) ? footer.clientWidth : 0;
  }

  function hasRobotIcon(node) {
    const text = node?.textContent || '';
    return text.includes('robot_2');
  }

  function findRolePill(footer) {
    const exact = footer.querySelector('[title="Subagent"]');
    if (exact && !isOwnNode(exact)) return exact;
    const leftGroup = footer.firstElementChild || footer;
    for (const candidate of leftGroup.querySelectorAll('[title]')) {
      if (isOwnNode(candidate)) continue;
      const title = candidate.getAttribute('title') || '';
      if (subagentTitlePattern.test(title) || hasRobotIcon(candidate)) return candidate;
    }
    return null;
  }

  function findSlot(footer, rolePill) {
    if (rolePill) {
      let sibling = rolePill.nextElementSibling;
      while (sibling) {
        if (isValidSlotContainer(sibling)) return sibling;
        sibling = sibling.nextElementSibling;
      }
      // 缺少独立空槽时挂回 rolePill 所在同级容器，绝不挂进 rolePill 内部。
      if (isValidSlotContainer(rolePill.parentNode)) return rolePill.parentNode;
    }
    const leftGroup = footer.firstElementChild;
    if (isValidSlotContainer(leftGroup)) {
      const containers = [...leftGroup.children].filter((child) => isValidSlotContainer(child));
      const inner = containers.at(-1);
      if (inner) {
        const innerContainers = [...inner.children].filter((child) => isValidSlotContainer(child) && child !== rolePill);
        return innerContainers.at(-1) || inner;
      }
      return leftGroup;
    }
    return footer;
  }

  function findTargets() {
    const found = new Map();
    for (const conv of document.querySelectorAll(subagentConvSelector)) {
      const cascadeId = conv.getAttribute('data-cascade-id');
      if (!cascadeId) continue;
      const container = conv.closest('[data-media-drop-scope="subpane"]')
        || conv.closest('[data-testid="subagent-tab-content"]')
        || conv.parentNode;
      const composer = container?.querySelector?.(composerSelector);
      const footer = composer?.querySelector?.(footerSelector);
      if (!footer?.isConnected || footer.querySelector(modelTriggerSelector)) continue;
      const rolePill = findRolePill(footer);
      const slot = findSlot(footer, rolePill);
      if (slot?.isConnected) found.set(footer, { cascadeId, footer, slot, kind: 'sidebar' });
    }

    if (options.showFullView !== false) {
      for (const panel of document.querySelectorAll(fullViewSelector)) {
        const cascadeId = panel.getAttribute('data-cascade-id');
        if (!cascadeId) continue;
        const footer = panel.querySelector(inputFooterSelector);
        if (!footer?.isConnected || found.has(footer)) continue;
        // 主会话带有原生 model-selector-trigger，绝不误挂；完整视图子代理带有子代理角色标识。
        if (footer.querySelector(modelTriggerSelector)) continue;
        const rolePill = findRolePill(footer);
        if (!rolePill) continue;
        const slot = findSlot(footer, rolePill);
        if (slot?.isConnected) found.set(footer, { cascadeId, footer, slot, kind: 'full-view' });
      }
    }
    return found;
  }

  function hideTooltip() {
    hoveredBinding = null;
    withSelfMutation(() => {
      tooltipEl?.remove?.();
      tooltipEl = null;
    });
  }

  function renderTooltipContent(binding) {
    if (!tooltipEl || !binding) return;
    const info = models.get(binding.cascadeId);
    withSelfMutation(() => {
      const nodes = [];
      const title = document.createElement('div');
      title.className = 'agy-ut-smb-tt-title notranslate';
      markNoTranslate(title);
      title.textContent = info?.status === 'ready' ? (info.fullTitle || info.rawId) : '等待子代理首步模型响应';
      nodes.push(title);

      if (info?.status === 'ready' && info.rawId) {
        const idLine = document.createElement('div');
        idLine.className = 'agy-ut-smb-tt-id notranslate';
        markNoTranslate(idLine);
        idLine.textContent = info.rawId;
        nodes.push(idLine);

        if (info.switched && Array.isArray(info.history) && info.history.length > 1) {
          const hist = document.createElement('div');
          hist.className = 'agy-ut-smb-tt-history notranslate';
          markNoTranslate(hist);
          hist.textContent = '切换轨迹：' + info.history.join(' → ');
          nodes.push(hist);
        }

        if (Number.isSafeInteger(info.stepIndex)) {
          const meta = document.createElement('div');
          meta.className = 'agy-ut-smb-tt-meta';
          meta.textContent = '最新推理步 Step #' + info.stepIndex;
          nodes.push(meta);
        }
      } else {
        const meta = document.createElement('div');
        meta.className = 'agy-ut-smb-tt-meta';
        meta.textContent = '首轮推理落盘后自动显示真实模型';
        nodes.push(meta);
      }

      tooltipEl.replaceChildren(...nodes);
    });
  }

  function positionTooltip(binding) {
    if (!tooltipEl || !binding?.badge?.isConnected) return;
    const rect = binding.badge.getBoundingClientRect();
    const viewW = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280;
    const tipRect = tooltipEl.getBoundingClientRect();
    const tipW = tipRect.width > 0 ? tipRect.width : 240;
    const tipH = tipRect.height > 0 ? tipRect.height : 64;
    const left = Math.max(8, Math.min(rect.left, viewW - tipW - 8));
    const above = rect.top - tipH - 8;
    const top = above >= 8 ? above : rect.bottom + 8;
    tooltipEl.style.left = Math.round(left) + 'px';
    tooltipEl.style.top = Math.round(top) + 'px';
  }

  function showTooltip(binding) {
    if (disposed || !options.enabled || !binding?.badge?.isConnected) return;
    hoveredBinding = binding;
    withSelfMutation(() => {
      if (!tooltipEl || !tooltipEl.isConnected) {
        const el = document.createElement('div');
        el.className = 'agy-ut-smb-tooltip notranslate';
        el.setAttribute(tooltipAttr, moduleId);
        el.setAttribute('role', 'tooltip');
        markNoTranslate(el);
        document.body?.appendChild(el);
        tooltipEl = el;
      }
    });
    renderTooltipContent(binding);
    positionTooltip(binding);
  }

  function createKeycap(keycap, showTieredStar) {
    const cap = document.createElement('span');
    cap.className = 'agy-ut-smb-keycap notranslate';
    markNoTranslate(cap);
    if (keycap?.num) {
      const num = document.createElement('span');
      num.className = 'agy-ut-smb-keycap-num';
      num.textContent = keycap.num;
      cap.appendChild(num);
    }
    const sym = document.createElement('span');
    sym.className = 'agy-ut-smb-keycap-sym';
    sym.textContent = keycap?.sym || '…';
    cap.appendChild(sym);
    if (showTieredStar) {
      const star = document.createElement('span');
      star.className = 'agy-ut-smb-keycap-star';
      star.textContent = '*';
      cap.appendChild(star);
    }
    return cap;
  }

  function renderBadge(binding) {
    const { badge, cascadeId, footer } = binding;
    const info = models.get(cascadeId);
    const mode = pickBadgeMode(footerWidthOf(footer));
    binding.mode = mode;

    withSelfMutation(() => {
      badge.setAttribute('data-cascade-id', cascadeId);
      badge.setAttribute('data-mode', mode);

      if (!info || info.status !== 'ready' || !info.rawId) {
        badge.setAttribute('data-status', 'pending');
        badge.removeAttribute('data-raw-model');
        badge.removeAttribute('data-switched');
        badge.removeAttribute('data-tiered');
        badge.setAttribute('aria-label', '子代理真实模型：等待首步响应');
        const label = document.createElement('span');
        label.className = 'agy-ut-smb-name notranslate';
        markNoTranslate(label);
        label.textContent = mode === 'regular' ? 'Model…' : '…';
        badge.replaceChildren(label);
        return;
      }

      badge.setAttribute('data-status', 'ready');
      badge.setAttribute('data-raw-model', info.rawId);
      if (info.switched) badge.setAttribute('data-switched', 'true');
      else badge.removeAttribute('data-switched');
      if (info.tiered) badge.setAttribute('data-tiered', 'true');
      else badge.removeAttribute('data-tiered');
      badge.setAttribute('aria-label', '子代理真实模型：' + (info.fullTitle || info.rawId) + ' (' + info.rawId + ')');

      const showName = mode === 'regular' || mode === 'compact';
      const showTieredStarOnKeycap = Boolean(info.tiered) && !showName;
      const children = [createKeycap(info.keycap, showTieredStarOnKeycap)];
      const labelText = info.label || info.rawId;
      if (showName && labelText !== info.keycap?.sym) {
        const name = document.createElement('span');
        name.className = 'agy-ut-smb-name notranslate';
        markNoTranslate(name);
        name.textContent = labelText;
        children.push(name);
      }
      if (info.effort && mode !== 'tiny') {
        const effort = document.createElement('span');
        effort.className = 'agy-ut-smb-effort notranslate';
        effort.setAttribute('data-tone', info.effort.tone || 'low');
        markNoTranslate(effort);
        effort.textContent = mode === 'regular' ? info.effort.label : info.effort.short;
        children.push(effort);
      }
      if (info.switched && mode !== 'tiny') {
        const dot = document.createElement('span');
        dot.className = 'agy-ut-smb-dot';
        dot.setAttribute('aria-hidden', 'true');
        children.push(dot);
      }
      badge.replaceChildren(...children);
    });

    if (hoveredBinding === binding) {
      renderTooltipContent(binding);
      positionTooltip(binding);
    }
  }

  function createBadgeElement(binding) {
    const badge = document.createElement('span');
    badge.className = 'agy-ut-smb-badge notranslate';
    badge.setAttribute(badgeAttr, moduleId);
    badge.setAttribute('role', 'note');
    badge.setAttribute('tabindex', '0');
    badge.setAttribute('data-no-drag', '');
    markNoTranslate(badge);

    binding.onEnter = () => showTooltip(binding);
    binding.onLeave = () => { if (hoveredBinding === binding) hideTooltip(); };

    badge.addEventListener('mouseenter', binding.onEnter);
    badge.addEventListener('mouseleave', binding.onLeave);
    badge.addEventListener('focus', binding.onEnter);
    badge.addEventListener('blur', binding.onLeave);
    return badge;
  }

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => {
      if (disposed || !options.enabled) return;
      if (!Array.isArray(entries) || !entries.length) {
        for (const binding of bindings.values()) renderBadge(binding);
        return;
      }
      for (const entry of entries) {
        const binding = bindings.get(entry.target);
        if (binding) renderBadge(binding);
      }
    })
    : null;

  function unbind(binding) {
    if (hoveredBinding === binding) hideTooltip();
    resizeObserver?.unobserve(binding.footer);
    binding.badge.removeEventListener('mouseenter', binding.onEnter);
    binding.badge.removeEventListener('mouseleave', binding.onLeave);
    binding.badge.removeEventListener('focus', binding.onEnter);
    binding.badge.removeEventListener('blur', binding.onLeave);
    withSelfMutation(() => { binding.badge.remove(); });
    bindings.delete(binding.footer);
  }

  function bind({ cascadeId, footer, slot, kind }) {
    withSelfMutation(() => {
      for (const stale of footer.querySelectorAll(badgeSelector)) stale.remove();
    });
    const binding = { cascadeId, footer, slot, kind, mode: 'regular', badge: null };
    binding.badge = createBadgeElement(binding);
    bindings.set(footer, binding);
    withSelfMutation(() => { slot.appendChild(binding.badge); });
    resizeObserver?.observe(footer);
    renderBadge(binding);
  }

  function observeRoots() {
    const root = document.querySelector('#root') || document.documentElement || document;
    // 子代理侧栏位于右侧 aux-pane，直接观察 #root 的子树与 data-cascade-id 变更。
    if (observedRoot !== root) {
      mainObserver.disconnect();
      mainObserver.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-cascade-id'] });
      observedRoot = root;
    }
  }

  function scan(forceSubscribe = false) {
    if (disposed || !options.enabled) return;
    ensureStyle();
    observeRoots();
    const live = findTargets();

    for (const [footer, binding] of [...bindings]) {
      const next = live.get(footer);
      if (!next || next.slot !== binding.slot || !binding.badge.isConnected) {
        unbind(binding);
      } else if (next.cascadeId !== binding.cascadeId || next.kind !== binding.kind) {
        binding.cascadeId = next.cascadeId;
        binding.kind = next.kind;
        renderBadge(binding);
      }
    }

    for (const [footer, target] of live) {
      if (!bindings.has(footer)) bind(target);
    }

    const activeIds = [...bindings.values()].map((binding) => binding.cascadeId);
    syncSubscriptions(activeIds, forceSubscribe);
  }

  function scheduleScan() {
    if (disposed || !options.enabled || scanTimer !== undefined) return;
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      scan(false);
    }, 80);
  }

  function pause(clearHostSubscription) {
    clearTimeout(scanTimer);
    scanTimer = undefined;
    mainObserver.disconnect();
    resizeObserver?.disconnect();
    observedRoot = undefined;
    for (const binding of [...bindings.values()]) unbind(binding);
    hideTooltip();
    removeStyle();
    if (clearHostSubscription) syncSubscriptions([], false);
  }

  const onWindowChange = () => {
    if (hoveredBinding) positionTooltip(hoveredBinding);
  };

  window.navigation?.addEventListener?.('currententrychange', scheduleScan);
  window.addEventListener('popstate', scheduleScan);
  window.addEventListener('resize', onWindowChange);
  scan(true);

  return {
    dispatch(command, payload) {
      if (command === 'configure') {
        const wasEnabled = options.enabled;
        options = { ...options, ...payload };
        if (options.enabled) {
          scan(!wasEnabled);
        } else {
          pause(true);
        }
        return true;
      }
      if (command === 'updateModels' && payload?.models && typeof payload.models === 'object') {
        for (const [cascadeId, info] of Object.entries(payload.models)) {
          if (info && typeof info === 'object') models.set(cascadeId, info);
        }
        for (const binding of bindings.values()) {
          if (Object.hasOwn(payload.models, binding.cascadeId)) renderBadge(binding);
        }
        return true;
      }
      if (command === 'rescan') {
        scheduleScan();
        return true;
      }
      if (command === 'snapshot') {
        return {
          enabled: options.enabled,
          badges: [...bindings.values()].map((binding) => ({
            cascadeId: binding.cascadeId,
            kind: binding.kind,
            mode: binding.mode,
            rawId: models.get(binding.cascadeId)?.rawId ?? null,
            text: binding.badge.textContent,
          })),
        };
      }
      return false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pause(false);
      window.navigation?.removeEventListener?.('currententrychange', scheduleScan);
      window.removeEventListener('popstate', scheduleScan);
      window.removeEventListener('resize', onWindowChange);
    },
  };
}

export function subagentModelBadgeFactorySource() {
  return '(options => {\n' + pickBadgeMode + '\nreturn (' + mountSubagentModelBadge + ')(options,'
    + pageValue(DEFAULT_CONFIG.modules[SUBAGENT_MODEL_BADGE_ID]) + ');\n})';
}

export function buildSubagentModelBadgeScript({ config, initialModels } = {}) {
  return buildPageBootstrap({ [SUBAGENT_MODEL_BADGE_ID]: subagentModelBadgeFactorySource() },
    { [SUBAGENT_MODEL_BADGE_ID]: { config, initialModels } });
}
