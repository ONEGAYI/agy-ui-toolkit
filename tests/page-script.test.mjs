import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScrollKeeperScript } from '../src/modules/scroll-keeper/page-script.mjs';
import { normalizeScrollPosition } from '../src/modules/scroll-keeper/record.mjs';
import { createPage } from './fixtures/page-dom.mjs';
import { position } from './fixtures/temp.mjs';

function mount(page, initialPositions = {}, config = {}) {
  return page.evaluate(buildScrollKeeperScript({ config, initialPositions }));
}

test('幂等挂载只绑定实际内层 viewport，dispose 释放全部观察器、事件与计时器', () => {
  const page = createPage();
  const { viewport, decoy } = page.addPanel('a', { decoy: true });
  mount(page, { a: position('a') });
  const previous = page.window.__agyUiToolkit;
  mount(page, { a: position('a') });
  assert.notEqual(page.window.__agyUiToolkit, previous);
  assert.equal(viewport.count('scroll'), 1);
  assert.equal(decoy.count('scroll'), 0);
  assert.equal(page.window.navigation.count('currententrychange'), 1);
  viewport.nativeScroll(300);
  page.window.__agyUiToolkit.dispose();
  assert.equal(viewport.count('scroll'), 0);
  assert.equal(page.window.navigation.count('currententrychange'), 0);
  assert.equal(page.window.count('wheel'), 0);
  assert.equal(page.observers.size, 0);
  assert.equal(page.clock.jobs.size, 0);
});

test('没有 AGY DOM 或处于子 frame 时不激活页面模块', () => {
  const page = createPage({ host: false });
  assert.equal(mount(page, { a: position('a') }), false);
  assert.equal(page.window.__agyUiToolkit, undefined);
  assert.equal(page.observers.size, 0);
  page.addHost();
  page.window.top = {};
  assert.equal(mount(page), false);
  assert.equal(page.window.__agyUiToolkit, undefined);
});

test('自包含挂载不暴露启动器或待机分发，留在页面的同名函数也不会被调用', (t) => {
  const page = createPage();
  assert.equal(mount(page), true);
  const active = page.window.__agyUiToolkit;
  for (const name of ['__agyUiToolkitBoot', '__agyUiToolkitCancelPending', '__agyUiToolkitDispatchPending']) {
    assert.equal(page.window[name], undefined);
  }
  page.window.__agyUiToolkitBoot = t.mock.fn(() => true);
  page.window.location.hostname = 'outside.test';
  assert.equal(mount(page), false);
  assert.equal(page.window.__agyUiToolkit, active);
  page.window.location.hostname = 'localhost';
  assert.equal(mount(page), true);
  assert.notEqual(page.window.__agyUiToolkit, active);
  assert.equal(page.window.__agyUiToolkitBoot.mock.callCount(), 0);
});

test('恢复窗口内对抗原生反复滚底与高度重排，收敛后不保存程序化滚动', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  mount(page, { a: position('a') });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 432);
  for (let attempt = 0; attempt < 3; attempt++) {
    page.clock.advance(100);
    if (attempt === 1) {
      viewport.scrollHeight += 150;
      viewport.setSteps([[42, 570], [43, 670]]);
    }
    viewport.nativeScroll(viewport.scrollHeight - viewport.clientHeight);
    viewport.resizeContent();
    page.clock.advance(32);
    assert.equal(viewport.scrollTop, attempt === 0 ? 432 : 582);
  }
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.ok(viewport.calls.every((call) => call.behavior === 'instant'));
  assert.deepEqual(page.messages, []);
});

test('仿真 DOM：同步派发保留原始 Event 及其原型属性，window 与全局共用构造器', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  const event = page.evaluate("new Event('scroll')");
  let received;
  viewport.addEventListener('scroll', (value) => { received = value; });
  assert.equal(viewport.dispatchEvent(event), true);
  assert.equal(received, event);
  assert.equal(received.isTrusted, false);
  assert.equal(page.window.Event, page.evaluate('Event'));
});

test('仿真 DOM：位置未变不排队，原生滚动取消待发事件，后续程序化滚动仍可合并', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true });
  const events = [];
  viewport.addEventListener('scroll', () => events.push(viewport.scrollTop));
  viewport.scrollTo({ top: viewport.scrollHeight }); // 截断后仍在底部
  page.clock.advance(16);
  viewport.scrollTo({ top: 400 });
  viewport.nativeScroll(500);
  page.clock.advance(16);
  viewport.scrollTo({ top: 600 });
  viewport.scrollTo({ top: 700 });
  page.clock.advance(16);
  assert.deepEqual(events, [500, 700]);
});

// 只模拟 AGY 2.39.0 在没有近期视口输入时的跟底逻辑，原生 scroll 由下一帧派发。
function simulateAutoScroll(page, viewport) {
  const state = { isFollowing: true, pulls: 0 };
  let lastScrollTop = viewport.scrollTop;
  let lastMaxScrollTop = viewport.scrollHeight - viewport.clientHeight;
  let lastClientWidth = viewport.clientWidth;
  function followBottom() {
    if (!state.isFollowing) return;
    state.pulls++;
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
    lastScrollTop = viewport.scrollTop;
  }
  const ResizeObserver = page.evaluate('ResizeObserver');
  const observer = new ResizeObserver(followBottom);
  observer.observe(viewport);
  observer.observe(viewport.firstElementChild);
  viewport.addEventListener('scroll', () => {
    const max = viewport.scrollHeight - viewport.clientHeight;
    const delta = viewport.scrollTop - lastScrollTop;
    const guarded = max < lastMaxScrollTop || viewport.clientWidth !== lastClientWidth;
    lastMaxScrollTop = max;
    lastClientWidth = viewport.clientWidth;
    lastScrollTop = viewport.scrollTop;
    if (delta >= 0) return;
    if (guarded) followBottom();
    else state.isFollowing = false;
  });
  return state;
}

function advanceWithReflow(page, viewport) {
  // 每帧在 rAF 后增加底部间距，跨过整个 1500ms 恢复窗口。
  for (let frame = 0; frame < 100; frame++) {
    page.clock.advance(16);
    viewport.scrollHeight++;
    viewport.resizeContent();
  }
}

test('AGY 2.39.0：首帧在 ResizeObserver 前解除跟底，持续重排也只跳一次', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true });
  const host = simulateAutoScroll(page, viewport);
  const saved = position('a');
  mount(page, { a: saved });
  advanceWithReflow(page, viewport);
  const snapshot = page.command('snapshot');
  assert.deepEqual({
    ...host, jumps: viewport.calls.length - host.pulls, top: viewport.scrollTop,
    atBottom: viewport.scrollTop === viewport.scrollHeight - viewport.clientHeight,
    reason: snapshot.panels[0].lastRestoreReason,
  }, { isFollowing: false, pulls: 0, jumps: 1, top: 432, atBottom: false, reason: 'settled' });
  assert.equal(snapshot.positions.a.scrollTop, saved.scrollTop);
  assert.deepEqual(page.messages, []);
});

for (const change of ['内容收缩', '视口改宽']) {
  test(`AGY 2.39.0：${change}触发 na 弹回，刷新基线后同帧重试一次即解除跟底`, () => {
    const page = createPage();
    const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 1500 });
    const host = simulateAutoScroll(page, viewport);
    if (change === '内容收缩') viewport.scrollHeight -= 100;
    else viewport.clientWidth -= 100;
    mount(page, { a: position('a') });
    page.clock.advance(16);
    assert.deepEqual(viewport.calls.map(({ top }) => top), [432, viewport.scrollHeight, 432]);
    assert.deepEqual(host, { isFollowing: false, pulls: 1 });
    viewport.resizeContent();
    page.clock.advance(500);
    assert.equal(viewport.scrollTop, 432);
    assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');
    assert.deepEqual(page.messages, []);
  });
}

test('AGY 2.39.0：测量锚点时内容收缩，只跳一次到最新上限，不把截断当作反拉', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 0 });
  const getRect = viewport.getBoundingClientRect;
  viewport.getBoundingClientRect = () => {
    // 读取滚动快照后布局收缩，原目标 432px 已超出新的上限 750 - 350 = 400px。
    viewport.scrollHeight = 750;
    return getRect();
  };
  mount(page, { a: position('a') });
  page.clock.advance(16);
  assert.deepEqual(viewport.calls, [{ top: 400, behavior: 'instant' }]);
  assert.equal(viewport.scrollTop, 400);
  assert.deepEqual(page.messages, []);
});

test('AGY 2.39.0：外部监听器始终反拉时，单次 jump 最多同步重试一次', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true });
  viewport.addEventListener('scroll', () => {
    assert.ok(viewport.calls.length <= 2, '不应在同帧循环重试');
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
  });
  mount(page, { a: position('a') });
  page.clock.advance(16);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [432, 432]);
  assert.equal(viewport.scrollTop, 1750);
  assert.deepEqual(page.messages, []);
});

test('AGY 2.39.0：从顶部恢复先越过目标 4px 再回跳，解除跟底后的校正不再微跳', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 0 });
  const host = simulateAutoScroll(page, viewport);
  mount(page, { a: position('a') });
  page.clock.advance(16);
  assert.deepEqual(viewport.calls, [{ top: 436, behavior: 'instant' }, { top: 432, behavior: 'instant' }]);
  assert.equal(host.isFollowing, false);
  viewport.resizeContent();
  assert.equal(host.pulls, 0);
  assert.equal(viewport.scrollTop, 432);

  viewport.setSteps([[42, 600]]);
  page.clock.advance(500);
  assert.deepEqual(viewport.calls.slice(2), [{ top: 612, behavior: 'instant' }]);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');
  assert.deepEqual(page.messages, []);
});

test('AGY 2.39.0：翻页 lifting 只离开顶部哨兵一帧，不额外微跳', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 0, steps: [[60, 100]] });
  const events = [];
  viewport.addEventListener('scroll', () => events.push(viewport.scrollTop));
  mount(page, { a: position('a') });
  page.clock.advance(16);
  assert.deepEqual(events, [350]);
  page.clock.advance(16);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [350, 0]);
  assert.equal(page.command('snapshot').panels[0].phase, 'history');
  assert.deepEqual(page.messages, []);
});

test('AGY 2.39.0：lifting 后下一帧目标已出现，向下恢复仍微跳解除跟底', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 0, steps: [[60, 100]] });
  const host = simulateAutoScroll(page, viewport);
  mount(page, { a: position('a') });
  page.clock.advance(16);
  assert.equal(viewport.scrollTop, 350);
  assert.equal(host.isFollowing, true);

  // 直接从离开哨兵转入定位，不经过 jump(0)。
  viewport.setSteps([[42, 420], [60, 600]]);
  advanceWithReflow(page, viewport);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [350, 436, 432]);
  assert.deepEqual(host, { isFollowing: false, pulls: 0 });
  assert.equal(viewport.scrollTop, 432);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');
  assert.deepEqual(page.messages, []);
});

test('AGY 2.39.0：resize 同步通知但不微跳，反拉后留到下一帧校正', () => {
  const { page, viewport } = mountAnchoredPanel(432, { asyncScroll: true });
  const rebound = () => {
    viewport.removeEventListener('scroll', rebound);
    viewport.scrollTop = 432;
  };
  viewport.addEventListener('scroll', rebound);
  viewport.resizeViewport(550, { steps: [[42, 700]] });
  page.clock.advance(16);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [712]);
  assert.equal(viewport.scrollTop, 432);
  page.clock.advance(500);
  assert.equal(viewport.scrollTop, 712);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [712, 712]);
  assert.deepEqual(page.messages, []);
});

test('AGY 2.39.0：目标距底不足 4px 不越界，增高后仍能微跳解除跟底', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 0, scrollHeight: 785 });
  const host = simulateAutoScroll(page, viewport);
  const events = [];
  viewport.addEventListener('scroll', () => events.push(viewport.scrollTop));
  mount(page, { a: position('a') });
  page.clock.advance(16);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [432]);
  assert.deepEqual(events, [432]);
  assert.equal(host.isFollowing, true);

  viewport.scrollHeight = 2100;
  viewport.setSteps([[42, 520]]);
  page.clock.advance(16);
  assert.deepEqual(viewport.calls.map(({ top }) => top), [432, 536, 532]);
  assert.equal(host.isFollowing, false);
  viewport.resizeContent();
  page.clock.advance(500);
  assert.equal(host.pulls, 0);
  assert.equal(viewport.scrollTop, 532);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');
  assert.deepEqual(page.messages, []);
});

for (const missing of ['Event', 'dispatchEvent']) {
  test(`AGY 2.39.0：缺少 ${missing} 时跳过微跳和同步通知，单跳收敛`, () => {
    const page = createPage();
    const { viewport } = page.addPanel('a', { asyncScroll: true, scrollTop: 0 });
    const events = [];
    viewport.addEventListener('scroll', () => events.push(viewport.scrollTop));
    if (missing === 'Event') page.evaluate('delete globalThis.Event; delete window.Event');
    else viewport.dispatchEvent = undefined;
    mount(page, { a: position('a') });
    page.clock.advance(16);
    assert.deepEqual(events, []);
    assert.equal(viewport.scrollTop, 432);
    page.clock.advance(500);
    assert.deepEqual(viewport.calls, [{ top: 432, behavior: 'instant' }]);
    assert.deepEqual(events, [432]);
    assert.equal(viewport.scrollTop, 432);
    assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');
    assert.deepEqual(page.messages, []);
  });
}

test('锚点距底 58px 时超过 settleMs 仍拦住异步跟底，用户滚轮后才恢复保存', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { scrollHeight: 960, steps: [[42, 540]] });
  const saved = position('a');
  mount(page, { a: saved });
  page.clock.advance(450);
  assert.equal(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop, 58);
  viewport.scrollHeight += 300;
  viewport.nativeScroll(910);
  viewport.resizeContent();
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 552);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');

  viewport.nativeScroll(910);
  page.window.emit('beforeunload');
  assert.deepEqual(page.messages, []);
  assert.equal(page.command('snapshot').positions.a.isAtBottom, false);
  page.clock.advance(1);
  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(700);
  assert.equal(page.messages.at(-1).payload.scrollTop, 700);
  assert.equal(page.messages.at(-1).payload.isAtBottom, false);
});

test('锚点直到恢复超时仍在贴底区间，后续原生滚动不覆盖历史记录', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { scrollHeight: 960, steps: [[42, 540]] });
  mount(page, { a: position('a') });
  page.clock.advance(1600);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'timeout');
  viewport.nativeScroll(610);
  page.window.__agyUiToolkit.dispose();
  assert.deepEqual(page.messages, []);
});

test('等待初始异步渲染，不让瞬时零溢出或 hidden 覆盖旧记录', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { scrollHeight: 350, scrollTop: 0, steps: [], wrap: false });
  mount(page, { a: position('a') });
  page.clock.advance(100);
  page.document.visibilityState = 'hidden';
  page.document.emit('visibilitychange');
  assert.equal(viewport.calls.length, 0);
  assert.equal(page.messages.length, 0);
  viewport.scrollHeight = 2100;
  viewport.setSteps([[42, 420]]);
  viewport.nativeScroll(1750);
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 432);
});

for (const duringHistory of [false, true]) {
  test(`${duringHistory ? '翻页后失去溢出' : '初始无溢出'}直至过期，后续跟底不覆盖记录，滚轮后才保存`, () => {
    const page = createPage();
    const { viewport } = page.addPanel('a', duringHistory ? { steps: [[60, 100]] } : { scrollHeight: 350, steps: [] });
    const saved = position('a');
    mount(page, { a: saved });
    if (duringHistory) {
      page.clock.advance(32);
      assert.equal(page.command('snapshot').panels[0].phase, 'history');
      viewport.scrollHeight = viewport.clientHeight;
      viewport.resizeContent();
    }
    page.clock.advance(duringHistory ? 6100 : 1600);
    assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'no_overflow');

    viewport.scrollHeight = 2100;
    viewport.setSteps([[42, 420]]);
    viewport.nativeScroll(1750);
    page.clock.advance(300);
    assert.deepEqual(page.messages, []);
    assert.equal(page.command('snapshot').positions.a.scrollTop, saved.scrollTop);

    page.window.emit('wheel', { target: viewport });
    viewport.nativeScroll(700);
    assert.equal(page.messages.at(-1).payload.scrollTop, 700);
  });
}

test('没有可达的恢复目标时，后续原生跟底不覆盖记录', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [] });
  mount(page, { a: position('a', { stepIndex: null, scrollTop: null }) });
  page.clock.advance(32);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'no_target');
  viewport.nativeScroll(1750);
  assert.deepEqual(page.messages, []);
});

test('贴底记录不干预原生滚动', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  mount(page, { a: position('a', { isAtBottom: true }) });
  page.clock.advance(500);
  assert.equal(viewport.scrollTop, 1750);
  assert.deepEqual(viewport.calls, []);
});

test('序列化页面脚本跳过仅露出 4px 的步骤再采样锚点', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [[41, 304], [42, 404], [43, 504]] });
  mount(page);
  viewport.nativeScroll(400);
  assert.equal(page.messages.at(-1).payload.stepIndex, 42);
  assert.equal(page.messages.at(-1).payload.offsetFromViewportTop, 4);
});

test('采集跳过负 data-step-index，保留可写盘的正常锚点', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [[-1, 390], [0, 420]] });
  mount(page);
  viewport.nativeScroll(400);
  const { payload } = page.messages.at(-1);
  assert.equal(payload.stepIndex, 0);
  assert.equal(payload.offsetFromViewportTop, 20);
  assert.deepEqual(normalizeScrollPosition(payload), payload);
});

test('在捕获阶段立即让权，随后允许用户自己的滚动保存', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  mount(page, { a: position('a') });
  page.clock.advance(32);
  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(300);
  viewport.resizeContent();
  page.clock.advance(600);
  assert.equal(viewport.scrollTop, 300);
  assert.equal(viewport.calls.length, 1);
  assert.equal(page.messages.at(-1).payload.scrollTop, 300);
});

test('历史页每次推进后继续探测，加载到旧锚点即恢复偏移', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [[60, 100], [61, 200]] });
  let hits = 0;
  viewport.onProgrammaticScroll = (top, previous) => {
    if (top !== 0 || previous <= 2) return;
    const hit = ++hits;
    page.clock.set(() => {
      viewport.scrollHeight += 300;
      viewport.setSteps(hit === 1 ? [[45, 80], [60, 380]] : [[30, 100], [35, 500], [60, 680]]);
      viewport.nativeScroll(300);
    }, 30);
  };
  mount(page, { a: position('a', { stepIndex: 35 }) });
  page.clock.advance(600);
  assert.equal(hits, 2);
  assert.equal(viewport.scrollTop, 512);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.deepEqual(page.messages, []);
});

test('先有溢出、迟到的步骤节点仍可触发历史翻页并定位旧锚点', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [] });
  let crossings = 0;
  viewport.onProgrammaticScroll = (top, previous) => {
    if (top !== 0 || previous <= 2) return;
    crossings++;
    page.clock.set(() => {
      viewport.scrollHeight += 300;
      viewport.setSteps([[20, 420], [60, 680], [80, 980]]);
    }, 30);
  };
  mount(page, { a: position('a', { stepIndex: 20 }) });
  page.clock.advance(450);
  assert.equal(viewport.scrollTop, 350, '步骤渲染前使用像素兜底');
  assert.equal(crossings, 0);

  viewport.setSteps([[60, 100], [70, 300], [80, 500]]);
  page.clock.advance(500);
  assert.equal(crossings, 1);
  assert.equal(viewport.scrollTop, 432, '恢复步骤 20 的原偏移');
  assert.deepEqual(page.messages, []);
});

test('两次无进展会重新越过顶部哨兵并降级，停止继续翻页', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [[65, 100]] });
  let crossings = 0;
  viewport.onProgrammaticScroll = (top, previous) => { if (top === 0 && previous > 2) crossings++; };
  mount(page, { a: position('a') }, { paginateTimeoutMs: 1000, maxPaginateSteps: 8 });
  page.clock.advance(900);
  assert.equal(crossings, 2);
  assert.equal(viewport.scrollTop, 350);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.deepEqual(page.messages, []);
});

test('一旦达到翻页次数上限，即使历史仍在推进也使用比例兜底', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { steps: [[65, 100]] });
  let hits = 0;
  viewport.onProgrammaticScroll = (top) => {
    if (top !== 0) return;
    hits++;
    page.clock.set(() => {
      viewport.scrollHeight = 2450;
      viewport.setSteps([[58, 100], [65, 500]]);
    }, 30);
  };
  mount(page, { a: position('a') }, { maxPaginateSteps: 1 });
  page.clock.advance(1000);
  assert.equal(hits, 1);
  assert.equal(viewport.scrollTop, 420);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
});

test('分屏视口各用自己的锚点，键盘让权只取消路由 focused 面板', () => {
  const page = createPage();
  const { viewport: left } = page.addPanel('a');
  const { viewport: right } = page.addPanel('b', { steps: [[45, 650]] });
  Object.assign(page.window.location, { pathname: '/c/a+b', search: '?focused=b' });
  mount(page, { a: position('a'), b: position('b', { stepIndex: 45, offsetFromViewportTop: -6 }) });
  page.clock.advance(32);
  assert.equal(left.scrollTop, 432);
  assert.equal(right.scrollTop, 656);
  page.window.emit('keydown', { target: page.document, code: 'PageDown', key: 'PageDown' });
  left.nativeScroll(1750);
  right.nativeScroll(900);
  page.clock.advance(500);
  assert.equal(left.scrollTop, 432);
  assert.equal(right.scrollTop, 900);
  assert.ok(page.messages.every((message) => message.payload.cascadeId === 'b'));
});

test('新面板在 80ms 扫描前收到滚轮，绑定后不抢回用户位置', () => {
  const page = createPage();
  mount(page, { a: position('a') });
  const { viewport } = page.addPanel('a');
  page.clock.advance(30);
  assert.equal(viewport.count('scroll'), 0);
  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(725);
  page.clock.advance(150);
  assert.equal(viewport.count('scroll'), 1);
  assert.equal(viewport.scrollTop, 725);
  assert.deepEqual(viewport.calls, []);
});

test('80ms 扫描前在 body 按 PageUp，只让路由 focused 的新面板跳过恢复', () => {
  const page = createPage();
  Object.assign(page.window.location, { pathname: '/c/a+b', search: '?focused=b' });
  mount(page, { a: position('a'), b: position('b') });
  const { viewport: left } = page.addPanel('a');
  const { viewport: right } = page.addPanel('b');
  page.clock.advance(30);
  assert.equal(right.count('scroll'), 0);
  page.window.emit('keydown', { target: page.document.body, code: 'PageUp', key: 'PageUp' });
  right.nativeScroll(725);
  page.clock.advance(150);
  assert.equal(right.count('scroll'), 1);
  assert.equal(right.scrollTop, 725);
  assert.deepEqual(right.calls, []);
  assert.equal(left.scrollTop, 432);
});

test('侧栏滚轮、触控和点击不取消任何分屏会话的恢复', () => {
  const page = createPage();
  const { viewport: left } = page.addPanel('a');
  const { viewport: right } = page.addPanel('b', { steps: [[42, 650]] });
  const sidebar = page.addSidebar();
  mount(page, { a: position('a'), b: position('b') });
  for (const type of ['wheel', 'pointerdown', 'touchstart']) {
    page.window.emit(type, { target: sidebar });
  }
  page.clock.advance(32);
  assert.equal(left.scrollTop, 432);
  assert.equal(right.scrollTop, 662);
});

test('快速切换时页内缓存保留最近一次滚动，并在卸载前送出还未节流的记录', () => {
  const page = createPage();
  const { panel, viewport } = page.addPanel('a');
  mount(page);
  viewport.nativeScroll(440);
  page.clock.advance(10);
  viewport.nativeScroll(470);
  assert.equal(page.messages.length, 1);
  page.removePanel(panel);
  const { viewport: replacement } = page.addPanel('a');
  page.window.navigation.emit('currententrychange');
  page.clock.advance(150);
  assert.equal(replacement.scrollTop, 470);
  assert.equal(page.messages.at(-1).payload.scrollTop, 470);
});

test('dispose 补发节流快照时不重新采集布局变化，保留采集时间', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  mount(page);
  page.evaluate('Date.now = () => 1000');
  viewport.nativeScroll(500);
  page.clock.advance(20);
  page.evaluate('Date.now = () => 1020');
  viewport.nativeScroll(720);
  viewport.scrollHeight = 2200; // 布局变化，但没有新的滚动事件。
  page.evaluate('Date.now = () => 1100');
  page.window.__agyUiToolkit.dispose();
  assert.equal(page.messages.at(-1).payload.scrollTop, 720);
  assert.equal(page.messages.at(-1).payload.scrollHeight, 2100);
  assert.equal(page.messages.at(-1).payload.updatedAt, 1020);
});

test('清空可取消活动恢复并清理防抖记录，关闭模块会解绑视口', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  mount(page, { a: position('a') });
  page.command('clear', { cascadeId: 'a' });
  page.clock.advance(100);
  assert.deepEqual(viewport.calls, []);
  page.window.emit('beforeunload');
  assert.deepEqual(page.messages, []);
  assert.equal(Object.keys(page.command('snapshot').positions).length, 0);
  page.command('configure', { enabled: false });
  assert.equal(viewport.count('scroll'), 0);
});

test('清盘补同步后隐藏页面不采样静止视口，用户滚动后隐藏会补发节流位置', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a');
  mount(page);
  viewport.nativeScroll(500);
  page.command('clear', { all: true });
  page.window.__agyUiToolkit.dispose(false);
  mount(page);
  page.messages.length = 0;

  page.document.visibilityState = 'hidden';
  page.document.emit('visibilitychange');
  assert.deepEqual(page.messages, []);
  assert.equal(page.command('snapshot').positions.a, undefined);
  page.document.visibilityState = 'visible';
  page.document.emit('visibilitychange');

  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(650);
  page.clock.advance(20);
  viewport.nativeScroll(720);
  assert.deepEqual(page.messages.map(({ payload }) => payload.scrollTop), [650]);
  page.document.visibilityState = 'hidden';
  page.document.emit('visibilitychange');
  assert.deepEqual(page.messages.map(({ payload }) => payload.scrollTop), [650, 720]);
});

function mountAnchoredPanel(scrollTop = 432, panelOptions = {}, config = {}) {
  const page = createPage();
  const added = page.addPanel('a', { clientWidth: 1000, ...panelOptions });
  mount(page, {}, config);
  page.window.emit('wheel', { target: added.viewport });
  added.viewport.nativeScroll(scrollTop);
  page.clock.advance(300);
  page.messages.length = 0;
  return { page, ...added };
}

test('稳态阅读中打开与关闭侧栏改变主窗宽度时保持锚点不漂移，且不误写盘', () => {
  const { page, viewport } = mountAnchoredPanel();
  assert.equal(page.command('snapshot').positions.a.stepIndex, 42);
  assert.equal(page.command('snapshot').positions.a.offsetFromViewportTop, -12);

  // 打开侧栏使主窗变窄，内容增高且 scrollTop 停留在旧像素 432（相对步骤 42 上移）。
  viewport.resizeViewport(550, { scrollHeight: 2900, steps: [[30, 420, 140], [42, 700, 140], [43, 840, 140]] });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 712);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.deepEqual(page.messages, []);

  // 随后关闭侧栏恢复宽屏，仍应回对步骤 42。
  viewport.resizeViewport(1000, { scrollHeight: 2100, steps: [[42, 420], [43, 520]] });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 432);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.deepEqual(page.messages, []);
});

test('主窗变窄或变宽触发重排 scroll 时不以漂移位置覆盖原锚点，仍拉回原锚点', () => {
  const { page, viewport } = mountAnchoredPanel();

  // 模拟 ResizeObserver 之前布局先触发一次 scroll（此时步骤 42 已下移，旧 scrollTop 落在步骤 30）。
  viewport.clientWidth = 550;
  viewport.scrollHeight = 2900;
  viewport.setSteps([[30, 420, 140], [42, 700, 140]]);
  viewport.nativeScroll(432);
  assert.equal(page.command('snapshot').positions.a.stepIndex, 42);
  assert.deepEqual(page.messages, []);

  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 712);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').positions.a.stepIndex, 42);
  assert.deepEqual(page.messages, []);
});

test('持续动画或拖拽分隔条跨越 1500ms 变窄时全程保锚，停止变化后收敛', () => {
  const { page, viewport } = mountAnchoredPanel();

  // 每步间隔 160ms（< settleMs 350ms），共 11 步跨越 1760ms（> restoreWindowMs 1500ms），持续触发 onWidthChange 续期。
  for (let step = 1; step <= 11; step++) {
    page.clock.advance(160);
    const width = 1000 - step * 40;
    const offset = 420 + step * 35;
    viewport.resizeViewport(width, { scrollHeight: 2100 + step * 80, steps: [[42, offset, 140]] });
    page.clock.advance(32);
    assert.equal(viewport.scrollTop, offset + 12);
    assert.equal(page.command('snapshot').panels[0].phase, 'settling');
  }
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.deepEqual(page.messages, []);
});

test('恢复收敛后未滚轮直接打开侧栏仍可保锚，且维持防覆盖状态', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { clientWidth: 1000 });
  mount(page, { a: position('a') });
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');

  viewport.resizeViewport(550, { scrollHeight: 2900, steps: [[42, 700, 140]] });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 712);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');

  // 尚未有用户输入时，原生跟底不能覆盖原锚点。
  viewport.nativeScroll(2550);
  assert.equal(page.command('snapshot').positions.a.stepIndex, 42);
  assert.deepEqual(page.messages, []);
});

test('点击会话内卡片打开侧栏后仍保锚，重排期间用户滚轮则立即让权并保存新位置', () => {
  const { page, panel, viewport } = mountAnchoredPanel();

  // 在会话内点击卡片打开侧栏，随后视口变窄。
  page.window.emit('pointerdown', { target: panel });
  page.clock.advance(50);
  viewport.resizeViewport(550, { scrollHeight: 2900, steps: [[42, 700, 140], [44, 920, 140]] });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 712);

  // 重排护航期间用户主动滚轮到步骤 44，应立刻让权并保存新锚点。
  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(930);
  page.clock.advance(500);
  assert.equal(viewport.scrollTop, 930);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');
  assert.equal(page.messages.at(-1).payload.stepIndex, 44);
  assert.equal(page.messages.at(-1).payload.scrollTop, 930);
});

test('贴底会话（含重排先发 scroll）、纯高度增高、小幅抖动与折叠状态均不误触或覆盖', () => {
  const page = createPage();
  const { viewport } = page.addPanel('a', { clientWidth: 1000 });
  mount(page, { a: position('a', { isAtBottom: true }) });
  page.clock.advance(500);
  // 贴底会话变窄时即使 ResizeObserver 前先触发了停在旧 scrollTop 的 scroll，也不能覆盖贴底记录或触发回拉。
  viewport.clientWidth = 550;
  viewport.scrollHeight = 2900;
  viewport.setSteps([[30, 420, 140], [42, 700, 140]]);
  viewport.nativeScroll(1750);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').positions.a.isAtBottom, true);
  assert.deepEqual(page.messages, []);
  assert.deepEqual(viewport.calls, []);

  // 切换到非贴底锚点并验证纯高度增长、<2px 抖动、1px 累计步进与折叠边界。
  viewport.setSteps([[42, 420, 140], [43, 560, 140]]);
  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(432);
  page.clock.advance(300);
  viewport.calls.length = 0;

  viewport.scrollHeight += 300;
  viewport.resizeContent();
  page.clock.advance(500);
  assert.deepEqual(viewport.calls, []);

  // <2px 抖动忽略；连续 1px 步进累计达到 2px 时触发保锚。
  viewport.resizeViewport(551, { scrollHeight: 3200, steps: [[42, 460, 140]] });
  page.clock.advance(500);
  assert.deepEqual(viewport.calls, []);
  viewport.resizeViewport(552, { scrollHeight: 3200, steps: [[42, 460, 140]] });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 472);
  page.clock.advance(500);
  viewport.calls.length = 0;

  // 零宽（即使 getBoundingClientRect 带边框宽度）和过小高度折叠均忽略。
  viewport.getBoundingClientRect = () => ({ top: viewport.top, bottom: viewport.top + viewport.clientHeight, width: 16 });
  viewport.resizeViewport(0, { clientHeight: 350, steps: [[42, 900, 140]] });
  page.clock.advance(500);
  viewport.resizeViewport(400, { clientHeight: 40, steps: [[42, 900, 140]] });
  page.clock.advance(500);
  assert.deepEqual(viewport.calls, []);
});

test('主窗变窄时若目标步骤未挂载，不触发滚顶翻页而改用比例兜底', () => {
  const { page, viewport } = mountAnchoredPanel(350);
  const ratio = page.command('snapshot').positions.a.scrollRatio;
  viewport.calls.length = 0;

  viewport.resizeViewport(550, { scrollHeight: 2900, steps: [[60, 100, 140]] });
  page.clock.advance(500);
  assert.ok(viewport.calls.every((call) => call.top !== 0));
  assert.equal(viewport.scrollTop, ratio * (2900 - 350));
});

test('小幅溢出变宽暂消溢出后护航窗口内不覆写原锚点，再次变窄仍可拉回', () => {
  const { page, viewport } = mountAnchoredPanel(5, { scrollHeight: 365, clientHeight: 350, steps: [[42, 0, 100]] },
    { bottomThresholdPx: 5 });
  // 变宽后暂消溢出并触发 scrollTop = 0 的浏览器 scroll，护航期间不应覆盖原有 step 42。
  viewport.resizeViewport(1200, { scrollHeight: 350, steps: [[42, 0, 80]] });
  viewport.nativeScroll(0);
  page.clock.advance(32);
  assert.equal(page.command('snapshot').positions.a.stepIndex, 42);
  assert.deepEqual(page.messages, []);

  // 窗口再次变窄恢复溢出后，仍能回到步骤 42。
  viewport.resizeViewport(800, { scrollHeight: 500, steps: [[30, 0, 120], [42, 120, 100]] });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 125);
});

function buildWrappedLongStep(step, { viewport, offset, makeEl, createTextNode }) {
  const para1Height = () => (viewport.clientWidth <= 600 ? 1120 : 560);
  const charsPerLine = () => (viewport.clientWidth <= 600 ? 25 : 50);
  const lineHeight = 20;
  const textContent = 'A'.repeat(1000);

  const sticky = makeEl('div');
  sticky.style.position = 'sticky';
  sticky.getBoundingClientRect = () => ({ top: viewport.top, bottom: viewport.top + 32, width: viewport.clientWidth, height: 32 });

  const para1 = makeEl('p', {}, { tagName: 'P' });
  para1.getBoundingClientRect = () => {
    const top = viewport.top + offset + 40 - viewport.scrollTop;
    const height = para1Height();
    return { top, bottom: top + height, width: viewport.clientWidth, height };
  };
  const para1Text = createTextNode('P'.repeat(400), (start, end) => {
    const top = viewport.top + offset + 40 - viewport.scrollTop;
    const height = para1Height();
    return start >= end ? { top: 0, bottom: 0, width: 0, height: 0 }
      : { top, bottom: top + height, width: viewport.clientWidth, height };
  });
  para1.append(para1Text);

  const para2 = makeEl('p', {}, { tagName: 'P' });
  const para2Top = () => viewport.top + offset + 40 + para1Height() - viewport.scrollTop;
  para2.getBoundingClientRect = () => {
    const top = para2Top();
    const lines = Math.ceil(textContent.length / charsPerLine());
    const height = lines * lineHeight;
    return { top, bottom: top + height, width: viewport.clientWidth, height };
  };
  const para2Text = createTextNode(textContent, (start, end) => {
    if (start >= end) return { top: 0, bottom: 0, width: 0, height: 0 };
    const perLine = charsPerLine();
    const firstLine = Math.floor(start / perLine);
    const lastLine = Math.floor((end - 1) / perLine);
    const baseTop = para2Top();
    const top = baseTop + firstLine * lineHeight;
    const bottom = baseTop + (lastLine + 1) * lineHeight;
    return { top, bottom, width: viewport.clientWidth, height: bottom - top };
  });
  para2.append(para2Text);
  step.append(sticky, para1, para2);
}

test('长步骤中段阅读时打开侧栏，视窗可见第一行钉死原字符偏移而非步骤顶部', () => {
  const { page, viewport } = mountAnchoredPanel(1004, {
    clientWidth: 1000, scrollHeight: 2500,
    steps: [[42, 200, 2000, buildWrappedLongStep]],
  });

  // 宽度缩窄到 550：步骤 42 顶部仍在 200，但 para1 从 560 增高到 1120，且 para2 前 500 字从 200 增高到 400。
  // 原先位于 y=1000（viewportTop - 4px）的 char 500 现被推到 y=1760，scrollTop 应精确定位到 1764。
  viewport.resizeViewport(550, { scrollHeight: 4100 });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 1764);
  page.clock.advance(500);
  assert.equal(page.command('snapshot').panels[0].phase, 'idle');

  // 关闭侧栏恢复宽屏，char 500 回到 y=1000，scrollTop 应准确回归 1004。
  viewport.resizeViewport(1000, { scrollHeight: 2500 });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 1004);
});

test('恢复收敛后未手动滚动但外部点击打开侧栏时，依然钉死当前可见第一行且不误写盘', () => {
  const page = createPage();
  const sidebarBtn = page.addSidebar();
  const { viewport } = page.addPanel('a', {
    clientWidth: 1000, scrollHeight: 2500,
    steps: [[42, 200, 2000, buildWrappedLongStep]],
  });
  mount(page, { a: position('a', { stepIndex: 42, offsetFromViewportTop: -804, scrollTop: 1004, scrollHeight: 2500 }) });
  page.clock.advance(500);
  assert.equal(viewport.scrollTop, 1004);
  assert.equal(page.command('snapshot').panels[0].lastRestoreReason, 'settled');

  // 即使期间发生了被 awaitingUserScroll 拦住的原生漂移跟底，外部点击也不得用漂移后的底部行覆盖原行锚点。
  viewport.nativeScroll(2150);
  page.window.emit('pointerdown', { target: sidebarBtn });
  viewport.resizeViewport(550, { scrollHeight: 4100 });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 1764);
  assert.deepEqual(page.messages, []);
});

test('跳过注释、fixed、隐藏节点与 display:contents 包装，且 0x0 隐藏锚点回退到步骤兜底', () => {
  const page = createPage();
  let imgVisible = true;
  let imgOffset = 700;
  const { viewport } = page.addPanel('a', {
    clientWidth: 1000, scrollHeight: 2500,
    steps: [[42, 200, 2000, (step, { viewport: vp, makeEl, createComment }) => {
      const comment = createComment('$');
      const fixed = makeEl('div');
      fixed.style.position = 'fixed';
      fixed.getBoundingClientRect = () => ({ top: vp.top, bottom: vp.top + 36, width: vp.clientWidth, height: 36 });
      const hidden = makeEl('div');
      hidden.style.display = 'none';
      hidden.getBoundingClientRect = () => ({ top: vp.top, bottom: vp.top + 40, width: vp.clientWidth, height: 40 });
      const invis = makeEl('div');
      invis.style.visibility = 'hidden';
      invis.getBoundingClientRect = () => ({ top: vp.top, bottom: vp.top + 40, width: vp.clientWidth, height: 40 });

      const contents = makeEl('div');
      contents.style.display = 'contents';
      contents.getBoundingClientRect = () => ({ top: 0, bottom: 0, width: 0, height: 0 });
      const img = makeEl('img', {}, { tagName: 'IMG' });
      img.getBoundingClientRect = () => (imgVisible
        ? { top: vp.top + imgOffset - vp.scrollTop, bottom: vp.top + imgOffset - vp.scrollTop + 180, width: 320, height: 180 }
        : { top: 0, bottom: 0, width: 0, height: 0 });
      contents.append(img);
      step.append(comment, fixed, hidden, invis, contents);
    }]],
  });
  mount(page);
  page.window.emit('wheel', { target: viewport });
  viewport.nativeScroll(710);
  page.clock.advance(300);
  page.messages.length = 0;

  // 先验证正常跳过滤镜并按 display:contents 内的 IMG 钉死。
  imgOffset = 1000;
  viewport.resizeViewport(550, { scrollHeight: 3100 });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 1010);
  page.clock.advance(500);

  // 若先前锚定的 IMG 变为 display:none（0x0 矩形），应退回步骤锚点而非误跳回 top=0。
  imgVisible = false;
  viewport.resizeViewport(500, { scrollHeight: 3100 });
  page.clock.advance(32);
  assert.equal(viewport.scrollTop, 710);
});

test('清盘无记录时即使外部点击且处于非贴底位置，重排也不干预', () => {
  const { page, viewport } = mountAnchoredPanel(710);
  const sidebarBtn = page.addSidebar();
  page.command('clear', { all: true });
  viewport.calls.length = 0;
  page.window.emit('pointerdown', { target: sidebarBtn });
  viewport.resizeViewport(550, { scrollHeight: 2900, steps: [[42, 700, 140]] });
  page.clock.advance(500);
  assert.deepEqual(viewport.calls, []);
  assert.deepEqual(page.messages, []);
});
