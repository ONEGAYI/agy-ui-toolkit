import { open, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isCascadeId } from '../../cascade-id.mjs';
import { MAX_TIMER_MS } from '../../config.mjs';
import { formatModelInfo } from './format.mjs';

const CHUNK_BYTES = 64 * 1024;
const MAX_SUBSCRIPTIONS_PER_TARGET = 32;
const MAX_CACHE_ENTRIES = 200;
const MIN_POLL_INTERVAL_MS = 20;
const MAX_MODEL_ID_LENGTH = 128;

export function resolveAntigravityDir() {
  return process.env.AGY_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

function isValidPollInterval(value) {
  return Number.isSafeInteger(value) && value >= MIN_POLL_INTERVAL_MS && value <= MAX_TIMER_MS;
}

function isSafeModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_MODEL_ID_LENGTH
    && !/[\x00-\x1f\x7f]/.test(value);
}

function signatureOf(info) {
  return JSON.stringify([info.status, info.rawId, info.stepIndex, info.history]);
}

function toSafeModelMap(entries) {
  // 使用无原型对象 + defineProperty，确保 __proto__ 等合法 cascadeId 键不触发原型污染。
  const map = Object.create(null);
  for (const [id, info] of entries) {
    Object.defineProperty(map, id, { value: info, enumerable: true, writable: true, configurable: true });
  }
  return map;
}

function consumeLine(state, line) {
  // 仅处理 PLANNER_RESPONSE 步骤行，快速跳过其余正文与工具输出行。
  if (!line || !line.includes('"PLANNER_RESPONSE"') || !line.includes('"model"')) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (parsed?.type !== 'PLANNER_RESPONSE') return;
  const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (!isSafeModelId(model)) return;
  state.currentModel = model;
  if (state.history.at(-1) !== model) state.history.push(model);
  if (Number.isSafeInteger(parsed.step_index) && parsed.step_index >= 0) {
    state.stepIndex = parsed.step_index;
  }
}

async function readIncrementally(filePath, state, size) {
  if (size <= state.offset) return;
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - state.offset));
    let position = state.offset;
    let carry = state.remainder;
    while (position < size) {
      const length = Math.min(buffer.length, size - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      // 使用 StringDecoder 保留跨 chunk 的未完整多字节 UTF-8 序列，避免中文/Emoji 劈裂损坏 JSON。
      const chunk = carry + state.decoder.write(buffer.subarray(0, bytesRead));
      const lines = chunk.split(/\r?\n/);
      carry = lines.pop() ?? '';
      for (const line of lines) consumeLine(state, line);
    }
    state.offset = position;
    state.remainder = carry;
  } finally {
    await handle.close();
  }
}

function emptyState() {
  return {
    offset: 0,
    remainder: '',
    decoder: new StringDecoder('utf8'),
    size: -1,
    mtimeMs: -1,
    currentModel: null,
    history: [],
    stepIndex: null,
    info: null,
    signature: null,
  };
}

export class TranscriptModelResolver {
  #antigravityDir;
  #pollIntervalMs;
  #enabled = true;
  #onUpdate;
  #cache = new Map();
  #inflight = new Map();
  #targets = new Map();
  #delivered = new Map();
  #timer = null;
  #polling = false;
  #disposed = false;

  constructor({ antigravityDir = resolveAntigravityDir(), pollIntervalMs = 1500, onUpdate = null } = {}) {
    if (!isValidPollInterval(pollIntervalMs)) {
      throw new TypeError('pollIntervalMs 必须是 ' + MIN_POLL_INTERVAL_MS + '..' + MAX_TIMER_MS + ' 的整数');
    }
    this.#antigravityDir = antigravityDir;
    this.#pollIntervalMs = pollIntervalMs;
    this.#onUpdate = onUpdate;
  }

  #transcriptPath(cascadeId) {
    return path.join(this.#antigravityDir, 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  #pruneCache() {
    while (this.#cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  resolve(cascadeId) {
    if (!isCascadeId(cascadeId)) return Promise.resolve(null);
    const active = this.#inflight.get(cascadeId);
    if (active) return active;
    const job = this.#read(cascadeId).finally(() => {
      if (this.#inflight.get(cascadeId) === job) this.#inflight.delete(cascadeId);
    });
    this.#inflight.set(cascadeId, job);
    return job;
  }

  async #read(cascadeId) {
    const filePath = this.#transcriptPath(cascadeId);
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        const info = formatModelInfo({ cascadeId, status: 'pending' });
        const state = emptyState();
        state.info = info;
        state.signature = signatureOf(info);
        this.#cache.set(cascadeId, state);
        this.#pruneCache();
        return info;
      }
      throw error;
    }

    let state = this.#cache.get(cascadeId);
    if (state && state.size === fileStat.size && state.mtimeMs === fileStat.mtimeMs && state.info) {
      return state.info;
    }
    if (!state || fileStat.size < state.offset) state = emptyState();

    await readIncrementally(filePath, state, fileStat.size);
    const probeState = state.remainder
      ? { currentModel: state.currentModel, history: [...state.history], stepIndex: state.stepIndex }
      : state;
    if (state.remainder) consumeLine(probeState, state.remainder);

    const info = probeState.currentModel
      ? formatModelInfo({
        cascadeId,
        status: 'ready',
        model: probeState.currentModel,
        history: [...probeState.history],
        stepIndex: probeState.stepIndex,
        updatedAt: Math.round(fileStat.mtimeMs),
      })
      : formatModelInfo({ cascadeId, status: 'pending', updatedAt: Math.round(fileStat.mtimeMs) });

    state.size = fileStat.size;
    state.mtimeMs = fileStat.mtimeMs;
    state.info = info;
    state.signature = signatureOf(info);
    this.#cache.delete(cascadeId);
    this.#cache.set(cascadeId, state);
    this.#pruneCache();
    return info;
  }

  async setSubscriptions(targetId, cascadeIds, { force = false } = {}) {
    if (this.#disposed || typeof targetId !== 'string' || !targetId) return false;
    const valid = [];
    const seen = new Set();
    for (const id of Array.isArray(cascadeIds) ? cascadeIds : []) {
      if (!isCascadeId(id) || seen.has(id)) continue;
      seen.add(id);
      valid.push(id);
      if (valid.length >= MAX_SUBSCRIPTIONS_PER_TARGET) break;
    }
    if (!valid.length) {
      this.clearSubscriptions(targetId);
      return true;
    }
    this.#targets.set(targetId, new Set(valid));
    const delivered = force ? new Map() : (this.#delivered.get(targetId) ?? new Map());
    for (const id of [...delivered.keys()]) {
      if (!seen.has(id)) delivered.delete(id);
    }
    this.#delivered.set(targetId, delivered);
    this.#syncTimer();
    if (!this.#enabled) return true;

    const pendingEntries = [];
    const pendingSigs = [];
    for (const id of valid) {
      const info = await this.resolve(id).catch(() => null);
      if (this.#delivered.get(targetId) !== delivered) return true;
      if (!info) continue;
      const sig = signatureOf(info);
      if (delivered.get(id) !== sig) {
        pendingEntries.push([id, info]);
        pendingSigs.push([id, sig]);
      }
    }
    await this.#deliver(targetId, delivered, pendingEntries, pendingSigs);
    return true;
  }

  clearSubscriptions(targetId) {
    this.#targets.delete(targetId);
    this.#delivered.delete(targetId);
    this.#syncTimer();
  }

  clearAllSubscriptions() {
    this.#targets.clear();
    this.#delivered.clear();
    this.#syncTimer();
  }

  setConfig({ enabled, pollIntervalMs } = {}) {
    let intervalChanged = false;
    let enabledChanged = false;
    if (typeof enabled === 'boolean' && enabled !== this.#enabled) {
      this.#enabled = enabled;
      enabledChanged = true;
    }
    if (pollIntervalMs !== undefined) {
      if (!isValidPollInterval(pollIntervalMs)) {
        throw new TypeError('pollIntervalMs 必须是 ' + MIN_POLL_INTERVAL_MS + '..' + MAX_TIMER_MS + ' 的整数');
      }
      if (pollIntervalMs !== this.#pollIntervalMs) {
        this.#pollIntervalMs = pollIntervalMs;
        intervalChanged = true;
      }
    }
    if (intervalChanged) this.#restartTimer();
    else if (enabledChanged) this.#syncTimer();
  }

  isPolling() {
    return this.#timer !== null;
  }

  #hasActiveSubscriptions() {
    if (this.#disposed || !this.#enabled) return false;
    for (const set of this.#targets.values()) if (set.size > 0) return true;
    return false;
  }

  #syncTimer() {
    if (!this.#hasActiveSubscriptions()) {
      clearInterval(this.#timer);
      this.#timer = null;
      return;
    }
    if (this.#timer === null) {
      this.#timer = setInterval(() => { void this.#pollOnce(); }, this.#pollIntervalMs);
      this.#timer.unref?.();
    }
  }

  #restartTimer() {
    clearInterval(this.#timer);
    this.#timer = null;
    this.#syncTimer();
  }

  async #pollOnce() {
    if (this.#polling || !this.#hasActiveSubscriptions()) return;
    this.#polling = true;
    try {
      const uniqueIds = new Set();
      for (const ids of this.#targets.values()) for (const id of ids) uniqueIds.add(id);
      const resolved = new Map();
      await Promise.all([...uniqueIds].map(async (id) => {
        const info = await this.resolve(id).catch(() => null);
        if (info) resolved.set(id, { info, sig: signatureOf(info) });
      }));
      for (const [targetId, ids] of [...this.#targets]) {
        const delivered = this.#delivered.get(targetId);
        if (!delivered) continue;
        const pendingEntries = [];
        const pendingSigs = [];
        for (const id of ids) {
          const item = resolved.get(id);
          if (!item || delivered.get(id) === item.sig) continue;
          pendingEntries.push([id, item.info]);
          pendingSigs.push([id, item.sig]);
        }
        await this.#deliver(targetId, delivered, pendingEntries, pendingSigs);
      }
    } finally {
      this.#polling = false;
    }
  }

  async #deliver(targetId, delivered, pendingEntries, pendingSigs) {
    if (!pendingEntries.length || this.#delivered.get(targetId) !== delivered) return;
    const ok = await this.#emit(targetId, toSafeModelMap(pendingEntries));
    if (ok && this.#delivered.get(targetId) === delivered) {
      for (const [id, sig] of pendingSigs) delivered.set(id, sig);
    }
  }

  async #emit(targetId, models) {
    if (this.#disposed || typeof this.#onUpdate !== 'function') return false;
    try {
      const result = await this.#onUpdate(targetId, models);
      return result !== false;
    } catch {
      return false;
    }
  }

  getStatus() {
    const active = new Set();
    for (const ids of this.#targets.values()) for (const id of ids) active.add(id);
    return {
      enabled: this.#enabled,
      activeSubagents: active.size,
      cachedModels: [...this.#cache.values()].filter((state) => state.info?.status === 'ready').length,
      polling: this.isPolling(),
    };
  }

  dispose() {
    this.#disposed = true;
    clearInterval(this.#timer);
    this.#timer = null;
    this.#targets.clear();
    this.#delivered.clear();
  }
}
