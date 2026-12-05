import { DEFAULT_CONFIG, SUBAGENT_MODEL_BADGE_ID } from '../../config.mjs';
import { subagentModelBadgeFactorySource } from './page-script.mjs';

export function subagentModelBadgeModule(modelResolver) {
  return {
    id: SUBAGENT_MODEL_BADGE_ID,
    factorySource: subagentModelBadgeFactorySource(),
    async initialData(config = DEFAULT_CONFIG.modules[SUBAGENT_MODEL_BADGE_ID]) {
      modelResolver.setConfig(config);
      return { config, initialModels: {} };
    },
    handleBridge(type, payload, context) {
      if (type !== 'subscribe' || !Array.isArray(payload?.cascadeIds)) return false;
      // 异步执行订阅解析与推送，避免阻塞 Runtime.bindingCalled 写盘排空队列。
      void modelResolver.setSubscriptions(context?.targetId, payload.cascadeIds, { force: payload.force === true }).catch(() => {});
      return true;
    },
    onConfig(config = DEFAULT_CONFIG.modules[SUBAGENT_MODEL_BADGE_ID]) {
      modelResolver.setConfig(config);
    },
    onTargetDisconnected(targetId) {
      modelResolver.clearSubscriptions(targetId);
    },
    onAllDisconnected() {
      modelResolver.clearAllSubscriptions();
    },
    async status(config = DEFAULT_CONFIG.modules[SUBAGENT_MODEL_BADGE_ID]) {
      return { ...modelResolver.getStatus(), enabled: config.enabled };
    },
  };
}
