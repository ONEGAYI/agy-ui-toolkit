import os from 'node:os';
import path from 'node:path';
import { isObject, readJsonFile, writeJsonAtomically } from './json-file.mjs';

export const SCROLL_KEEPER_ID = 'scroll-keeper';
export const SUBAGENT_MODEL_BADGE_ID = 'subagent-model-badge';
const scrollKeeperDefaults = Object.freeze({
  enabled: true,
  bottomThresholdPx: 72,
  maxSavedConversations: 200,
  restoreWindowMs: 1500,
  settleMs: 350,
  autoPaginateHistory: true,
  maxPaginateSteps: 8,
  paginateTimeoutMs: 6000,
});
const subagentModelBadgeDefaults = Object.freeze({
  enabled: true,
  pollIntervalMs: 1500,
  showFullView: true,
});
export const DEFAULT_CONFIG = Object.freeze({
  cdpPortOverride: null,
  activePortFileOverride: null,
  modules: Object.freeze({
    [SCROLL_KEEPER_ID]: scrollKeeperDefaults,
    [SUBAGENT_MODEL_BADGE_ID]: subagentModelBadgeDefaults,
  }),
});

export const MAX_TIMER_MS = 2_147_483_647;
const integerSchema = (minimum, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const booleanSchema = { type: 'boolean' };
export const scrollKeeperConfigProperties = Object.freeze({
  enabled: booleanSchema,
  bottomThresholdPx: integerSchema(0),
  maxSavedConversations: integerSchema(1),
  restoreWindowMs: integerSchema(1, MAX_TIMER_MS),
  settleMs: integerSchema(0, MAX_TIMER_MS),
  autoPaginateHistory: booleanSchema,
  maxPaginateSteps: integerSchema(0),
  paginateTimeoutMs: integerSchema(1, MAX_TIMER_MS),
});
export const subagentModelBadgeConfigProperties = Object.freeze({
  enabled: booleanSchema,
  pollIntervalMs: integerSchema(20, MAX_TIMER_MS),
  showFullView: booleanSchema,
});

export function resolveDataDir() {
  return process.env.AGY_UI_TOOLKIT_DATA_DIR || process.env.PLUGIN_DATA
    || (process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'agy-ui-toolkit')
      : path.join(os.homedir(), '.local', 'share', 'agy-ui-toolkit'));
}

function validateModuleConfig(moduleId, values, schema) {
  for (const [key, value] of Object.entries(values)) {
    const rule = Object.hasOwn(schema, key) && schema[key];
    if (!rule || (rule.type === 'boolean' ? typeof value !== 'boolean'
      : (!Number.isSafeInteger(value) || value < rule.minimum || value > rule.maximum))) {
      throw new TypeError(moduleId + ' 配置项不合法：' + key);
    }
  }
}

function mergeConfig(base, patch) {
  if (!isObject(patch)) throw new TypeError('配置必须是对象');
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) throw new TypeError('未知配置项：' + key);
  }
  const { modules: modulePatch = {}, ...rest } = patch;
  if (!isObject(modulePatch)) throw new TypeError('modules 必须是对象');
  const modules = new Map(Object.entries(base.modules));
  for (const [moduleId, options] of Object.entries(modulePatch)) {
    if (!/^[a-z][a-z0-9-]*$/.test(moduleId) || !isObject(options)) {
      throw new TypeError('modules 需要有效模块名和配置对象');
    }
    modules.set(moduleId, { ...modules.get(moduleId), ...options });
  }
  const config = { ...base, ...rest, modules: Object.fromEntries(modules) };
  const { cdpPortOverride: port, activePortFileOverride: portFile } = config;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new TypeError('cdpPortOverride 必须是 1..65535 的整数或 null');
  }
  if (portFile !== null && (typeof portFile !== 'string' || !portFile.trim() || portFile.includes('\0'))) {
    throw new TypeError('activePortFileOverride 必须是非空路径或 null');
  }
  const keeper = config.modules[SCROLL_KEEPER_ID];
  validateModuleConfig(SCROLL_KEEPER_ID, keeper, scrollKeeperConfigProperties);
  if (keeper.settleMs > keeper.restoreWindowMs) throw new TypeError('settleMs 不得超过 restoreWindowMs');
  validateModuleConfig(SUBAGENT_MODEL_BADGE_ID, config.modules[SUBAGENT_MODEL_BADGE_ID], subagentModelBadgeConfigProperties);
  return config;
}

const configFile = (dataDir) => path.join(dataDir, 'config.json');
const defaults = () => structuredClone(DEFAULT_CONFIG);

export function loadConfig(dataDir, { repair = true } = {}) {
  return readJsonFile(configFile(dataDir), { fallback: defaults, decode: (value) => mergeConfig(defaults(), value), repair });
}

export async function saveConfig(dataDir, config) {
  const normalized = mergeConfig(defaults(), config);
  await writeJsonAtomically(configFile(dataDir), normalized);
  return normalized;
}

const updates = new Map();
export function updateConfig(dataDir, patch) {
  const key = path.resolve(dataDir);
  const next = (updates.get(key) ?? Promise.resolve()).then(async () => {
    const config = mergeConfig(await loadConfig(key), patch);
    await writeJsonAtomically(configFile(key), config);
    return config;
  });
  const tail = next.catch(() => {});
  updates.set(key, tail);
  void tail.then(() => { if (updates.get(key) === tail) updates.delete(key); });
  return next;
}

export class ConfigManager {
  #current = defaults();

  constructor(dataDir) { this.dataDir = dataDir; }
  get() { return this.#current; }
  async load() { return (this.#current = await loadConfig(this.dataDir)); }
  async update(patch) { return (this.#current = await updateConfig(this.dataDir, patch)); }
}
