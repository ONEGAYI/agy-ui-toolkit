import http from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createPage } from './page-dom.mjs';

const magic = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  if (!Buffer.isBuffer(payload)) payload = Buffer.from(payload);
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = payload.length;
  else if (header.length === 4) {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function readFrames(socket, head, onText) {
  let buffer = Buffer.alloc(0);
  const consume = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = Boolean(buffer[1] & 0x80);
      let size = buffer[1] & 0x7f;
      let start = 2;
      if (size >= 126) {
        start = size === 126 ? 4 : 10;
        if (buffer.length < start) return;
        size = start === 4 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      }
      const end = start + (masked ? 4 : 0) + size;
      if (buffer.length < end) return;
      const payload = Buffer.from(buffer.subarray(end - size, end));
      if (masked) {
        for (let i = 0; i < size; i++) payload[i] ^= buffer[start + (i % 4)];
      }
      buffer = buffer.subarray(end);
      if (opcode === 8) {
        socket.end(encodeFrame(8, payload));
        return;
      }
      if (opcode === 9) socket.write(encodeFrame(10, payload));
      if (opcode === 1) onText(payload.toString('utf8'));
    }
  };
  socket.on('data', consume);
  if (head.length) consume(head);
}

export async function mockCdp(t, hosts = { left: true }) {
  const peers = [];
  const targets = new Map(Object.entries(hosts).map(([id, host]) => [
    id, { id, host, page: createPage({ host }), contextId: 1 },
  ]));
  const server = http.createServer((req, res) => {
    let payload;
    if (req.url === '/json/version') payload = { Browser: 'Chrome/152.0.0.0', 'Protocol-Version': '1.3' };
    if (req.url === '/json/list') {
      payload = [...targets.values()].map(({ id }) => ({ id, type: 'page',
        url: 'http://localhost:8181/c/' + id + '?secret=redacted',
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/page/' + id }));
    }
    if (!payload) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
  });
  server.on('upgrade', (req, socket, head) => {
    const target = targets.get(req.url.split('/').at(-1));
    if (!target) { socket.destroy(); return; }
    socket.on('error', () => {});
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + magic).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
      + 'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    const bindings = new Set();
    const exposeBinding = (name) => {
      target.page.window[name] = (payload) => peer.emit('Runtime.bindingCalled', {
        name, payload, executionContextId: target.contextId,
      });
    };
    const peer = { target, socket, commands: [],
      send(message) {
        if (!socket.destroyed) socket.write(encodeFrame(1, JSON.stringify(message)));
      },
      emit(method, params = {}) { this.send({ method, params }); },
      binding(message, executionContextId = target.contextId) {
        this.emit('Runtime.bindingCalled', { name: '__agyUiToolkitBridge', executionContextId,
          payload: JSON.stringify(message) });
      },
      describeContext() {
        this.emit('Runtime.executionContextCreated', { context: {
          id: target.contextId, origin: 'http://' + target.page.window.location.hostname + ':8181',
          auxData: { isDefault: true, frameId: 'frame-' + target.id },
        } });
      },
      reload({ hostname = 'localhost' } = {}) {
        target.page = createPage({ host: false });
        target.page.window.location.hostname = hostname;
        for (const name of bindings) exposeBinding(name);
        this.emit('Runtime.executionContextsCleared');
        target.contextId++;
        this.emit('Page.frameNavigated', { frame: { id: 'frame-' + target.id } });
        this.describeContext();
      },
    };
    peers.push(peer);
    readFrames(socket, head, (body) => {
      const message = JSON.parse(body);
      peer.commands.push(message);
      const { id, method, params } = message;
      let result = {};
      if (method === 'Mock.neverRespond') return;
      if (method === 'Runtime.enable') peer.describeContext();
      if (method === 'Runtime.addBinding') {
        bindings.add(params.name);
        exposeBinding(params.name);
        target.onBindingRegistered?.(peer);
      }
      if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'frame-' + target.id } } };
      if (method === 'Runtime.evaluate') {
        try {
          if (params.contextId !== undefined && params.contextId !== target.contextId) throw new Error('old context');
          const value = target.onEvaluate?.(params, peer) ?? target.page.evaluate(params.expression);
          result = { result: { value } };
        } catch (error) {
          result = { exceptionDetails: { text: error.message } };
        }
      }
      peer.send({ id, result });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const { socket } of peers) socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  return { port, peers, targets, wsUrl: (id) => 'ws://127.0.0.1:' + port + '/devtools/page/' + id };
}
