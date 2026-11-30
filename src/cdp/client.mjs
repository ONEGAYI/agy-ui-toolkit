import { EventEmitter } from 'node:events';

export class CdpClient {
  #events = new EventEmitter();
  #socket = null;
  #opening = null;
  #nextId = 0;
  #pending = new Map();

  constructor(wsUrl, { WebSocketImpl = globalThis.WebSocket, defaultTimeoutMs = 2500 } = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  connect() {
    if (this.isOpen()) return Promise.resolve();
    if (this.#opening) return this.#opening.promise;
    let socket;
    try {
      socket = new this.WebSocketImpl(this.wsUrl);
    } catch {
      return Promise.reject(new Error('无法创建 CDP WebSocket'));
    }
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => this.#end(socket, new Error('CDP WebSocket 建连超时'), 'error'),
      this.defaultTimeoutMs);
    this.#opening = { promise, resolve, reject, timer };
    socket.addEventListener('open', () => {
      if (this.#socket !== socket || !this.#opening) return;
      clearTimeout(this.#opening.timer);
      this.#opening.resolve();
      this.#opening = null;
    });
    socket.addEventListener('message', ({ data }) => {
      if (this.#socket === socket) this.#receive(data);
    });
    socket.addEventListener('close', ({ code }) =>
      this.#end(socket, new Error('CDP WebSocket 已断开（' + code + '）'), 'close'));
    socket.addEventListener('error', () =>
      this.#end(socket, new Error('CDP WebSocket 连接失败'), 'error'));
    return promise;
  }

  send(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.isOpen()) return Promise.reject(new Error('CDP WebSocket 未连接：' + method));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('CDP 请求超时：' + method));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new Error('CDP 请求发送失败：' + method));
      }
    });
  }

  #receive(data) {
    let message;
    try {
      message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      return;
    }
    if (typeof message?.id === 'number') {
      const entry = this.#pending.get(message.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.#pending.delete(message.id);
      if (message.error) {
        const code = Number.isInteger(message.error.code) ? '（' + message.error.code + '）' : '';
        entry.reject(new Error('CDP 请求失败：' + entry.method + code));
      } else entry.resolve(message.result);
    } else if (typeof message?.method === 'string' && message.method !== 'error' && message.method !== 'close') {
      this.#events.emit(message.method, message.params ?? {});
    }
  }

  #end(socket, error, event) {
    if (this.#socket !== socket) return;
    this.#socket = null;
    if (this.#opening) {
      clearTimeout(this.#opening.timer);
      this.#opening.reject(error);
      this.#opening = null;
    }
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.#pending.clear();
    if (socket.readyState < 2) socket.close();
    // EventEmitter 的 error 事件没有订阅者时会抛出；断线应始终是可恢复状态。
    if (this.#events.listenerCount(event)) this.#events.emit(event, error);
  }

  on(event, fn) { this.#events.on(event, fn); return this; }
  off(event, fn) { this.#events.off(event, fn); return this; }
  isOpen() { return this.#socket?.readyState === 1; }
  close() {
    if (this.#socket) this.#end(this.#socket, new Error('CDP WebSocket 已主动关闭'), 'close');
  }
}
