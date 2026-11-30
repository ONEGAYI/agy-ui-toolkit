import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const validPort = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;
const localHost = (hostname) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

export function defaultActivePortFile() {
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(roaming, 'Antigravity', 'DevToolsActivePort');
}

export function parseDevToolsActivePort(content) {
  const [first, second] = content.replace(/^\uFEFF/, '').split(/\r?\n/, 2);
  const port = Number(first);
  if (!/^\d+$/.test(first) || !validPort(port)) throw new Error('DevToolsActivePort 首行端口无效');
  return { port, browserWsPath: second?.trim() || null };
}

export function isLoopbackHttpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && localHost(url.hostname);
  } catch {
    return false;
  }
}

export function isMainUiTarget(target) {
  return target?.type === 'page' && typeof target.webSocketDebuggerUrl === 'string'
    && Boolean(target.webSocketDebuggerUrl.trim()) && isLoopbackHttpUrl(target.url);
}

function toCandidate(target, port) {
  if (!isMainUiTarget(target) || typeof target.id !== 'string' || !target.id) return null;
  try {
    const endpoint = new URL(target.webSocketDebuggerUrl);
    const secure = endpoint.protocol === 'wss:';
    if ((!secure && endpoint.protocol !== 'ws:') || !localHost(endpoint.hostname) || endpoint.username
      || endpoint.password || Number(endpoint.port || (secure ? 443 : 80)) !== port) return null;
    const url = new URL(target.url);
    // 连接层可访问端点，JSON/终端状态只拿到诊断所需的脱敏字段。
    return Object.defineProperty({ id: target.id, type: target.type, url: url.origin + url.pathname },
      'webSocketDebuggerUrl', { value: target.webSocketDebuggerUrl });
  } catch {
    return null;
  }
}

function versionSummary(response) {
  if (!response || typeof response.Browser !== 'string' || !response.Browser.trim()) return null;
  const info = {};
  if (/^[\w.-]+\/[\w.+-]+$/.test(response.Browser)) info.Browser = response.Browser;
  if (typeof response['Protocol-Version'] === 'string' && /^\d+(?:\.\d+)+$/.test(response['Protocol-Version'])) {
    info['Protocol-Version'] = response['Protocol-Version'];
  }
  return info;
}

async function fetchJson(base, route, fetchImpl, timeoutMs, outerSignal) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = outerSignal ? AbortSignal.any([deadline, outerSignal]) : deadline;
  try {
    const response = await fetchImpl(base + route, { signal, redirect: 'error' });
    if (!response.ok) return { error: route + ' HTTP ' + response.status };
    return { data: await response.json() };
  } catch {
    const reason = outerSignal?.aborted ? '已取消' : deadline.aborted ? '超时' : '请求失败或不是有效 JSON';
    return { error: route + ' ' + reason };
  }
}

export async function discoverCdpTargets({
  portOverride = null, activePortFileOverride = null, fetchImpl = globalThis.fetch, timeoutMs = 2500, signal,
} = {}) {
  const source = portOverride !== null ? 'override' : activePortFileOverride ? 'file-override' : 'active-port-file';
  const result = { ok: false, port: null, source, browserInfo: null, allTargetsCount: 0, mainTargets: [] };
  let port = portOverride;
  if (port === null) {
    try {
      const content = await readFile(activePortFileOverride || defaultActivePortFile(), { encoding: 'utf8', signal });
      ({ port } = parseDevToolsActivePort(content));
    } catch (error) {
      const reason = error.code === 'ENOENT' ? '未找到' : error.code ? '无法读取（' + error.code + '）' : '格式无效';
      return { ...result, error: 'DevToolsActivePort ' + reason };
    }
  }
  if (!validPort(port)) return { ...result, error: 'CDP 端口必须是 1..65535 的整数' };
  result.port = port;
  const base = 'http://127.0.0.1:' + port;
  const version = await fetchJson(base, '/json/version', fetchImpl, timeoutMs, signal);
  if (version.error) return { ...result, error: version.error };
  result.browserInfo = versionSummary(version.data);
  if (!result.browserInfo) return { ...result, error: '/json/version 返回的浏览器信息不完整' };
  const list = await fetchJson(base, '/json/list', fetchImpl, timeoutMs, signal);
  if (list.error) return { ...result, error: list.error };
  if (!Array.isArray(list.data)) return { ...result, error: '/json/list 未返回 target 数组' };
  return { ...result, ok: true, allTargetsCount: list.data.length,
    mainTargets: list.data.map((target) => toCandidate(target, port)).filter(Boolean) };
}
