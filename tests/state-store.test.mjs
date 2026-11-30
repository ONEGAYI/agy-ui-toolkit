import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig, resolveDataDir, updateConfig } from '../src/config.mjs';
import { scrollKeeperModule } from '../src/modules/scroll-keeper/module.mjs';
import { StateStore } from '../src/state-store.mjs';
import { position, testDirectory } from './fixtures/temp.mjs';

test('数据目录优先使用工具自己的环境变量，其次插件和 LOCALAPPDATA', () => {
  const keys = ['AGY_UI_TOOLKIT_DATA_DIR', 'PLUGIN_DATA', 'LOCALAPPDATA'];
  const original = keys.map((key) => process.env[key]);
  try {
    keys.forEach((key) => { process.env[key] = key; });
    assert.equal(resolveDataDir(), keys[0]);
    delete process.env[keys[0]];
    assert.equal(resolveDataDir(), keys[1]);
    delete process.env[keys[1]];
    assert.equal(resolveDataDir(), path.join(keys[2], 'agy-ui-toolkit'));
  } finally {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    });
  }
});

test('配置默认值、深层补丁和并发更新保留无关配置', async (t) => {
  const dir = await testDirectory(t);
  assert.deepEqual(await loadConfig(dir), DEFAULT_CONFIG);
  await Promise.all([
    updateConfig(dir, { cdpPortOverride: 8765 }),
    updateConfig(dir, { modules: { 'scroll-keeper': { bottomThresholdPx: 80 } } }),
  ]);
  const saved = await loadConfig(dir);
  assert.equal(saved.cdpPortOverride, 8765);
  assert.deepEqual(saved.modules['scroll-keeper'], {
    ...DEFAULT_CONFIG.modules['scroll-keeper'], bottomThresholdPx: 80,
  });
  await assert.rejects(updateConfig(dir, { cdpPortOverride: 70000 }), /cdpPortOverride/);
  await assert.rejects(updateConfig(dir, { modules: { 'scroll-keeper': { settleMs: 1600 } } }), /settleMs/);
  assert.deepEqual(await loadConfig(dir), saved);
  assert.deepEqual(await readdir(dir), ['config.json']);
});

test('只读配置检查不修复文件；普通加载备份损坏配置并回退默认值', async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'config.json');
  await writeFile(file, '{broken');
  assert.deepEqual(await loadConfig(dir, { repair: false }), DEFAULT_CONFIG);
  assert.deepEqual(await readdir(dir), ['config.json']);
  assert.deepEqual(await loadConfig(dir), DEFAULT_CONFIG);
  const [backup] = await readdir(dir);
  assert.match(backup, /^config\.json\.corrupt\.\d+/);
  assert.equal(await readFile(path.join(dir, backup), 'utf8'), '{broken');
});

test('并发 upsert/delete/clear 按调用顺序落盘，不遗留临时文件', async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'scroll-positions.json');
  const store = new StateStore(file);
  assert.deepEqual(await store.getAll(), []);
  assert.deepEqual(await readdir(dir), []);
  await Promise.all([store.upsert(position('a')), store.upsert(position('b')), store.delete('a')]);
  assert.deepEqual(await store.toSnapshotMap(), { b: position('b') });
  const timestamp = Date.now();
  t.mock.method(Date, 'now', () => timestamp);
  const newSample = { updatedAt: timestamp + 1 };
  await Promise.all([store.clear(), store.upsert(position('c', newSample)), store.upsert(position('__proto__', newSample))]);
  assert.deepEqual(await store.get('c'), position('c', newSample));
  assert.deepEqual(await store.get('__proto__'), position('__proto__', newSample));
  assert.equal(await store.get('missing'), null);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
  assert.deepEqual(await readdir(dir), ['scroll-positions.json']);
  assert.equal((await new StateStore(file).getAll()).length, 2);
});

test('LRU 按更新时间而非写入顺序截断，并保留更新后的同会话记录', async (t) => {
  const dir = await testDirectory(t);
  const store = new StateStore(path.join(dir, 'scroll-positions.json'), { maxSavedConversations: 2 });
  await Promise.all([store.upsert(position('b', { updatedAt: 20 })),
    store.upsert(position('c', { updatedAt: 30 })), store.upsert(position('a', { updatedAt: 10 }))]);
  assert.deepEqual((await store.getAll()).map((record) => record.cascadeId), ['c', 'b']);
  await store.upsert(position('b', { updatedAt: 40, scrollTop: 240 }));
  assert.deepEqual((await store.getAll()).map((record) => record.cascadeId), ['b', 'c']);
  assert.equal((await store.get('b')).scrollTop, 240);
});

test('只读状态查询不改文件，普通读取保留损坏数据再从空表恢复', async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'scroll-positions.json');
  await writeFile(file, '{broken');
  assert.deepEqual(await new StateStore(file, { readOnly: true }).getAll(), []);
  assert.deepEqual(await readdir(dir), ['scroll-positions.json']);
  const store = new StateStore(file);
  assert.deepEqual(await store.getAll(), []);
  const backup = (await readdir(dir)).find((name) => name !== 'scroll-positions.json');
  assert.match(backup, /^scroll-positions\.json\.corrupt\.\d+/);
  assert.equal(await readFile(path.join(dir, backup), 'utf8'), '{broken');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, positions: {} });
  await store.upsert(position('a'));
  assert.deepEqual(await store.get('a'), position('a'));
});

test('混合损坏记录：只读过滤；普通读取备份原件并重写有效记录', async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'scroll-positions.json');
  const sample = position('valid', { updatedAt: 1_700_000_000_000 });
  const original = JSON.stringify({ version: 1, positions: {
    'bad-time': position('bad-time', { updatedAt: { toString: null } }),
    'bad-top': position('bad-top', { scrollTop: -20 }),
    'bad-ratio': position('bad-ratio', { scrollRatio: 1.01 }),
    'bad-offset': position('bad-offset', { offsetFromViewportTop: '12' }),
    'bad-step': position('bad-step', { stepIndex: Number.MAX_SAFE_INTEGER + 1 }),
    'bad-bottom': position('bad-bottom', { isAtBottom: 0 }),
    'bad-date': position('bad-date', { updatedAt: '2026-02-30T00:00:00.000Z' }),
    'non-iso': position('non-iso', { updatedAt: '170' }),
    'unmatched': position('wrong-id'),
    'invalid/id': position('invalid/id'),
    valid: { ...sample, updatedAt: '2023-11-14T22:13:20.000Z' },
  } });
  await writeFile(file, original);
  const reader = new StateStore(file, { readOnly: true });
  assert.deepEqual(await reader.getAll(), [sample]);
  assert.deepEqual(await reader.toSnapshotMap(), { valid: sample });
  assert.deepEqual(await readdir(dir), ['scroll-positions.json']);
  assert.equal(await readFile(file, 'utf8'), original);

  const store = new StateStore(file);
  assert.deepEqual(await store.toSnapshotMap(), { valid: sample });
  const backup = (await readdir(dir)).find((name) => name !== 'scroll-positions.json');
  assert.match(backup, /^scroll-positions\.json\.corrupt\.\d+$/);
  assert.equal(await readFile(path.join(dir, backup), 'utf8'), original);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, positions: { valid: sample } });
});

test('隔离越界时间戳和坐标，允许同一会话重新保存', async (t) => {
  const dir = await testDirectory(t);
  const file = path.join(dir, 'scroll-positions.json');
  const dateLimit = 8_640_000_000_000_000;
  const valid = position('valid', { updatedAt: dateLimit, scrollTop: 2100, stepIndex: 0 });
  const invalid = {
    'unsafe-time': { updatedAt: 1e30 },
    'outside-date': { updatedAt: dateLimit + 1 },
    'outside-height': { scrollTop: 2101 },
    'negative-step': { stepIndex: -1 },
  };
  const original = JSON.stringify({ version: 1, positions: {
    valid, ...Object.fromEntries(Object.entries(invalid).map(([id, values]) => [id, position(id, values)])),
  } });
  await writeFile(file, original);

  const store = new StateStore(file);
  assert.deepEqual(await store.toSnapshotMap(), { valid });
  const backup = (await readdir(dir)).find((name) => name !== 'scroll-positions.json');
  assert.match(backup, /^scroll-positions\.json\.corrupt\.\d+$/);
  assert.equal(await readFile(path.join(dir, backup), 'utf8'), original);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, positions: { valid } });

  const updates = Object.keys(invalid).map((id) => position(id, { scrollTop: 720 }));
  await Promise.all(updates.map((record) => store.upsert(record)));
  assert.deepEqual(await store.toSnapshotMap(), {
    valid, ...Object.fromEntries(updates.map((record) => [record.cascadeId, record])),
  });
});

test('桥接采纳页面采集时间，拒绝乱序覆盖并回退异常未来时间', async (t) => {
  const dir = await testDirectory(t);
  const store = new StateStore(path.join(dir, 'scroll-positions.json'));
  const keeper = scrollKeeperModule(store);
  const collectedAt = Date.now() - 1000;
  const latest = position('a', { scrollTop: 720, updatedAt: collectedAt });
  await keeper.handleBridge('save', latest);
  await keeper.handleBridge('save', position('a', { scrollTop: 500, updatedAt: collectedAt - 50 }));
  assert.deepEqual(await store.get('a'), latest);
  await store.upsert(position('a', { updatedAt: collectedAt - 1 }));
  assert.deepEqual(await store.get('a'), latest);
  assert.equal(await keeper.handleBridge('save', position('bad', { scrollHeight: -1 })), false);
  await assert.rejects(store.upsert(position('bad', { clientHeight: -1 })), TypeError);

  const receivedAt = Date.now();
  await keeper.handleBridge('save', position('b', { updatedAt: receivedAt + 120_000 }));
  const { updatedAt } = await store.get('b');
  assert.ok(updatedAt >= receivedAt && updatedAt <= Date.now());
});

test('单会话和全局清理拦截等于屏障的迟到写入，不阻止更新的快照', async (t) => {
  const dir = await testDirectory(t);
  const store = new StateStore(path.join(dir, 'scroll-positions.json'));
  const clearAt = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => clearAt);
  assert.equal(await store.delete('a'), 0);
  await store.upsert(position('a', { updatedAt: clearAt }));
  await store.upsert(position('b', { updatedAt: clearAt }));
  assert.deepEqual(await store.getAll(), [position('b', { updatedAt: clearAt })]);

  assert.equal(await store.clear(), 1);
  await store.upsert(position('b', { updatedAt: clearAt - 1 }));
  await store.upsert(position('c', { updatedAt: clearAt }));
  await store.upsert(position('a', { updatedAt: clearAt + 1 }));
  assert.deepEqual(await store.getAll(), [position('a', { updatedAt: clearAt + 1 })]);
});
