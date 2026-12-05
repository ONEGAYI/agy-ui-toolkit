import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FrameReader } from '../src/mcp/framing.mjs';
import { position, projectRoot, testDirectory } from './fixtures/temp.mjs';

function request(id, method, params) {
  return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

const init = (id, protocolVersion = '2025-06-18') => request(id, 'initialize', {
  protocolVersion, capabilities: {}, clientInfo: { name: 'mock-host', version: '1' },
});
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const call = (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args });
const ndjson = (message) => JSON.stringify(message) + '\n';

function lsp(message) {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]);
}

function readFrames(buffer) {
  const frames = [];
  while (buffer.length) {
    if (buffer.toString('ascii', 0, 15).startsWith('Content-Length:')) {
      const split = buffer.indexOf('\r\n\r\n');
      assert.notEqual(split, -1, '完整 LSP 头');
      const header = buffer.toString('ascii', 0, split);
      assert.match(header, /^Content-Length: \d+$/);
      const end = split + 4 + Number(header.split(': ')[1]);
      assert.ok(end <= buffer.length, '按 UTF-8 字节数给出完整消息');
      frames.push(['lsp', JSON.parse(buffer.toString('utf8', split + 4, end))]);
      buffer = buffer.subarray(end);
    } else {
      const end = buffer.indexOf('\n');
      assert.notEqual(end, -1, 'stdout 不含非协议片段');
      frames.push(['ndjson', JSON.parse(buffer.toString('utf8', 0, end))]);
      buffer = buffer.subarray(end + 1);
    }
  }
  return frames;
}

async function startHost(t, cwd = projectRoot) {
  const dir = await testDirectory(t);
  const agyDir = path.join(dir, 'antigravity');
  const config = path.join(dir, 'config.json');
  const state = path.join(dir, 'scroll-positions.json');
  await writeFile(config, JSON.stringify({ activePortFileOverride: path.join(dir, 'missing-port') }));
  await writeFile(state, JSON.stringify({ version: 1, positions: { sample: position('sample') } }));
  const child = spawn(process.execPath, ['src/index.mjs'], {
    cwd, env: { ...process.env, AGY_UI_TOOLKIT_DATA_DIR: dir, AGY_ANTIGRAVITY_DIR: agyDir },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const completion = once(child, 'close').then(([code, signal]) => {
    assert.equal(code, 0, Buffer.concat(stderr).toString());
    assert.equal(signal, null);
    return readFrames(Buffer.concat(stdout));
  });
  return { child, config, state, completion };
}

function content(message) {
  assert.equal(message.jsonrpc, '2.0');
  assert.notEqual(message.result.isError, true);
  assert.equal(message.result.content[0].type, 'text');
  return JSON.parse(message.result.content[0].text);
}

test('帧读取器在真实字节边界等待，Content-Length 按 UTF-8 字节消费', () => {
  const reader = new FrameReader();
  const frame = lsp(request('甲', 'ping'));
  const split = frame.indexOf(Buffer.from('甲')) + 1;
  reader.append(frame.subarray(0, 4));
  assert.equal(reader.next(), null);
  reader.append(frame.subarray(4, split));
  assert.equal(reader.next(), null);
  reader.append(Buffer.concat([frame.subarray(split), Buffer.from(ndjson(request(2, 'ping')))]));
  assert.deepEqual(reader.next(), { style: 'lsp', body: JSON.stringify(request('甲', 'ping')) });
  assert.deepEqual(reader.next(), { style: 'ndjson', body: JSON.stringify(request(2, 'ping')) });
  assert.equal(reader.next(), null);
});

test('MCP NDJSON：握手、5 个工具真实调用、协议错误、干净 EOF', { timeout: 8000 }, async (t) => {
  const { child, config, state, completion } = await startHost(t);
  child.stdin.end([
    init(1), initialized, request(2, 'tools/list'), call(3, 'toolkit_status'), call(4, 'scroll_keeper_list'),
    call(5, 'toolkit_configure', {
      modules: {
        'scroll-keeper': { enabled: false, bottomThresholdPx: 78 },
        'subagent-model-badge': { pollIntervalMs: 2000, showFullView: false },
      },
    }),
    call(6, 'scroll_keeper_clear', { cascadeId: 'sample' }), call(7, 'toolkit_reattach'),
    call(8, 'scroll_keeper_list'), request(9, 'unknown/method'), call(10, 'scroll_keeper_clear', {}),
    request(11, 'ping'),
  ].map(ndjson).join(''));
  const frames = await completion;
  assert.equal(frames.length, 11);
  assert.ok(frames.every(([style]) => style === 'ndjson'));
  const byId = new Map(frames.map(([, message]) => [message.id, message]));
  assert.equal(byId.get(1).result.protocolVersion, '2025-06-18');
  assert.equal(byId.get(1).result.serverInfo.name, 'agy-ui-toolkit');
  assert.deepEqual(byId.get(2).result.tools.map((tool) => tool.name).sort(), [
    'toolkit_status', 'toolkit_configure', 'scroll_keeper_list',
    'scroll_keeper_clear', 'toolkit_reattach',
  ].sort());
  assert.equal(content(byId.get(3)).modules['scroll-keeper'].savedConversations, 1);
  assert.equal(content(byId.get(3)).modules['subagent-model-badge'].enabled, true);
  assert.equal(content(byId.get(4)).positions[0].cascadeId, 'sample');
  assert.equal(content(byId.get(5)).config.modules['scroll-keeper'].bottomThresholdPx, 78);
  assert.equal(content(byId.get(5)).config.modules['subagent-model-badge'].pollIntervalMs, 2000);
  assert.equal(content(byId.get(5)).config.modules['subagent-model-badge'].showFullView, false);
  assert.deepEqual(content(byId.get(5)).sync, { total: 0, synced: 0, failedTargetIds: [] });
  assert.equal(content(byId.get(6)).cleared, 1);
  assert.deepEqual(content(byId.get(6)).sync, { total: 0, synced: 0, failedTargetIds: [] });
  assert.deepEqual(content(byId.get(7)).cdp.connectedTargets, []);
  assert.deepEqual(content(byId.get(8)).positions, []);
  assert.equal(byId.get(9).error.code, -32601);
  assert.equal(byId.get(10).result.isError, true);
  assert.deepEqual(byId.get(11).result, {});
  assert.equal(JSON.parse(await readFile(config, 'utf8')).modules['scroll-keeper'].enabled, false);
  assert.equal(JSON.parse(await readFile(config, 'utf8')).modules['subagent-model-badge'].pollIntervalMs, 2000);
  assert.deepEqual(JSON.parse(await readFile(state, 'utf8')).positions, {});
});

test('MCP Content-Length：碎片 UTF-8、逐请求匹配帧风格、shutdown 未注册且由 EOF 退出', { timeout: 8000 }, async (t) => {
  const { child, completion } = await startHost(t);
  const greeting = lsp({ ...init('握手', '2024-11-05'), params: {
    ...init(1, '2024-11-05').params, clientInfo: { name: '测试宿主', version: '1' },
  } });
  const split = greeting.indexOf(Buffer.from('握')) + 1;
  child.stdin.write(greeting.subarray(0, 5));
  child.stdin.write(greeting.subarray(5, split));
  child.stdin.write(greeting.subarray(split));
  child.stdin.write(lsp(initialized));
  child.stdin.write(ndjson(request(2, 'tools/list')));
  child.stdin.write(lsp(call(3, 'toolkit_status')));
  child.stdin.write(lsp(request(4, 'shutdown')));
  child.stdin.end(ndjson(request(5, 'ping')));
  const frames = await completion;
  assert.deepEqual(frames.map(([style, message]) => [style, message.id]),
    [['lsp', '握手'], ['ndjson', 2], ['lsp', 3], ['lsp', 4], ['ndjson', 5]]);
  assert.equal(frames[0][1].result.protocolVersion, '2024-11-05');
  assert.equal(frames[1][1].result.tools.length, 5);
  assert.equal(content(frames[2][1]).modules['scroll-keeper'].enabled, true);
  assert.equal(frames[3][1].error.code, -32601);
  assert.deepEqual(frames[4][1].result, {});
});

test('MCP 请求只接受非空字符串或安全整数 ID，params 只接受对象', { timeout: 8000 }, async (t) => {
  const { child, completion } = await startHost(t);
  child.stdin.end([
    init('init', '2025-11-25'), initialized,
    ...[null, 1.5, '', Number.MAX_SAFE_INTEGER + 1].map((id) => request(id, 'ping')),
    ...[[], 'array', 1, true, null].map((params, i) => request(i + 1, 'ping', params)),
    request(0, 'ping', {}),
  ].map(ndjson).join(''));
  const messages = (await completion).map(([, message]) => message);
  assert.equal(messages.length, 11);
  assert.equal(messages[0].result.protocolVersion, '2025-11-25');
  assert.deepEqual(messages.slice(1, 5).map(({ id, error }) => [id, error?.code]),
    Array.from({ length: 4 }, () => [null, -32600]));
  assert.deepEqual(messages.slice(5, 10).map(({ id, error }) => [id, error?.code]),
    Array.from({ length: 5 }, (_, i) => [i + 1, -32602]));
  assert.equal(messages[10].id, 0);
  assert.deepEqual(messages[10].result, {});
});

test('MCP 握手读取安装包版本，plugin.json 与 package.json 版本一致', { timeout: 8000 }, async (t) => {
  const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(await readFile(path.join(projectRoot, 'plugin.json'), 'utf8'));
  assert.equal(plugin.version, pkg.version);

  const installation = await testDirectory(t);
  const version = '9.8.7';
  await cp(path.join(projectRoot, 'src'), path.join(installation, 'src'), { recursive: true });
  await writeFile(path.join(installation, 'package.json'), JSON.stringify({ ...pkg, version }));
  const { child, completion } = await startHost(t, installation);
  child.stdin.end(ndjson(init(1)));
  const [[, message]] = await completion;
  assert.equal(message.result.serverInfo.version, version);
});
