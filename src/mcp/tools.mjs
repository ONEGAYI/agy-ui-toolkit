import {
  SCROLL_KEEPER_ID,
  SUBAGENT_MODEL_BADGE_ID,
  scrollKeeperConfigProperties,
  subagentModelBadgeConfigProperties,
} from '../config.mjs';
import { isCascadeId } from '../modules/scroll-keeper/module.mjs';

const objectSchema = (properties = {}) => ({ type: 'object', properties, additionalProperties: false });
const cascadeId = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,128}$' };
const configureSchema = objectSchema({
  cdpPortOverride: { anyOf: [{ type: 'integer', minimum: 1, maximum: 65535 }, { type: 'null' }] },
  activePortFileOverride: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
  modules: {
    type: 'object',
    properties: {
      [SCROLL_KEEPER_ID]: objectSchema(scrollKeeperConfigProperties),
      [SUBAGENT_MODEL_BADGE_ID]: objectSchema(subagentModelBadgeConfigProperties),
    },
    additionalProperties: { type: 'object' },
  },
});

function allow(args, keys) {
  if (Object.keys(args).some((key) => !keys.includes(key))) throw new TypeError('提供了不支持的参数');
}

export function toolkitTools({ configManager, stateStore, registry, supervisor }) {
  return [
    {
      name: 'toolkit_status', description: '查看 CDP 连接、已确认的主 UI 窗口和模块状态。',
      inputSchema: objectSchema(),
      async run(args) {
        allow(args, []);
        return { cdp: supervisor.getStatus(), modules: await registry.getStatus(configManager.get()) };
      },
    },
    {
      name: 'toolkit_configure', description: '查看当前配置，或局部更新配置并同步到运行中的窗口。',
      inputSchema: configureSchema,
      async run(patch) {
        const before = configManager.get();
        if (!Object.keys(patch).length) return { config: before };
        const config = await configManager.update(patch);
        const max = config.modules[SCROLL_KEEPER_ID].maxSavedConversations;
        if (max !== before.modules[SCROLL_KEEPER_ID].maxSavedConversations) await stateStore.setLimit(max);
        const changedEndpoint = before.cdpPortOverride !== config.cdpPortOverride
          || before.activePortFileOverride !== config.activePortFileOverride;
        if (changedEndpoint) registry.notifyConfig?.(config);
        const sync = changedEndpoint ? (await supervisor.reattach()).sync : await supervisor.broadcastConfig(config);
        return { config, sync };
      },
    },
    {
      name: 'scroll_keeper_list', description: '按最近更新时间列出滚动位置，或按会话 ID 查询。',
      inputSchema: objectSchema({ cascadeId }),
      async run(args) {
        allow(args, ['cascadeId']);
        if (args.cascadeId === undefined) return { positions: await stateStore.getAll() };
        if (!isCascadeId(args.cascadeId)) throw new TypeError('cascadeId 格式无效');
        const record = await stateStore.get(args.cascadeId);
        return { positions: record ? [record] : [] };
      },
    },
    {
      name: 'scroll_keeper_clear', description: '清理单个会话或全部滚动记录，并清空在线页面缓存。',
      inputSchema: { ...objectSchema({ cascadeId, all: { const: true } }),
        oneOf: [{ required: ['cascadeId'] }, { required: ['all'] }] },
      async run(args) {
        allow(args, ['cascadeId', 'all']);
        const all = args.all === true && args.cascadeId === undefined;
        if (!all && !(args.all === undefined && isCascadeId(args.cascadeId))) {
          throw new TypeError('请提供 cascadeId 或 all: true，不能同时指定');
        }
        const cleared = all ? await stateStore.clear() : await stateStore.delete(args.cascadeId);
        const sync = await supervisor.broadcastCommand(SCROLL_KEEPER_ID, 'clear', args);
        return { cleared, sync };
      },
    },
    {
      name: 'toolkit_reattach', description: '关闭当前 CDP 会话并立即重新发现和挂载各主 UI target。',
      inputSchema: objectSchema(),
      async run(args) {
        allow(args, []);
        const { sync, ...cdp } = await supervisor.reattach();
        return { cdp };
      },
    },
  ];
}
