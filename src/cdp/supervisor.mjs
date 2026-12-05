import { CdpClient } from './client.mjs';
import { discoverCdpTargets, isLoopbackHttpUrl } from './discovery.mjs';
import { ModuleRegistry } from '../modules/registry.mjs';
import { disposePage, disposePageForSync, hostProbe } from '../modules/page-runtime.mjs';

const bindingName = '__agyUiToolkitBridge';
const backoff = [1000, 2000, 5000, 10000];
const syncSummary = (total, failedTargetIds) => ({ total, synced: total - failedTargetIds.length, failedTargetIds });

export class CdpSupervisor {
  #sessions = new Map();
  #dirtyTargets = new Set();
  #lifecycle = null;
  #timer;
  #cycle;
  #failures = 0;
  #transition = Promise.resolve();
  #bridgeWrites = new Map();
  #lastDiscovery = {};

  constructor({ configManager, stateStore, registry = new ModuleRegistry({ stateStore }),
    discoveryFn = discoverCdpTargets, createClientFn = (url) => new CdpClient(url), logger = {} }) {
    this.configManager = configManager;
    this.registry = registry;
    this.discover = discoveryFn;
    this.createClient = createClientFn;
    this.logger = logger;
  }

  start() {
    if (this.#lifecycle) return;
    this.#lifecycle = new AbortController();
    this.#schedule(0);
  }

  #control(action) {
    const next = this.#transition.then(action);
    this.#transition = next.catch(() => {});
    return next;
  }

  stop() { return this.#control(() => this.#halt()); }

  reattach() {
    return this.#control(async () => {
      await this.#halt();
      this.#lifecycle = new AbortController();
      const candidates = await this.#runCycle();
      const status = this.getStatus();
      const connected = new Set(status.connectedTargets.map(({ id }) => id));
      return { ...status, sync: syncSummary(candidates.length, candidates.filter((id) => !connected.has(id))) };
    });
  }

  async #halt() {
    this.#lifecycle?.abort();
    this.#lifecycle = null;
    clearTimeout(this.#timer);
    await Promise.all([...this.#sessions.values()].map((session) => this.#detach(session)));
    await this.#cycle;
    await Promise.allSettled(this.#bridgeWrites.keys());
    this.registry.notifyAllDisconnected?.();
    this.#failures = 0;
  }

  #schedule(delay) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.#runCycle(); }, delay);
  }

  #retryDelay() {
    const index = Math.min(this.#failures, backoff.length - 1);
    this.#failures = index + 1;
    return backoff[index];
  }

  #runCycle() {
    const lifecycle = this.#lifecycle;
    if (!lifecycle) return Promise.resolve([]);
    if (this.#cycle) return this.#cycle;
    this.#cycle = this.#reconcile(lifecycle).catch(() => {
      if (!lifecycle.signal.aborted) this.logger.warn?.('CDP 发现循环失败，将重试');
      return [];
    }).then((candidates) => {
      this.#cycle = undefined;
      if (this.#lifecycle !== lifecycle) return [];
      const healthy = candidates.length > 0 && [...this.#sessions.values()].some((session) => this.#mounted(session));
      if (healthy) this.#failures = 0;
      this.#schedule(healthy ? 2000 : this.#retryDelay());
      return candidates;
    });
    return this.#cycle;
  }

  async #reconcile(lifecycle) {
    const { cdpPortOverride, activePortFileOverride } = this.configManager.get();
    const discovery = await this.discover({
      portOverride: cdpPortOverride, activePortFileOverride, signal: lifecycle.signal,
    });
    if (lifecycle.signal.aborted) return [];
    const { port, source, allTargetsCount, mainTargets, error } = discovery;
    this.#lastDiscovery = { port, source, allTargetsCount, candidateCount: mainTargets.length, ...(error && { error }) };
    if (!discovery.ok) return []; // HTTP 短暂不可用不等同于现有 WebSocket 已经断开。

    const candidates = new Map(mainTargets.map((target) => [target.id, target]));
    await Promise.all([...this.#sessions.values()].map(async (session) => {
      const next = candidates.get(session.target.id);
      if (!next || next.webSocketDebuggerUrl !== session.target.webSocketDebuggerUrl) await this.#detach(session);
      else session.target = next;
    }));
    if (lifecycle.signal.aborted) return [];
    await Promise.all([...candidates.values()].map(async (target) => {
      const existing = this.#sessions.get(target.id);
      if (!existing) return this.#attach(target);
      if (existing.ready && (existing.needsSync || this.#topContext(existing) !== existing.hydratedContext)) this.#rescan(existing);
    }));
    return [...candidates.keys()];
  }

  #current(session) { return this.#sessions.get(session.target.id) === session; }
  #active(session) { return this.#current(session) && !session.detaching; }
  #topContext(session) {
    const top = session.contexts.get(session.topFrameId);
    return top?.loopback === true ? top : undefined;
  }

  #mounted(session) {
    return this.#active(session) && session.ready && session.client.isOpen()
      && session.hydratedContext !== undefined && session.hydratedContext === this.#topContext(session);
  }

  #attach(target) {
    const client = this.createClient(target.webSocketDebuggerUrl);
    const session = { target, client, contexts: new Map(), work: Promise.resolve(),
      ready: false, needsSync: this.#dirtyTargets.has(target.id) };
    this.#sessions.set(target.id, session);
    const disconnected = () => {
      if (!this.#active(session)) return;
      this.#sessions.delete(target.id);
      this.registry.notifyTargetDisconnected?.(target.id);
      client.close();
      if (this.#lifecycle && !this.#cycle) this.#schedule(this.#retryDelay());
    };
    client.on('close', disconnected);
    client.on('error', disconnected);
    client.on('Runtime.bindingCalled', (event) => this.#receiveBridge(session, event));
    client.on('Runtime.executionContextCreated', ({ context }) => {
      const { frameId, isDefault } = context?.auxData ?? {};
      if (!isDefault || !frameId || !Number.isInteger(context.id)) return;
      session.contexts.set(frameId, { id: context.id, loopback: isLoopbackHttpUrl(context.origin) });
      if (session.ready && frameId === session.topFrameId) this.#rescan(session);
    });
    client.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
      for (const [frame, { id }] of session.contexts) if (id === executionContextId) session.contexts.delete(frame);
    });
    client.on('Runtime.executionContextsCleared', () => {
      session.contexts.clear();
      session.hydratedContext = undefined;
      if (this.#current(session)) this.registry.notifyTargetDisconnected?.(target.id);
    });
    client.on('Page.frameNavigated', ({ frame }) => {
      if (!frame?.id || frame.parentId) return;
      session.topFrameId = frame.id;
      if (session.ready) this.#rescan(session);
    });
    client.on('Page.navigatedWithinDocument', ({ frameId }) => {
      if (session.ready && frameId === session.topFrameId) this.#rescan(session);
    });
    session.initializing = this.#initialize(session);
    return session.initializing;
  }

  async #initialize(session) {
    const { client } = session;
    try {
      await client.connect();
      if (!this.#active(session)) return false;
      await Promise.all([client.send('Runtime.enable'), client.send('Page.enable')]);
      if (!this.#active(session)) return false;
      const tree = await client.send('Page.getFrameTree');
      if (!this.#active(session)) return false;
      session.topFrameId ??= tree?.frameTree?.frame?.id;
      const top = this.#topContext(session);
      let hydrated = await this.#hydrate(session);
      if (!hydrated && this.#active(session) && top !== this.#topContext(session)) {
        hydrated = await this.#hydrate(session);
      }
      if (!hydrated || !this.#active(session)) {
        await this.#detach(session);
        return false;
      }
      session.ready = true;
      if (session.hydratedContext !== this.#topContext(session)) this.#rescan(session);
      return true;
    } catch {
      if (this.#active(session)) this.logger.warn?.('CDP target 初始化未完成，将重新发现');
      await this.#detach(session);
      return false;
    }
  }

  async #evaluate(session, expression, top, timeoutMs) {
    if (!top || top !== this.#topContext(session)) return false;
    const result = await session.client.send('Runtime.evaluate',
      { expression, awaitPromise: false, returnByValue: true, contextId: top.id }, timeoutMs).catch((error) => {
      if (top === this.#topContext(session)) throw error;
    });
    if (top !== this.#topContext(session)) return false;
    if (result?.exceptionDetails) throw new Error('CDP 页面脚本执行失败');
    return result?.result?.value;
  }

  async #verifyHost(session, top) {
    const present = await this.#evaluate(session, hostProbe, top);
    if (!this.#active(session) || top !== this.#topContext(session)) return false;
    if (present === true) return true;
    session.hydratedContext = undefined;
    // 同文档失去宿主标记时，只释放此连接曾确认过的页面实例。
    if (session.bridgeContext === top) {
      await this.#evaluate(session, session.needsSync ? disposePageForSync : disposePage, top);
      session.bridgeContext = undefined;
    }
    this.registry.notifyTargetDisconnected?.(session.target.id);
    return false;
  }

  async #hydrate(session) {
    const top = this.#topContext(session);
    if (!top || !this.#active(session)) return false;
    const isCurrentTop = () => this.#active(session) && top === this.#topContext(session);
    session.hydratedContext = undefined;
    // React 可能晚于执行上下文出现；探测通过前既不读取也不下发位置快照。
    if (!await this.#verifyHost(session, top) || !isCurrentTop()) return false;
    if (!session.bridgeRegistered) {
      await session.client.send('Runtime.addBinding', { name: bindingName });
      session.bridgeRegistered = true;
      if (!isCurrentTop()) return false;
    }
    session.bridgeContext = top;
    // 若旧控制器漏掉了同步，只补报待发快照，不重送已发记录。
    if (await this.#evaluate(session, session.needsSync ? disposePageForSync : disposePage, top) !== true) return false;
    await this.#drainBridgeWrites(session);
    if (!isCurrentTop()) return false;
    const source = await this.registry.buildBootstrap(this.configManager.get());
    if (!isCurrentTop()) return false;
    const installed = await this.#evaluate(session, source, top);
    if (installed !== true || !isCurrentTop()) return false;
    session.hydratedContext = top;
    session.needsSync = false;
    this.#dirtyTargets.delete(session.target.id);
    return true;
  }

  #operate(session, action, { markDirtyOnFailure = true } = {}) {
    const work = session.work.then(async () => {
      if (!session.ready) await session.initializing;
      if (!this.#active(session) || !session.ready || !session.client.isOpen()) return false;
      return action();
    }).catch(() => {
      if (this.#active(session)) this.logger.warn?.('CDP 页面操作未完成，将在导航或发现时重试');
      return false;
    }).then((result) => {
      const synced = result != null && result !== false;
      const current = this.#sessions.get(session.target.id);
      if (markDirtyOnFailure && !synced && (!current || current === session)) {
        session.needsSync = true;
        this.#dirtyTargets.add(session.target.id);
      }
      return synced;
    });
    session.work = work;
    return work;
  }

  #rescan(session) {
    if (!this.#active(session)) return;
    session.rescanRequested = true;
    if (session.rescanPending) return;
    session.rescanPending = true;
    void this.#operate(session, async () => {
      session.rescanRequested = false;
      const top = this.#topContext(session);
      if (!top) return false;
      if (session.needsSync || session.hydratedContext !== top) return this.#hydrate(session);
      if (!await this.#verifyHost(session, top)) return false;
      return this.#evaluate(session, this.registry.buildRescanDispatch(), top);
    }).finally(() => {
      session.rescanPending = false;
      if (session.rescanRequested) this.#rescan(session);
    });
  }

  #receiveBridge(session, { name, payload, executionContextId }) {
    const top = this.#topContext(session);
    if (!this.#current(session) || name !== bindingName
      || !top || top !== session.bridgeContext || executionContextId !== top.id
      || typeof payload !== 'string' || payload.length > 16384) return;
    let job;
    try {
      const message = JSON.parse(payload);
      if (session.detaching && message?.type !== 'save') return;
      job = Promise.resolve(this.registry.handleBridgeMessage(message, { targetId: session.target.id }));
    } catch (error) {
      if (!(error instanceof SyntaxError)) this.logger.warn?.('CDP 桥接消息处理失败');
      return;
    }
    const tracked = job.catch(() => { this.logger.warn?.('CDP 桥接消息处理失败'); })
      .finally(() => { this.#bridgeWrites.delete(tracked); });
    this.#bridgeWrites.set(tracked, session);
  }

  #detach(session) {
    if (!this.#current(session)) return;
    if (session.detaching) return session.detached;
    session.detaching = true;
    session.detached = this.#finishDetach(session);
    return session.detached;
  }

  async #finishDetach(session) {
    if (session.bridgeContext && session.client.isOpen()) {
      await this.#evaluate(session, session.needsSync ? disposePageForSync : disposePage, session.bridgeContext, 1500)
        .catch(() => {});
    }
    // dispose 的 Runtime.evaluate 返回前，桥接会补报已有快照。
    await this.#drainBridgeWrites(session);
    this.#sessions.delete(session.target.id);
    this.registry.notifyTargetDisconnected?.(session.target.id);
    session.client.close();
  }

  async #drainBridgeWrites(session) {
    for (;;) {
      const writes = [...this.#bridgeWrites].filter(([, owner]) => owner === session).map(([job]) => job);
      if (!writes.length) break;
      await Promise.allSettled(writes);
    }
  }

  async #broadcast(expression) {
    const sessions = [...this.#sessions.values()];
    const results = await Promise.all(sessions.map((session) => this.#operate(session, async () => {
      const top = this.#topContext(session);
      if (!top) return false;
      if (session.hydratedContext !== top && !await this.#hydrate(session)) return false;
      if (!this.#active(session)) return false;
      const result = await this.#evaluate(session, expression, top);
      return this.#active(session) ? result : false;
    })));
    return syncSummary(sessions.length, sessions.filter((_, index) => !results[index]).map(({ target }) => target.id));
  }

  sendCommand(targetId, moduleId, command, payload) {
    const session = this.#sessions.get(targetId);
    if (!session || session.detaching) return Promise.resolve(false);
    const expression = this.registry.buildDispatch(moduleId, command, payload);
    // 增量推送失败不置脏整页 needsSync，避免牵连其他模块触发重挂，由调用方按返回值决定是否重试。
    return this.#operate(session, async () => {
      const top = this.#topContext(session);
      if (!top || session.hydratedContext !== top || !this.#active(session)) return false;
      const result = await this.#evaluate(session, expression, top);
      return this.#active(session) ? result : false;
    }, { markDirtyOnFailure: false });
  }

  broadcastConfig(config) {
    this.registry.notifyConfig?.(config);
    return this.#broadcast(this.registry.buildConfigDispatch(config));
  }
  broadcastCommand(moduleId, command, payload) { return this.#broadcast(this.registry.buildDispatch(moduleId, command, payload)); }

  getStatus() {
    const connectedTargets = [...this.#sessions.values()].filter((session) => this.#mounted(session))
      .map(({ target }) => ({ id: target.id, url: target.url }));
    return { running: this.#lifecycle !== null, ...this.#lastDiscovery, connectedTargets };
  }
}
