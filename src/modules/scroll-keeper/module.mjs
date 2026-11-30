import { DEFAULT_CONFIG, SCROLL_KEEPER_ID } from '../../config.mjs';
import { scrollKeeperFactorySource } from './page-script.mjs';
import { isPositionTimestamp, normalizeScrollPosition } from './record.mjs';

export { isCascadeId } from './record.mjs';

function scrollPosition(payload) {
  const now = Date.now();
  const collectedAt = payload?.updatedAt;
  const updatedAt = isPositionTimestamp(collectedAt) && collectedAt <= now + 60_000 ? collectedAt : now;
  return normalizeScrollPosition({ ...payload, updatedAt });
}

export function scrollKeeperModule(stateStore) {
  return {
    id: SCROLL_KEEPER_ID,
    factorySource: scrollKeeperFactorySource(),
    async initialData(config) {
      return { config, initialPositions: await stateStore.toSnapshotMap() };
    },
    async handleBridge(type, payload) {
      if (type !== 'save') return false;
      const record = scrollPosition(payload);
      if (!record) return false;
      await stateStore.upsert(record);
      return true;
    },
    async status(config = DEFAULT_CONFIG.modules[SCROLL_KEEPER_ID]) {
      return { enabled: config.enabled, savedConversations: (await stateStore.getAll()).length };
    },
  };
}
