import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpSupervisor } from '../src/cdp/supervisor.mjs';
import { ConfigManager, SUBAGENT_MODEL_BADGE_ID } from '../src/config.mjs';
import { ModuleRegistry } from '../src/modules/registry.mjs';
import { TranscriptModelResolver } from '../src/modules/subagent-model-badge/transcript.mjs';
import { StateStore } from '../src/state-store.mjs';
import { mockCdp } from './fixtures/mock-cdp.mjs';
import { testDirectory } from './fixtures/temp.mjs';

async function waitFor(predicate, description, timeout = 5000) {
  const end = Date.now() + timeout;
  do {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  } while (Date.now() < end);
  assert.fail('等待超时：' + description);
}

async function writeTranscript(antigravityDir, cascadeId, entries) {
  const dir = path.join(antigravityDir, 'brain', cascadeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  await writeFile(file, entries.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  return file;
}

test('端到端 CDP 闭环：侧栏子代理订阅、日志落盘推送、切模型热更新、重连恢复与配置开关', async (t) => {
  const mock = await mockCdp(t, { main: true });
  const dir = await testDirectory(t);
  const agyDir = path.join(dir, 'antigravity');
  const portFile = path.join(dir, 'DevToolsActivePort');
  await writeFile(portFile, mock.port + '\n');

  const configManager = new ConfigManager(dir);
  await configManager.load();
  await configManager.update({
    activePortFileOverride: portFile,
    modules: { [SUBAGENT_MODEL_BADGE_ID]: { enabled: true, pollIntervalMs: 40, showFullView: true } },
  });

  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  let supervisor;
  const modelResolver = new TranscriptModelResolver({
    antigravityDir: agyDir,
    pollIntervalMs: 40,
    onUpdate: (targetId, models) => supervisor.sendCommand(targetId, SUBAGENT_MODEL_BADGE_ID, 'updateModels', { models }),
  });
  const registry = new ModuleRegistry({ stateStore, modelResolver });
  supervisor = new CdpSupervisor({ configManager, stateStore, registry });

  const page = mock.targets.get('main').page;
  const tab = page.addSubagentTab('sub-cli-dev', { role: 'cli-dev', footerWidth: 460 });

  try {
    supervisor.start();
    await waitFor(() => supervisor.getStatus().connectedTargets.length === 1, '连接主 UI target');

    await waitFor(() => tab.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]'), '挂载子代理徽章');
    const badge = () => tab.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]');
    assert.equal(badge().getAttribute('data-status'), 'pending');
    assert.equal(modelResolver.isPolling(), true);

    const file = await writeTranscript(agyDir, 'sub-cli-dev', [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
    ]);
    await waitFor(() => badge()?.getAttribute('data-raw-model') === 'gemini-4-neon-high', '收到首次真实模型推送');
    assert.equal(badge().getAttribute('data-status'), 'ready');
    assert.match(badge().textContent, /10Ne/);
    assert.match(badge().textContent, /Neon/);
    assert.match(badge().textContent, /High/);

    await appendFile(file, JSON.stringify({
      step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh',
    }) + '\n', 'utf8');
    await waitFor(() => badge()?.getAttribute('data-raw-model') === 'gemini-4-neon-xhigh', '切模型实时推送');
    assert.equal(badge().getAttribute('data-switched'), 'true');
    assert.match(badge().textContent, /XHigh/);

    tab.setFooterWidth(280);
    assert.equal(badge().getAttribute('data-mode'), 'narrow');
    assert.match(badge().textContent, /10Ne/);
    assert.match(badge().textContent, /XH/);
    assert.doesNotMatch(badge().textContent, /Neon/);

    const disabled = await configManager.update({ modules: { [SUBAGENT_MODEL_BADGE_ID]: { enabled: false } } });
    await supervisor.broadcastConfig(disabled);
    assert.equal(badge(), null);
    await waitFor(() => !modelResolver.isPolling(), '禁用后停止轮询');

    const enabled = await configManager.update({ modules: { [SUBAGENT_MODEL_BADGE_ID]: { enabled: true } } });
    await supervisor.broadcastConfig(enabled);
    await waitFor(() => badge()?.getAttribute('data-raw-model') === 'gemini-4-neon-xhigh', '重新启用恢复徽章');

    const reattached = await supervisor.reattach();
    assert.equal(reattached.connectedTargets.length, 1);
    await waitFor(() => badge()?.getAttribute('data-raw-model') === 'gemini-4-neon-xhigh', 'reattach 后恢复真实模型');
  } finally {
    await supervisor.stop();
    modelResolver.dispose();
  }
  assert.equal(modelResolver.isPolling(), false);
});

test('页面重载失活或同文档失去宿主时立刻停掉轮询；sendCommand 瞬时失败不置脏整页且下轮重试送达', async (t) => {
  const mock = await mockCdp(t, { main: true });
  const dir = await testDirectory(t);
  const agyDir = path.join(dir, 'antigravity');
  const portFile = path.join(dir, 'DevToolsActivePort');
  await writeFile(portFile, mock.port + '\n');
  await writeTranscript(agyDir, 'sub-1', [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
  ]);

  const configManager = new ConfigManager(dir);
  await configManager.load();
  await configManager.update({
    activePortFileOverride: portFile,
    modules: { [SUBAGENT_MODEL_BADGE_ID]: { enabled: true, pollIntervalMs: 35, showFullView: true } },
  });

  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  let supervisor;
  const modelResolver = new TranscriptModelResolver({
    antigravityDir: agyDir,
    pollIntervalMs: 35,
    onUpdate: (targetId, models) => supervisor.sendCommand(targetId, SUBAGENT_MODEL_BADGE_ID, 'updateModels', { models }),
  });
  const registry = new ModuleRegistry({ stateStore, modelResolver });
  supervisor = new CdpSupervisor({ configManager, stateStore, registry });

  const target = mock.targets.get('main');
  let failOnce = true;
  target.onEvaluate = (params) => {
    if (failOnce && params.expression?.includes('updateModels')) {
      failOnce = false;
      throw new Error('transient updateModels error');
    }
    return target.page.evaluate(params.expression);
  };
  const tab = target.page.addSubagentTab('sub-1', { footerWidth: 460 });

  try {
    supervisor.start();
    await waitFor(() => supervisor.getStatus().connectedTargets.length === 1, '挂载窗口');
    // 首次 updateModels 抛错后，不应触发整页重新 bootstrap，且下一轮轮询自动重试送达
    await waitFor(() => tab.slot.querySelector('[data-agy-ui-toolkit="subagent-model-badge"]')?.getAttribute('data-raw-model') === 'gemini-4-neon-high',
      '瞬时失败后自动重试送达真实模型');
    const peer = mock.peers.at(-1);
    const bootstrapCount = peer.commands.filter(({ params }) => params?.expression?.includes('\\"initialPositions\\"')).length;
    assert.equal(bootstrapCount, 1, 'sendCommand 瞬时失败不应置脏 needsSync 触发重挂');

    // 同文档失去 AGY 宿主标记 -> 立刻清空订阅停轮询
    target.page.removeHost();
    peer.emit('Page.navigatedWithinDocument', { frameId: 'frame-main', url: 'http://localhost:8181/other' });
    await waitFor(() => !modelResolver.isPolling(), '同文档失宿主后立即停轮询');

    // 恢复宿主后重新挂载 -> 恢复轮询
    target.page.addHost();
    peer.emit('Page.navigatedWithinDocument', { frameId: 'frame-main', url: 'http://localhost:8181/c/main' });
    await waitFor(() => modelResolver.isPolling(), '恢复宿主后重新订阅并启动轮询');

    // 页面 reload 触发 executionContextsCleared（且新文档无 AGY 宿主）-> 立即停轮询
    peer.reload();
    await waitFor(() => !modelResolver.isPolling(), 'executionContextsCleared 后立即停轮询');
  } finally {
    await supervisor.stop();
    modelResolver.dispose();
  }
});
