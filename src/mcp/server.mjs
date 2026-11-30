import { readFileSync } from 'node:fs';
import { isObject } from '../json-file.mjs';
import { encodeFrame, FrameReader } from './framing.mjs';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const response = (id, result) => ({ jsonrpc: '2.0', id, result });
const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export class McpServer {
  #reader = new FrameReader();
  #stopping = false;

  constructor({ tools, input = process.stdin, output = process.stdout, logger = {} }) {
    this.tools = new Map(tools.map(({ run, ...spec }) => [spec.name, { spec, run }]));
    this.input = input;
    this.output = output;
    this.logger = logger;
  }

  stop() {
    this.#stopping = true;
    this.input.destroy();
  }

  async serve() {
    // 串行完成请求和输出；EOF 不会丢掉已经收到的工具调用或最后一帧响应。
    const onOutputError = () => this.stop();
    this.output.on('error', onOutputError);
    try {
      for await (const chunk of this.input) {
        if (this.#stopping) return;
        this.#reader.append(chunk);
        if (!await this.#drain()) return;
      }
      if (!this.#stopping) await this.#drain(true);
    } catch (error) {
      if (!this.#stopping) throw error;
    } finally {
      this.output.off('error', onOutputError);
    }
  }

  async #drain(eof = false) {
    let frame;
    while (!this.#stopping && (frame = this.#reader.next(eof))) {
      const reply = await this.#handle(frame.body);
      if (reply) {
        await new Promise((resolve, reject) => this.output.write(encodeFrame(reply, frame.style),
          (error) => error ? reject(error) : resolve()));
      }
      if (frame.fatal) return false;
    }
    return !this.#stopping;
  }

  async #handle(body) {
    let message;
    if (body === null) return failure(null, -32700, '无效协议帧');
    try {
      message = JSON.parse(body);
    } catch {
      return failure(null, -32700, '无法解析 JSON');
    }
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return failure(null, -32600, '无效 JSON-RPC 请求');
    }
    const { id, method, params } = message;
    if (!Object.hasOwn(message, 'id')) return null; // 包括 notifications/initialized。
    if (!(typeof id === 'string' && id.length > 0 || Number.isSafeInteger(id))) {
      return failure(null, -32600, '无效请求 ID');
    }
    if (Object.hasOwn(message, 'params') && !isObject(params)) return failure(id, -32602, 'params 必须是对象');
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        return response(id, {
          protocolVersion: protocolVersions.includes(requested) ? requested : protocolVersions[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
        });
      }
      case 'ping':
        return response(id, {});
      case 'tools/list':
        return response(id, { tools: [...this.tools.values()].map(({ spec }) => spec) });
      case 'tools/call':
        return this.#call(id, params);
      default:
        return failure(id, -32601, '未知方法');
    }
  }

  async #call(id, params) {
    const tool = this.tools.get(params?.name);
    if (!tool || !isObject(params) || (params.arguments !== undefined && !isObject(params.arguments))) {
      return failure(id, -32602, '工具名称或参数无效');
    }
    try {
      const result = await tool.run(params.arguments ?? {});
      return response(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (error) {
      if (!(error instanceof TypeError)) this.logger.warn?.('MCP 工具执行失败：' + tool.spec.name);
      const text = error instanceof TypeError ? error.message : '工具执行失败，请检查数据目录的访问权限和 stderr';
      return response(id, { isError: true, content: [{ type: 'text', text }] });
    }
  }
}
