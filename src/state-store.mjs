import { DEFAULT_CONFIG, SCROLL_KEEPER_ID } from './config.mjs';
import { isObject, readJsonFile, writeJsonAtomically } from './json-file.mjs';
import { normalizeScrollPosition } from './modules/scroll-keeper/record.mjs';

export const STATE_FILE = 'scroll-positions.json';

function decode(value, markCorrupt) {
  if (!isObject(value) || value.version !== 1 || !isObject(value.positions)) {
    throw new TypeError('无法读取滚动状态格式');
  }
  const entries = new Map();
  for (const [id, raw] of Object.entries(value.positions)) {
    const record = normalizeScrollPosition(raw);
    if (record?.cascadeId === id) entries.set(id, record);
    else markCorrupt();
  }
  return entries;
}

const newestFirst = (a, b) => b[1].updatedAt - a[1].updatedAt;

export class StateStore {
  #tail = Promise.resolve();
  #max;
  #clearAllBefore = 0;
  #clearedBefore = new Map();

  constructor(filePath, { maxSavedConversations = DEFAULT_CONFIG.modules[SCROLL_KEEPER_ID].maxSavedConversations,
    readOnly = false } = {}) {
    this.filePath = filePath;
    this.readOnly = readOnly;
    this.#max = maxSavedConversations;
  }

  #enqueue(action) {
    const result = this.#tail.then(action);
    this.#tail = result.catch(() => {});
    return result;
  }

  #read() {
    // 在队列内读最新文件，独立 CLI 列表不会看到进程内的旧快照。
    return readJsonFile(this.filePath, {
      fallback: () => new Map(), decode, repair: !this.readOnly, rewrite: (entries) => this.#write(entries),
    });
  }

  #write(entries) {
    return writeJsonAtomically(this.filePath, { version: 1, positions: Object.fromEntries(entries) });
  }

  #mutate(action) {
    if (this.readOnly) return Promise.reject(new Error('状态存储为只读'));
    return this.#enqueue(async () => action(await this.#read()));
  }

  getAll() {
    return this.#enqueue(async () => Array.from(await this.#read()).sort(newestFirst).map(([, record]) => record));
  }

  get(cascadeId) {
    return this.#enqueue(async () => (await this.#read()).get(cascadeId) ?? null);
  }

  upsert(record) {
    const normalized = normalizeScrollPosition(record);
    if (!normalized) return Promise.reject(new TypeError('滚动记录格式无效'));
    const { cascadeId, updatedAt } = normalized;
    return this.#mutate(async (entries) => {
      if (updatedAt <= Math.max(this.#clearAllBefore, this.#clearedBefore.get(cascadeId) ?? 0)
        || entries.get(cascadeId)?.updatedAt > updatedAt) return;
      entries.delete(cascadeId);
      const ordered = [[cascadeId, normalized], ...entries].sort(newestFirst).slice(0, this.#max);
      await this.#write(ordered);
    });
  }

  delete(cascadeId) {
    const clearedAt = Date.now();
    return this.#mutate(async (entries) => {
      if (clearedAt > this.#clearAllBefore) {
        this.#clearedBefore.set(cascadeId, Math.max(clearedAt, this.#clearedBefore.get(cascadeId) ?? 0));
      }
      if (!entries.delete(cascadeId)) return 0;
      await this.#write(entries);
      return 1;
    });
  }

  clear() {
    const clearedAt = Date.now();
    return this.#mutate(async (entries) => {
      this.#clearAllBefore = Math.max(this.#clearAllBefore, clearedAt);
      for (const [id, time] of this.#clearedBefore) if (time <= this.#clearAllBefore) this.#clearedBefore.delete(id);
      if (entries.size > 0) await this.#write([]);
      return entries.size;
    });
  }

  setLimit(maxSavedConversations) {
    return this.#mutate(async (entries) => {
      if (entries.size > maxSavedConversations) {
        await this.#write([...entries].sort(newestFirst).slice(0, maxSavedConversations));
      }
      this.#max = maxSavedConversations;
    });
  }

  async toSnapshotMap() {
    return Object.fromEntries((await this.getAll()).map((record) => [record.cascadeId, record]));
  }
}
