export function parseCascadeIdsFromPath(pathname, search = '') {
  const route = /^\/c\/([a-z0-9_-]+(?:\+[a-z0-9_-]+)?)\/?$/i.exec(pathname);
  if (!route) return { cascadeIds: [], focusedId: null };
  const cascadeIds = route[1].split('+');
  const focused = new URLSearchParams(search).get('focused');
  return { cascadeIds, focusedId: cascadeIds.includes(focused) ? focused : cascadeIds[0] };
}

export function computeIsAtBottom({ scrollHeight, clientHeight, scrollTop }, thresholdPx = 72) {
  return scrollHeight <= clientHeight || scrollHeight - clientHeight - scrollTop <= thresholdPx;
}

export function isAnchorCandidateVisible(rect, viewportTop) {
  return rect.bottom > viewportTop + 4;
}

export function pickTopAnchor(viewportTop, stepRects) {
  const step = stepRects.find((rect) => isAnchorCandidateVisible(rect, viewportTop)) ?? stepRects.at(-1);
  return step ? { stepIndex: step.stepIndex, offsetFromViewportTop: step.top - viewportTop } : null;
}

export function computeRestoreTarget(saved, snapshot) {
  if (!saved || saved.isAtBottom) return { action: 'skip', reason: saved ? 'at_bottom' : 'no_record' };
  if (!snapshot || snapshot.clientHeight < 50) return { action: 'skip', reason: 'invalid_viewport' };
  const { minStepIndex, stepRects = [], scrollHeight, clientHeight, scrollTop } = snapshot;
  if (snapshot.autoPaginateHistory && saved.stepIndex != null && minStepIndex != null && minStepIndex > saved.stepIndex) {
    return { action: 'paginate_up', targetStepIndex: saved.stepIndex, currentMinStepIndex: minStepIndex };
  }
  const max = Math.max(0, scrollHeight - clientHeight);
  const clamp = (value) => Math.max(0, Math.min(value, max));
  const rect = stepRects.find((step) => step.stepIndex === saved.stepIndex);
  if (rect) {
    const viewportTop = snapshot.viewportTop ?? snapshot.top ?? 0;
    const top = clamp(scrollTop + (rect.top - viewportTop) - (saved.offsetFromViewportTop ?? 0));
    return { action: 'scroll_to_anchor', top, stepIndex: saved.stepIndex };
  }
  if (Number.isFinite(saved.scrollTop) && max > 0) {
    // 布局或已加载历史范围不同，旧的绝对像素就不再表示相同相对进度。
    const oldMax = saved.scrollHeight - saved.clientHeight;
    const useRatio = oldMax !== max && Number.isFinite(saved.scrollRatio) && saved.scrollRatio >= 0 && saved.scrollRatio <= 1;
    return { action: 'scroll_to_fallback', top: clamp(useRatio ? saved.scrollRatio * max : saved.scrollTop),
      mode: useRatio ? 'ratio' : 'absolute' };
  }
  return { action: 'skip', reason: 'no_target' };
}

export function shouldIgnoreSave(metrics, { isRestoring, isUnloading, existing } = {}) {
  if (isRestoring || isUnloading || metrics.clientHeight < 50) return true;
  return Boolean(existing && existing.scrollHeight > existing.clientHeight + 20
    && metrics.scrollHeight <= metrics.clientHeight && metrics.scrollTop === 0);
}
