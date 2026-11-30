import path from 'node:path';
import { ConfigManager, resolveDataDir, SCROLL_KEEPER_ID } from './config.mjs';
import { STATE_FILE, StateStore } from './state-store.mjs';
import { ModuleRegistry } from './modules/registry.mjs';
import { CdpSupervisor } from './cdp/supervisor.mjs';

export const stderrLogger = { warn: (message) => process.stderr.write('[agy-ui-toolkit] ' + message + '\n') };

export async function createToolkitRuntime(dataDir = resolveDataDir()) {
  const configManager = new ConfigManager(dataDir);
  const config = await configManager.load();
  const stateStore = new StateStore(path.join(dataDir, STATE_FILE), {
    maxSavedConversations: config.modules[SCROLL_KEEPER_ID].maxSavedConversations,
  });
  const registry = new ModuleRegistry({ stateStore });
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry, logger: stderrLogger });
  return { configManager, stateStore, registry, supervisor };
}
