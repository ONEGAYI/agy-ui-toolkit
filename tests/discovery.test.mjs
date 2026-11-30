import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverCdpTargets, isMainUiTarget, parseDevToolsActivePort } from '../src/cdp/discovery.mjs';

const page = { id: 'one', type: 'page', url: 'http://localhost:8080/c/a?token=secret#private',
  webSocketDebuggerUrl: 'ws://127.0.0.1:17400/devtools/page/one?ticket=secret' };

test('读取端口首行和可选 browser path，不容许部分数字或越界端口', () => {
  assert.deepEqual(parseDevToolsActivePort('\uFEFF17400\r\n/devtools/browser/abcd\r\n'),
    { port: 17400, browserWsPath: '/devtools/browser/abcd' });
  assert.deepEqual(parseDevToolsActivePort('65535\n'), { port: 65535, browserWsPath: null });
  for (const input of ['0', '65536', '123x', '12.5', '+123', ' 123 ', '\n123', '']) {
    assert.throws(() => parseDevToolsActivePort(input), /port/i);
  }
});

test('只选择 HTTP(S) loopback 顶层 page 且需要调试端点', () => {
  for (const url of [page.url, 'https://[::1]:9876/', 'http://127.0.0.1/']) {
    assert.equal(isMainUiTarget({ ...page, url }), true, url);
  }
  for (const url of ['data:text/plain,a', 'devtools://localhost/', 'plugin://localhost/',
    'chrome-extension://localhost/', 'about:blank', 'https://localhost.example/',
    'http://127.0.0.2/', 'http://outside.test/?next=localhost', 'invalid']) {
    assert.equal(isMainUiTarget({ ...page, url }), false, url);
  }
  for (const type of ['iframe', 'worker', 'webview', 'service_worker', 'other']) {
    assert.equal(isMainUiTarget({ ...page, type }), false, type);
  }
  assert.equal(isMainUiTarget({ ...page, webSocketDebuggerUrl: ' ' }), false);
});

test('核验 /json/version 和 /json/list，内部保留端点而诊断只序列化脱敏摘要', async () => {
  const requests = [];
  const result = await discoverCdpTargets({
    portOverride: 17400,
    activePortFileOverride: 'unused',
    async fetchImpl(url, options) {
      requests.push(url);
      assert.equal(options.redirect, 'error');
      return new Response(JSON.stringify(url.endsWith('/version')
        ? { Browser: 'Chrome/152.0.0.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'secret' }
        : [page, { ...page, id: 'child', type: 'iframe' },
          { ...page, id: 'remote', webSocketDebuggerUrl: 'ws://outside.test:17400/path' },
          { ...page, id: 'second', url: 'https://127.0.0.1:9000/' }]));
    },
  });
  assert.deepEqual(requests, ['http://127.0.0.1:17400/json/version', 'http://127.0.0.1:17400/json/list']);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'override');
  assert.equal(result.allTargetsCount, 4);
  assert.deepEqual(result.mainTargets.map(({ id, url }) => [id, url]),
    [['one', 'http://localhost:8080/c/a'], ['second', 'https://127.0.0.1:9000/']]);
  assert.equal(result.mainTargets[0].webSocketDebuggerUrl, page.webSocketDebuggerUrl);
  assert.doesNotMatch(JSON.stringify(result), /secret|private|devtools\/page|webSocketDebuggerUrl/);
});

test('HTTP 错误和无效列表返回分阶段、脱敏的诊断', async () => {
  const unauthorized = await discoverCdpTargets({
    portOverride: 17400, fetchImpl: async () => new Response('secret', { status: 401 }),
  });
  assert.equal(unauthorized.ok, false);
  assert.match(unauthorized.error, /version.*401/i);
  const invalidList = await discoverCdpTargets({
    portOverride: 17400,
    fetchImpl: async (url) => new Response(url.endsWith('/version') ? '{"Browser":"Chrome/152"}' : '{"secret":true}'),
  });
  assert.equal(invalidList.ok, false);
  assert.match(invalidList.error, /list/i);
  assert.doesNotMatch(JSON.stringify([unauthorized, invalidList]), /secret/);
});

test('超时取消请求，且不把底层网络异常内容传入诊断', async () => {
  // 与生产 fetch 的活动 socket 等价，确保超时信号有机会触发。
  const keepAlive = setInterval(() => {}, 100);
  try {
    const result = await discoverCdpTargets({ portOverride: 17400, timeoutMs: 15,
      fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('secret')), { once: true });
      }) });
    assert.equal(result.ok, false);
    assert.match(result.error, /version.*超时/);
    assert.doesNotMatch(result.error, /secret/);
  } finally {
    clearInterval(keepAlive);
  }
});
