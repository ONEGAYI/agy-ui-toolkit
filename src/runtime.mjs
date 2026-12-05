import path from 'node:path';
import { ConfigManager, resolveDataDir, SCROLL_KEEPER_ID, SUBAGENT_MODEL_BADGE_ID } from './config.mjs';
import { STATE_FILE, StateStore } from './state-store.mjs';
import { ModuleRegistry } from './modules/registry.mjs';
import { TranscriptModelResolver } from './modules/subagent-model-badge/transcript.mjs';
import { CdpSupervisor } from './cdp/supervisor.mjs';

export const stderrLogger = { warn: (message) => process.stderr.write('[agy-ui-toolkit] ' + message + '\n') };

export async function createToolkitRuntime(dataDir = resolveDataDir()) {
  const configManager = new ConfigManager(dataDir);
  const config = await configManager.load();
  const stateStore = new StateStore(path.join(dataDir, STATE_FILE), {
    maxSavedConversations: config.modules[SCROLL_KEEPER_ID].maxSavedConversations,
  });
  let supervisor;
  const modelResolver = new TranscriptModelResolver({
    pollIntervalMs: config.modules[SUBAGENT_MODEL_BADGE_ID].pollIntervalMs,
    onUpdate: (targetId, models) => supervisor?.sendCommand(targetId, SUBAGENT_MODEL_BADGE_ID, 'updateModels', { models }) ?? false,
  });
  modelResolver.setConfig(config.modules[SUBAGENT_MODEL_BADGE_ID]);
  const registry = new ModuleRegistry({ stateStore, modelResolver });
  supervisor = new CdpSupervisor({ configManager, stateStore, registry, logger: stderrLogger });
  return { configManager, stateStore, modelResolver, registry, supervisor };
}
