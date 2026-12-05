import test from 'node:test';
import assert from 'node:assert/strict';
import { formatModelInfo } from '../src/modules/subagent-model-badge/format.mjs';
import { buildSubagentModelBadgeScript } from '../src/modules/subagent-model-badge/page-script.mjs';
import { createPage } from './fixtures/page-dom.mjs';

function mount(page, { config = {}, initialModels = {} } = {}) {
  return page.evaluate(buildSubagentModelBadgeScript({ config, initialModels }));
}

const neonHigh = (cascadeId) => formatModelInfo({
  cascadeId,
  status: 'ready',
  model: 'gemini-4-neon-high',
  history: ['gemini-4-hydrogen-high', 'gemini-4-neon-high'],
  stepIndex: 12,
});

const hydrogenTiered = (cascadeId) => formatModelInfo({
  cascadeId,
  status: 'ready',
  model: 'gemini-4-hydrogen-tiered-high',
  history: ['gemini-4-hydrogen-tiered-high'],
  stepIndex: 4,
});

const opusHigh = (cascadeId) => formatModelInfo({
  cascadeId,
  status: 'ready',
  model: 'claude-opus-5-5-high',
  history: ['claude-opus-5-5-high'],
  stepIndex: 3,
});

test('侧栏子代理在位置 A 挂载只读徽章，无原生 title 冲突，自动上报订阅并在收到真实模型后刷新', () => {
  const page = createPage();
  const tab = page.addSubagentTab('sub-cli-dev', { role: 'cli-dev', footerWidth: 460 });
  assert.equal(mount(page), true);

  assert.equal(page.messages.length, 1);
  assert.deepEqual(page.messages[0], {
    module: 'subagent-model-badge',
    type: 'subscribe',
    payload: { cascadeIds: ['sub-cli-dev'], force: true },
  });

  const badge = tab.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
  assert.ok(badge, '应挂入位置 A 槽位');
  assert.equal(badge.getAttribute('data-status'), 'pending');
  assert.equal(badge.getAttribute('title'), null, '不设原生 title 以避免与自绘 Tooltip 双重弹出');
  assert.equal(badge.getAttribute('translate'), 'no');
  assert.equal(badge.getAttribute('data-no-translate'), 'true');

  assert.equal(page.command('updateModels', { models: { 'sub-cli-dev': neonHigh('sub-cli-dev') } }, 'subagent-model-badge'), true);
  assert.equal(badge.getAttribute('data-status'), 'ready');
  assert.equal(badge.getAttribute('data-mode'), 'regular');
  assert.equal(badge.getAttribute('data-raw-model'), 'gemini-4-neon-high');
  assert.equal(badge.getAttribute('data-switched'), 'true');
  assert.equal(badge.getAttribute('title'), null);
  assert.match(badge.getAttribute('aria-label'), /gemini-4-neon-high/);
  assert.match(badge.textContent, /10Ne/);
  assert.match(badge.textContent, /Neon/);
  assert.match(badge.textContent, /High/);
});

test('窄窗口响应式自动精简：regular -> compact -> narrow(图例缩写) -> tiny，含 tiered 区分度与自绘悬停完整 ID', () => {
  const page = createPage();
  const tab = page.addSubagentTab('sub-1', { footerWidth: 460 });
  mount(page, { initialModels: { 'sub-1': neonHigh('sub-1') } });

  const badge = tab.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
  assert.equal(badge.getAttribute('data-mode'), 'regular');
  assert.match(badge.textContent, /Neon/);
  assert.match(badge.textContent, /High/);

  tab.setFooterWidth(360);
  assert.equal(badge.getAttribute('data-mode'), 'compact');
  assert.match(badge.textContent, /10Ne/);
  assert.match(badge.textContent, /Neon/);
  assert.doesNotMatch(badge.textContent, /High/);
  assert.match(badge.textContent, /H/);

  tab.setFooterWidth(280);
  assert.equal(badge.getAttribute('data-mode'), 'narrow');
  assert.match(badge.textContent, /10Ne/);
  assert.doesNotMatch(badge.textContent, /Neon/);
  assert.match(badge.textContent, /H/);

  tab.setFooterWidth(220);
  assert.equal(badge.getAttribute('data-mode'), 'tiny');
  assert.equal(badge.textContent.trim(), '10Ne');

  // tiered 模型在 narrow 与 tiny 模式下均保留 1H* 区分度
  page.command('updateModels', { models: { 'sub-1': hydrogenTiered('sub-1') } }, 'subagent-model-badge');
  assert.equal(badge.getAttribute('data-tiered'), 'true');
  assert.equal(badge.textContent.trim(), '1H*');
  tab.setFooterWidth(280);
  assert.match(badge.textContent, /1H\*/);
  assert.match(badge.textContent, /H/);

  // 切回 neonHigh 测试悬停 Tooltip
  page.command('updateModels', { models: { 'sub-1': neonHigh('sub-1') } }, 'subagent-model-badge');
  badge.emit('mouseenter');
  const tip = page.document.body.querySelector('[data-agy-ui-toolkit-tooltip="subagent-model-badge"]');
  assert.ok(tip, '悬停应渲染悬浮提示层');
  assert.match(tip.textContent, /10Ne · Gemini 4 Neon \(High\)/);
  assert.match(tip.textContent, /gemini-4-neon-high/);
  assert.match(tip.textContent, /gemini-4-hydrogen-high → gemini-4-neon-high/);

  badge.emit('mouseleave');
  assert.equal(page.document.body.querySelector('[data-agy-ui-toolkit-tooltip="subagent-model-badge"]'), null);
});

test('主会话绝不误挂；汉化改写 title 后的完整视图与侧栏子代理仍可正常挂载', () => {
  const page = createPage();
  const mainConv = page.addFullViewConversation('main-1', { isSubagent: false, hasModelSelector: true });
  // 模拟汉化插件将 title="Subagent" 改为中文“子智能体”
  const fullSub = page.addFullViewConversation('sub-full', {
    isSubagent: true, roleTitle: '子智能体', withRobotIcon: true, hasModelSelector: false,
  });
  mount(page, { initialModels: { 'sub-full': opusHigh('sub-full') } });

  assert.equal(mainConv.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]'), null, '主会话绝不挂载');
  const fullBadge = fullSub.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
  assert.ok(fullBadge, '汉化 title 的完整视图子代理应通过 robot_2 / 语义识别正常挂载');
  assert.match(fullBadge.textContent, /OP/);
  assert.match(fullBadge.textContent, /Opus 5\.5/);

  page.command('configure', { showFullView: false }, 'subagent-model-badge');
  assert.equal(fullSub.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]'), null);
  assert.deepEqual(page.messages.at(-1).payload.cascadeIds, []);
});

test('缺少独立空槽时不把徽章自身或 rolePill 内部当成 slot，连续 rescan 不自抖动且微任务不自激扫描', async () => {
  const page = createPage();
  page.setAutoMutation(true);
  const tab = page.addSubagentTab('sub-noslot', { withRolePill: true, withEmptySlot: false, footerWidth: 460 });
  mount(page, { initialModels: { 'sub-noslot': opusHigh('sub-noslot') } });

  const badge = tab.footer.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
  assert.ok(badge, '应挂入左侧容器');
  assert.equal(tab.rolePill.contains(badge), false, '不得误挂进 rolePill 内部');
  assert.equal(badge.parentNode, tab.innerGroup, '应挂在 rolePill 所在同级容器 innerGroup 下');

  // 刷新微任务队列：因 takeRecords 已排空，不应排起多余的 80ms 重扫定时器
  await Promise.resolve();
  assert.equal(page.clock.jobs.size, 0, '自身挂载 DOM 不得触发多余 MutationObserver 扫描');

  // 连续重扫后仍为同一个徽章实例，不卸载重挂抖动
  page.command('rescan', undefined, 'subagent-model-badge');
  page.clock.advance(100);
  const badgeAfter = tab.footer.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
  assert.equal(badgeAfter, badge, 'rescan 不应把徽章自身误判为 slot 导致卸载重建');
});

test('匿名侧栏可降级挂载，禁用与 dispose 彻底清理 DOM、样式与观察器', () => {
  const page = createPage();
  const tab = page.addSubagentTab('sub-anon', { withRolePill: false, footerWidth: 280 });
  mount(page, { initialModels: { 'sub-anon': opusHigh('sub-anon') } });

  const badge = tab.footer.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
  assert.ok(badge, '缺少角色胶囊时应降级挂载到左侧工具栏');
  assert.equal(badge.getAttribute('data-mode'), 'narrow');
  assert.match(badge.textContent, /OP/);
  assert.ok(page.document.head.querySelector('[data-agy-ui-toolkit-style="subagent-model-badge"]'));

  page.command('configure', { enabled: false }, 'subagent-model-badge');
  assert.equal(tab.footer.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]'), null);
  assert.deepEqual(page.messages.at(-1).payload.cascadeIds, []);

  page.command('configure', { enabled: true }, 'subagent-model-badge');
  assert.ok(tab.footer.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]'));
  assert.equal(page.messages.at(-1).payload.force, true);

  page.window.__agyUiToolkit.dispose();
  assert.equal(tab.footer.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]'), null);
  assert.equal(page.document.head.querySelector('[data-agy-ui-toolkit-style="subagent-model-badge"]'), null);
  assert.equal(page.observers.size, 0);
  assert.equal(page.clock.jobs.size, 0);
});
