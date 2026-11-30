import { isObject } from '../../json-file.mjs';

export const isCascadeId = (id) => typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id);
export const isPositionTimestamp = (value) => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const isoTimestamp = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;

function normalizeTimestamp(value) {
  if (isPositionTimestamp(value)) return value;
  const date = typeof value === 'string' && isoTimestamp.exec(value)?.[1];
  if (!date) return null;
  // Date.parse 会把不存在的日期（如 2 月 30 日）归一成下个月。
  const day = new Date(date);
  if (!Number.isFinite(+day) || !day.toISOString().startsWith(date + 'T')) return null;
  const time = Date.parse(value);
  return isPositionTimestamp(time) ? time : null;
}

export function normalizeScrollPosition(record) {
  if (!isObject(record)) return null;
  const { cascadeId, isAtBottom, stepIndex, offsetFromViewportTop, scrollTop, scrollHeight, clientHeight, scrollRatio } = record;
  const updatedAt = normalizeTimestamp(record.updatedAt);
  if (!isCascadeId(cascadeId) || typeof isAtBottom !== 'boolean' || updatedAt === null
    || !(stepIndex === null || (Number.isSafeInteger(stepIndex) && stepIndex >= 0))
    || !(offsetFromViewportTop === null || Number.isFinite(offsetFromViewportTop))
    || !nonnegative(scrollTop) || !nonnegative(scrollHeight) || scrollTop > scrollHeight || !nonnegative(clientHeight)
    || !nonnegative(scrollRatio) || scrollRatio > 1) return null;
  // 只允许位置字段进入文件或页面快照。
  return { cascadeId, isAtBottom, stepIndex, offsetFromViewportTop, scrollTop, scrollHeight, clientHeight, scrollRatio, updatedAt };
}
