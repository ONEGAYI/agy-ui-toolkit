import { buildPageBootstrap, pageValue } from './page-runtime.mjs';
import { scrollKeeperModule } from './scroll-keeper/module.mjs';
import { subagentModelBadgeModule } from './subagent-model-badge/module.mjs';

export class ModuleRegistry {
  #modules = new Map();

  constructor({ stateStore, modelResolver } = {}) {
    if (stateStore) this.register(scrollKeeperModule(stateStore));
    if (modelResolver) this.register(subagentModelBadgeModule(modelResolver));
  }

  register(module) {
    if (!/^[a-z][a-z0-9-]*$/.test(module?.id ?? '') || typeof module.factorySource !== 'string') {
      throw new TypeError('模块需要有效 id 和页面工厂源码');
    }
    if (this.#modules.has(module.id)) throw new Error('模块已注册：' + module.id);
    this.#modules.set(module.id, module);
    return this;
  }

  #factories() {
    return Object.fromEntries([...this.#modules].map(([id, module]) => [id, module.factorySource]));
  }

  async buildBootstrap(config) {
    const data = await Promise.all([...this.#modules].map(async ([id, module]) => [
      id, await module.initialData?.(config.modules[id]) ?? { config: config.modules[id] },
    ]));
    return buildPageBootstrap(this.#factories(), Object.fromEntries(data));
  }

  buildDispatch(moduleId, command, payload) {
    if (!this.#modules.has(moduleId)) return 'false';
    return 'window.__agyUiToolkit?.dispatch?.('
      + pageValue({ module: moduleId, command, payload }) + ')';
  }

  buildConfigDispatch(config) {
    return this.#dispatch([...this.#modules.keys()].map((id) => ({
      module: id, command: 'configure', payload: config.modules[id],
    })));
  }

  buildRescanDispatch() {
    return this.#dispatch([...this.#modules.keys()].map((id) => ({ module: id, command: 'rescan' })));
  }

  #dispatch(commands) {
    return '(() => { const dispatch = window.__agyUiToolkit?.dispatch; '
      + 'if (!dispatch) return false; let ok = true; for (const command of ' + pageValue(commands)
      + ') { const result = dispatch(command); if (result == null || result === false) ok = false; } return ok; })()';
  }

  handleBridgeMessage(message, context) {
    const module = this.#modules.get(message?.module);
    if (!module || typeof message.type !== 'string') return false;
    return module.handleBridge?.(message.type, message.payload, context) ?? false;
  }

  notifyConfig(config) {
    for (const [id, module] of this.#modules) module.onConfig?.(config?.modules?.[id]);
  }

  notifyTargetDisconnected(targetId) {
    for (const module of this.#modules.values()) module.onTargetDisconnected?.(targetId);
  }

  notifyAllDisconnected() {
    for (const module of this.#modules.values()) module.onAllDisconnected?.();
  }

  async getStatus(config) {
    return Object.fromEntries(await Promise.all([...this.#modules].map(async ([id, module]) => [
      id, await module.status?.(config.modules[id]) ?? {},
    ])));
  }
}
