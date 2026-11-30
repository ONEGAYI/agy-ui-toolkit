import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.mjs';
import { CdpSupervisor } from '../src/cdp/supervisor.mjs';
import { ConfigManager } from '../src/config.mjs';
import { toolkitTools } from '../src/mcp/tools.mjs';
import { disposePage, hostProbe } from '../src/modules/page-runtime.mjs';
import { ModuleRegistry } from '../src/modules/registry.mjs';
import { StateStore } from '../src/state-store.mjs';
import { mockCdp } from './fixtures/mock-cdp.mjs';
import { position, projectRoot, testDirectory } from './fixtures/temp.mjs';

async function waitFor(predicate, description, timeout = 5000) {
  const end = Date.now() + timeout;
  do {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  } while (Date.now() < end);
  assert.fail('等待超时：' + description);
}

const hasBootstrap = ({ expression }) => expression?.includes('\\"initialPositions\\"');

test('使用本地 HTTP 端口文件和 RFC6455：多 target、绑定写盘、导航续接、断线重连', async (t) => {
  const mock = await mockCdp(t, { left: true, right: true, unrelated: false });
  const dir = await testDirectory(t);
  const portFile = path.join(dir, 'DevToolsActivePort');
  await writeFile(portFile, mock.port + '\n/devtools/browser/private\n');
  const configManager = new ConfigManager(dir);
  await configManager.load();
  await configManager.update({ activePortFileOverride: portFile });
  const stateFile = path.join(dir, 'scroll-positions.json');
  const stateStore = new StateStore(stateFile);
  const registry = new ModuleRegistry({ stateStore });
  const messages = [];
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry,
    logger: { warn: (message) => messages.push(message) } });
  const ids = () => supervisor.getStatus().connectedTargets.map(({ id }) => id).sort();
  const command = (peer, method) => peer.commands.findIndex((call) => call.method === method);

  try {
    supervisor.start();
    await waitFor(() => ids().length === 2, '两个主 UI target');
    assert.deepEqual(ids(), ['left', 'right']);
    const left = mock.peers.find((peer) => peer.target.id === 'left');
    const right = mock.peers.find((peer) => peer.target.id === 'right');
    const unrelated = mock.peers.find((peer) => peer.target.id === 'unrelated');
    assert.equal(command(unrelated, 'Runtime.addBinding'), -1);
    assert.ok(command(left, 'Runtime.enable') < command(left, 'Runtime.addBinding'));
    assert.ok(command(left, 'Page.enable') < command(left, 'Runtime.addBinding'));
    const probeIndex = command(left, 'Runtime.evaluate');
    assert.ok(probeIndex >= 0 && probeIndex < command(left, 'Runtime.addBinding'));
    assert.equal(left.commands[probeIndex].params.expression, hostProbe);
    const bootstrap = left.commands.findIndex(({ params }) => hasBootstrap(params));
    assert.ok(bootstrap > command(left, 'Runtime.addBinding'));
    assert.equal(left.commands[bootstrap].params.awaitPromise, false);
    assert.equal(left.commands[bootstrap].params.returnByValue, true);
    assert.doesNotMatch(JSON.stringify(supervisor.getStatus()), /secret|private|webSocketDebuggerUrl/);

    const send = (cascadeId, executionContextId) => left.binding({
      module: 'scroll-keeper', type: 'save', payload: { ...position(cascadeId), text: 'must not persist' },
    }, executionContextId);
    send('ignored-subframe', 999);
    send('saved');
    await waitFor(() => stateStore.get('saved'), '桥接记忆落盘');
    assert.equal(await stateStore.get('ignored-subframe'), null);
    assert.doesNotMatch(await readFile(stateFile, 'utf8'), /must not persist/);

    const controller = left.target.page.window.__agyUiToolkit;
    left.emit('Page.navigatedWithinDocument', { frameId: 'frame-left', url: 'http://localhost:8181/c/saved' });
    await waitFor(() => left.commands.some(({ params }) => params.expression?.includes('\\"command\\":\\"rescan\\"')),
      'SPA 导航触发重扫');
    assert.equal(left.target.page.window.__agyUiToolkit, controller);
    left.reload();
    assert.equal(left.target.page.window.__agyUiToolkit, undefined);
    await waitFor(() => left.commands.some(({ params }) => params.contextId === 2), '新文档开始探测');
    const sync = await supervisor.broadcastCommand('scroll-keeper', 'rescan');
    assert.deepEqual({ ids: ids(), sync }, {
      ids: ['right'], sync: { total: 2, synced: 1, failedTargetIds: ['left'] },
    });
    assert.ok(left.commands.every(({ params }) => params.contextId !== 2 || !hasBootstrap(params)));
    left.target.page.clock.advance(11_000); // React 尚未挂载时还没有 RestoreSession。
    const { viewport } = left.target.page.addPanel('saved');
    left.target.page.addHost();
    await waitFor(() => ids().length === 2, '发现循环等待 React DOM 就绪后自动挂载');
    assert.equal(left.target.page.command('snapshot').positions.saved.cascadeId, 'saved');
    left.target.page.clock.advance(50);
    assert.equal(viewport.scrollTop, 432);
    send('after-reload');
    await waitFor(() => stateStore.get('after-reload'), '新上下文桥接有效');

    left.socket.destroy();
    await waitFor(() => ids().length === 1, '断线移除左侧 session');
    assert.deepEqual(ids(), ['right']);
    await waitFor(() => ids().length === 2, '左侧自动重连');
    assert.equal(mock.peers.filter((peer) => peer.target.id === 'right').length, 1);
    assert.equal(mock.peers.filter((peer) => peer.target.id === 'left').length, 2);

    right.reload({ hostname: 'outside.test' });
    right.binding({ module: 'scroll-keeper', type: 'save', payload: position('ignored-foreign-page') });
    await supervisor.broadcastCommand('scroll-keeper', 'rescan');
    const reconnected = mock.peers.filter((peer) => peer.target.id === 'left').at(-1);
    reconnected.binding({ module: 'scroll-keeper', type: 'save', payload: position('last-write') });
    await waitFor(() => stateStore.get('last-write'), '重连后的桥接可继续落盘');
    assert.equal(await stateStore.get('ignored-foreign-page'), null);
    assert.equal(right.commands.some(({ method, params }) => method === 'Runtime.evaluate' && params.contextId === 2),
      false, '导航后的非 loopback 顶层不接收任何页面操作');
    assert.deepEqual(ids(), ['left']);
  } finally {
    await supervisor.stop();
  }
  assert.deepEqual(ids(), []);
  assert.ok(messages.every((message) => !message.includes('secret')));
});

test('探测之后切换到非 loopback 上下文，不构造或发送带 initialPositions 的挂载', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  await stateStore.upsert(position('private-position'));
  const registry = new ModuleRegistry({ stateStore });
  const build = t.mock.method(registry, 'buildBootstrap');
  mock.targets.get('left').onBindingRegistered = (peer) => peer.reload({ hostname: 'outside.test' });
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry });
  try {
    await supervisor.reattach();
    const [peer] = mock.peers;
    const evaluations = peer.commands.filter(({ method }) => method === 'Runtime.evaluate');
    assert.deepEqual(evaluations.map(({ params }) => params.contextId), [1]);
    assert.equal(build.mock.callCount(), 0);
    assert.ok(peer.commands.every(({ params }) => !JSON.stringify(params).includes('private-position')));
  } finally {
    await supervisor.stop();
  }
});

test('导航到没有 AGY DOM 的本地页，预置同名启动器也收不到位置快照', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  await stateStore.upsert(position('private-position'));
  const registry = new ModuleRegistry({ stateStore });
  const build = t.mock.method(registry, 'buildBootstrap');
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry });
  try {
    assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
    const [peer] = mock.peers;
    peer.reload();
    const fakeBoot = t.mock.fn(() => true);
    peer.target.page.window.__agyUiToolkitBoot = fakeBoot;
    await waitFor(() => peer.commands.some(({ params }) => params.contextId === 2), '本地新文档开始探测');
    const sync = await supervisor.broadcastCommand('scroll-keeper', 'rescan');
    assert.deepEqual({ builds: build.mock.callCount(), bootCalls: fakeBoot.mock.callCount(), sync }, {
      builds: 1, bootCalls: 0, sync: { total: 1, synced: 0, failedTargetIds: ['left'] },
    });
    assert.deepEqual(supervisor.getStatus().connectedTargets, []);
    const newContext = peer.commands.filter(({ params }) => params.contextId === 2);
    assert.ok(newContext.every(({ params }) => params.expression === hostProbe));
  } finally {
    await supervisor.stop();
  }
});

test('同文档导航失去 AGY 宿主标记时释放页面，标记恢复后重新挂载', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  const config = await configManager.update({ cdpPortOverride: mock.port });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  const { page } = mock.targets.get('left');
  const { viewport } = page.addPanel('left');
  const supervisor = new CdpSupervisor({ configManager, stateStore });
  try {
    assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
    const [peer] = mock.peers;
    const mounted = page.window.__agyUiToolkit;
    const navigate = () => peer.emit('Page.navigatedWithinDocument', { frameId: 'frame-left' });
    const beforeNavigation = peer.commands.length;
    page.removeHost();
    navigate();
    await waitFor(() => peer.commands.length > beforeNavigation, '同文档导航已触发重扫');

    assert.deepEqual(await supervisor.broadcastConfig(config), { total: 1, synced: 0, failedTargetIds: ['left'] });
    assert.deepEqual(supervisor.getStatus().connectedTargets, []);
    assert.equal(page.window.__agyUiToolkit, undefined);
    assert.equal(viewport.count('scroll'), 0);

    page.addHost();
    navigate();
    await waitFor(() => supervisor.getStatus().connectedTargets.length === 1, '宿主标记恢复后重新挂载');
    assert.notEqual(page.window.__agyUiToolkit, mounted);
    assert.equal(viewport.count('scroll'), 1);
    assert.equal(mock.peers.length, 1, '同一 WebSocket 重新挂载');
  } finally {
    await supervisor.stop();
  }
});

test('首次挂载返回 false 不报告已连接，同上下文不重试，发现循环重新连接', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  let hydrations = 0;
  mock.targets.get('left').onEvaluate = (params) => {
    if (hasBootstrap(params) && ++hydrations === 1) return false;
  };
  const supervisor = new CdpSupervisor({ configManager, stateStore });
  try {
    assert.deepEqual((await supervisor.reattach()).connectedTargets, []);
    assert.equal(hydrations, 1);
    assert.equal(mock.peers[0].target.page.window.__agyUiToolkit, undefined);
    await waitFor(() => supervisor.getStatus().connectedTargets.length === 1, '发现循环重连并成功挂载');
    assert.equal(mock.peers.length, 2);
    assert.equal(hydrations, 2);
  } finally {
    await supervisor.stop();
  }
});

test('挂载期间顶层 context 变化时在同一连接再尝试一次', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  const contexts = [];
  mock.targets.get('left').onEvaluate = (params, peer) => {
    if (!hasBootstrap(params)) return;
    contexts.push(params.contextId);
    if (params.contextId === 1) {
      peer.reload();
      peer.target.page.addHost();
      return false;
    }
  };
  const supervisor = new CdpSupervisor({ configManager, stateStore });
  try {
    const status = await supervisor.reattach();
    assert.deepEqual([status.connectedTargets.map(({ id }) => id), contexts], [['left'], [1, 2]]);
    assert.equal(mock.peers.length, 1);
    assert.ok(mock.targets.get('left').page.window.__agyUiToolkit);
  } finally {
    await supervisor.stop();
  }
});

test('CDP 客户端具备请求超时，断线和主动关闭都会拒绝 pending 请求', async (t) => {
  const mock = await mockCdp(t);
  const client = new CdpClient(mock.wsUrl('left'), { defaultTimeoutMs: 500 });
  await client.connect();
  assert.equal(client.isOpen(), true);
  await assert.rejects(client.send('Mock.neverRespond', {}, 20), /超时/);
  const disconnected = client.send('Mock.neverRespond');
  mock.peers.at(-1).socket.destroy();
  await assert.rejects(disconnected, /CDP.*断开|CDP.*失败/);
  assert.equal(client.isOpen(), false);
  await client.connect();
  const closing = client.send('Mock.neverRespond');
  client.close();
  await assert.rejects(closing, /CDP.*关闭/);
  assert.equal(client.isOpen(), false);
});

test('重挂先刷写 150ms 节流中的 720px，再用新快照恢复而非旧盘值 500px', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateFile = path.join(dir, 'scroll-positions.json');
  const stateStore = new StateStore(stateFile);
  await stateStore.upsert(position('left', { scrollTop: 500, stepIndex: null }));
  const { page } = mock.targets.get('left');
  const { viewport } = page.addPanel('left');
  const supervisor = new CdpSupervisor({ configManager, stateStore });
  try {
    assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
    const [peer] = mock.peers;
    page.clock.advance(440);
    assert.equal(viewport.scrollTop, 500);
    page.window.emit('wheel', { target: viewport });
    viewport.nativeScroll(500);
    await waitFor(async () => (await stateStore.get('left')).stepIndex === 42, '旧进度已送出');
    page.clock.advance(20);
    viewport.nativeScroll(720);
    assert.equal((await stateStore.get('left')).scrollTop, 500);

    const beforeReattach = peer.commands.length;
    assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
    assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).positions.left.scrollTop, 720);
    assert.ok(peer.commands.slice(beforeReattach).some(({ params }) => params.expression === disposePage));
    viewport.nativeScroll(1750);
    page.clock.advance(32);
    assert.equal(viewport.scrollTop, 720);
  } finally {
    await supervisor.stop();
  }
});

for (const disconnected of [true, false]) {
  test(`${disconnected ? '断线' : '释放超时'}后重连，等待旧页 720px 写盘再读取挂载快照`, async (t) => {
    const mock = await mockCdp(t);
    const dir = await testDirectory(t);
    const configManager = new ConfigManager(dir);
    await configManager.update({ cdpPortOverride: mock.port });
    const stateFile = path.join(dir, 'scroll-positions.json');
    const stateStore = new StateStore(stateFile);
    await stateStore.upsert(position('left', { scrollTop: 500, stepIndex: null }));
    const upsert = stateStore.upsert.bind(stateStore);
    t.mock.method(stateStore, 'upsert', async (record) => {
      if (record.scrollTop === 720) await sleep(50); // 桥接收到后暂不进入 StateStore 的队列。
      return upsert(record);
    });
    const { page } = mock.targets.get('left');
    const { viewport } = page.addPanel('left', { steps: [] });
    let client;
    const supervisor = new CdpSupervisor({ configManager, stateStore,
      createClientFn: (url) => (client = new CdpClient(url)) });
    try {
      assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
      const oldPage = page.window.__agyUiToolkit;
      page.clock.advance(440);
      assert.equal(viewport.scrollTop, 500);
      page.evaluate('Date.now = () => 2000');
      page.window.emit('wheel', { target: viewport });
      viewport.nativeScroll(500);
      await waitFor(async () => (await stateStore.get('left')).updatedAt === 2000, '旧进度已落盘');
      page.clock.advance(20);
      page.evaluate('Date.now = () => 2020');
      viewport.nativeScroll(720);
      assert.equal(page.command('snapshot').positions.left.scrollTop, 720);
      assert.equal((await stateStore.get('left')).scrollTop, 500);

      const releaseTimeouts = [];
      if (disconnected) {
        mock.peers[0].socket.destroy();
        await waitFor(() => supervisor.getStatus().connectedTargets.length === 0, '旧连接已断开');
        await waitFor(() => supervisor.getStatus().connectedTargets.length === 1, '同一页面已重连');
      } else {
        const send = client.send.bind(client);
        t.mock.method(client, 'send', (method, params, timeoutMs) => {
          if (method === 'Runtime.evaluate' && params.expression === disposePage) {
            releaseTimeouts.push(timeoutMs);
            return send('Mock.neverRespond', {}, 20);
          }
          return send(method, params, timeoutMs);
        });
        assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
      }

      assert.notEqual(page.window.__agyUiToolkit, oldPage);
      assert.equal(page.command('snapshot').positions.left.scrollTop, 720);
      assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).positions.left.scrollTop, 720);
      viewport.nativeScroll(1750);
      page.clock.advance(32);
      assert.equal(viewport.scrollTop, 720);
      assert.deepEqual(releaseTimeouts, disconnected ? [] : [1500]);
    } finally {
      await supervisor.stop();
    }
  });
}

test('断线期间 bridge 调用未抛错，重连仍补报 720px 的原始快照并恢复', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateFile = path.join(dir, 'scroll-positions.json');
  const stateStore = new StateStore(stateFile);
  await stateStore.upsert(position('left', { scrollTop: 500, stepIndex: null }));
  const { page } = mock.targets.get('left');
  const { viewport } = page.addPanel('left', { steps: [] });
  const supervisor = new CdpSupervisor({ configManager, stateStore });
  const connected = () => supervisor.getStatus().connectedTargets.length;
  try {
    assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
    const [peer] = mock.peers;
    page.clock.advance(440);
    assert.equal(viewport.scrollTop, 500);
    peer.socket.destroy();
    await waitFor(() => connected() === 0, '旧连接已断开');

    const bridge = t.mock.method(page.window, '__agyUiToolkitBridge');
    page.evaluate('Date.now = () => 2020');
    page.window.emit('wheel', { target: viewport });
    viewport.nativeScroll(720);
    assert.equal(bridge.mock.callCount(), 1);
    const send = bridge.mock.calls[0];
    assert.equal(send.error, undefined);
    assert.equal(JSON.parse(send.arguments[0]).payload.scrollTop, 720);
    assert.equal((await stateStore.get('left')).scrollTop, 500);

    page.evaluate('Date.now = () => 3000');
    await waitFor(() => connected() === 1, '同一页面已重连');
    const saved = JSON.parse(await readFile(stateFile, 'utf8')).positions.left;
    assert.deepEqual({ scrollTop: saved.scrollTop, updatedAt: saved.updatedAt }, { scrollTop: 720, updatedAt: 2020 });
    viewport.nativeScroll(1750);
    page.clock.advance(32);
    assert.equal(viewport.scrollTop, 720);
  } finally {
    await supervisor.stop();
  }
});

test('清盘广播失败后断线重连，不补报已发送的旧位置，也不捕获未滚动的视口变化', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateFile = path.join(dir, 'scroll-positions.json');
  const stateStore = new StateStore(stateFile);
  const registry = new ModuleRegistry({ stateStore });
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry });
  const clear = toolkitTools({ configManager, stateStore, registry, supervisor })
    .find(({ name }) => name === 'scroll_keeper_clear');
  const target = mock.targets.get('left');
  const { page } = target;
  const { viewport } = page.addPanel('left', { steps: [] });
  const connected = () => supervisor.getStatus().connectedTargets.length;
  try {
    assert.equal((await supervisor.reattach()).connectedTargets.length, 1);
    page.evaluate('Date.now = () => 2020');
    viewport.nativeScroll(500);
    await waitFor(() => stateStore.get('left'), '清盘前的记录已落盘');
    target.onEvaluate = ({ expression }) => {
      if (expression.includes('\\"command\\":\\"clear\\"')) throw new Error('sync failed');
    };
    assert.deepEqual(await clear.run({ all: true }), {
      cleared: 1, sync: { total: 1, synced: 0, failedTargetIds: ['left'] },
    });
    assert.equal(await stateStore.get('left'), null);
    assert.equal(page.command('snapshot').positions.left.scrollTop, 500);

    let bridge;
    target.onBindingRegistered = () => { bridge = t.mock.method(page.window, '__agyUiToolkitBridge'); };
    page.evaluate(`Date.now = () => ${Date.now() + 1}`);
    viewport.scrollTop = 720; // 布局变化，没有新的滚动事件可供采集。
    mock.peers[0].socket.destroy();
    await waitFor(() => connected() === 0, '旧连接已断开');
    await waitFor(() => connected() === 1, '失败窗口已重连');

    assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).positions, {});
    assert.equal(bridge.mock.callCount(), 0, '失败窗口只应补报待发快照');
    assert.equal(page.command('snapshot').positions.left, undefined);
  } finally {
    await supervisor.stop();
  }
});

test('doctor 对本地候选只做 HTTP 发现，损坏数据也不回写', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const portFile = path.join(dir, 'DevToolsActivePort');
  await writeFile(portFile, String(mock.port));
  await writeFile(path.join(dir, 'scroll-positions.json'), '{invalid');
  await writeFile(path.join(dir, 'config.json'), JSON.stringify({ activePortFileOverride: portFile }));
  const { stdout } = await promisify(execFile)(process.execPath, ['src/cli.mjs', 'doctor'], {
    cwd: projectRoot, env: { ...process.env, AGY_UI_TOOLKIT_DATA_DIR: dir }, timeout: 5000,
  });
  assert.match(stdout, new RegExp('CDP.*' + mock.port));
  assert.match(stdout, /target.*1/);
  assert.match(stdout, /未验证 DOM/);
  assert.doesNotMatch(stdout, /secret|redacted/);
  assert.equal(mock.peers.length, 0);
  assert.deepEqual((await readdir(dir)).sort(), ['DevToolsActivePort', 'config.json', 'scroll-positions.json'].sort());
  assert.equal(await readFile(path.join(dir, 'scroll-positions.json'), 'utf8'), '{invalid');
});

test('注册额外模块时共用页面控制器，但独立分发配置、消息和状态', async (t) => {
  const mock = await mockCdp(t);
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  const first = await configManager.update({ cdpPortOverride: mock.port, modules: { example: { value: 2 } } });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  const registry = new ModuleRegistry({ stateStore });
  let received;
  registry.register({
    id: 'example',
    factorySource: '({ config }) => ({ dispatch(cmd, next) { if (cmd === "configure") config = next; return config.value; }, dispose() {} })',
    handleBridge(type, payload, context) { received = { type, payload, targetId: context.targetId }; },
    status(config) { return { value: config.value }; },
  });
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry });
  try {
    supervisor.start();
    await waitFor(() => supervisor.getStatus().connectedTargets.length === 1, '模块已挂载');
    const peer = mock.peers[0];
    const dispatch = () => peer.target.page.window.__agyUiToolkit.dispatch({ module: 'example', command: 'read' });
    assert.equal(dispatch(), 2);
    assert.equal((await registry.getStatus(first)).example.value, 2);
    const next = await configManager.update({ modules: { example: { value: 3 } } });
    await supervisor.broadcastConfig(next);
    assert.equal(dispatch(), 3);
    assert.deepEqual(await supervisor.broadcastCommand('example', 'read'), { total: 1, synced: 1, failedTargetIds: [] });
    await supervisor.broadcastCommand('scroll-keeper', 'clear', { all: true });
    assert.equal(dispatch(), 3);
    peer.binding({ module: 'example', type: 'changed', payload: 4 });
    await waitFor(() => received, '额外模块桥接');
    assert.deepEqual(received, { type: 'changed', payload: 4, targetId: 'left' });
  } finally {
    await supervisor.stop();
  }
});

test('窗口同步失败可见；导航与发现分别补同步，清盘不会被迟到或节流中的记录撤销', async (t) => {
  const mock = await mockCdp(t, { left: true, right: true });
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  await configManager.update({ cdpPortOverride: mock.port });
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  const registry = new ModuleRegistry({ stateStore });
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry });
  const tools = new Map(toolkitTools({ configManager, stateStore, registry, supervisor }).map(({ name, run }) => [name, run]));
  const configure = tools.get('toolkit_configure');
  const clear = tools.get('scroll_keeper_clear');
  const failedRight = { total: 2, synced: 1, failedTargetIds: ['right'] };
  const { viewport: leftViewport } = mock.targets.get('left').page.addPanel('left');
  const { page } = mock.targets.get('right');
  const { viewport: rightViewport } = page.addPanel('right');
  let failCommand = 'configure';
  mock.targets.get('right').onEvaluate = ({ expression }) => {
    if (failCommand && expression.includes('\\"command\\":\\"' + failCommand + '\\"')) throw new Error('sync failed');
  };
  try {
    await supervisor.reattach();
    const right = mock.peers.find(({ target }) => target.id === 'right');
    const change = await configure({ modules: { 'scroll-keeper': { enabled: false } } });
    assert.deepEqual(change.sync, failedRight);
    assert.equal(leftViewport.count('scroll'), 0);
    assert.equal(rightViewport.count('scroll'), 1);

    failCommand = null;
    right.emit('Page.navigatedWithinDocument', { frameId: 'frame-right' });
    await waitFor(() => rightViewport.count('scroll') === 0, '同文档导航补发禁用配置', 900);
    const enabled = await configure({ modules: { 'scroll-keeper': { enabled: true } } });
    assert.deepEqual(enabled.sync, { total: 2, synced: 2, failedTargetIds: [] });
    assert.equal(rightViewport.count('scroll'), 1);

    rightViewport.nativeScroll(500);
    await waitFor(() => stateStore.get('right'), '清理前的记录写盘');
    page.clock.advance(20);
    rightViewport.nativeScroll(720); // 只留在右窗节流队列，尚未上报。
    const oldTimestamp = Date.now();
    failCommand = 'clear';
    assert.deepEqual(await clear({ cascadeId: 'right' }), { cleared: 1, sync: failedRight });
    assert.equal(await stateStore.get('right'), null);
    assert.equal(page.command('snapshot').positions.right.scrollTop, 720);
    right.binding({ module: 'scroll-keeper', type: 'save',
      payload: position('right', { scrollTop: 500, updatedAt: oldTimestamp }) });
    right.binding({ module: 'scroll-keeper', type: 'save', payload: position('other') });
    await waitFor(() => stateStore.get('other'), '同一 WebSocket 上迟到记录之后的标记已处理');
    assert.equal(await stateStore.get('right'), null);

    failCommand = null;
    await waitFor(() => page.window.__agyUiToolkit && page.command('snapshot').positions.right === undefined,
      '无导航时发现循环补同步页内缓存');
    assert.equal(await stateStore.get('right'), null);
    assert.equal(page.command('snapshot').positions.other.cascadeId, 'other');
    assert.equal(mock.peers.length, 2, '补同步不更换连接');

    page.document.visibilityState = 'hidden';
    page.document.emit('visibilitychange');
    assert.equal(page.command('snapshot').positions.right, undefined, '仅隐藏窗口不会撤销清盘');
    page.document.visibilityState = 'visible';
    page.window.emit('wheel', { target: rightViewport });
    rightViewport.nativeScroll(660);
    await waitFor(async () => (await stateStore.get('right'))?.scrollTop === 660, '清理后新的滚动仍可保存');
  } finally {
    await supervisor.stop();
  }
});

test('更换 CDP 端口来源时，配置同步摘要按新端口候选报告挂载失败', async (t) => {
  const mock = await mockCdp(t, { left: true, right: false });
  const dir = await testDirectory(t);
  const configManager = new ConfigManager(dir);
  const stateStore = new StateStore(path.join(dir, 'scroll-positions.json'));
  const registry = new ModuleRegistry({ stateStore });
  const supervisor = new CdpSupervisor({ configManager, stateStore, registry });
  const configure = toolkitTools({ configManager, stateStore, registry, supervisor })
    .find(({ name }) => name === 'toolkit_configure');
  try {
    const result = await configure.run({ cdpPortOverride: mock.port });
    assert.deepEqual(result.sync, { total: 2, synced: 1, failedTargetIds: ['right'] });
    assert.deepEqual(supervisor.getStatus().connectedTargets.map(({ id }) => id), ['left']);
  } finally {
    await supervisor.stop();
  }
});
