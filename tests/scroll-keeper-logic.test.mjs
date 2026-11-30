import test from 'node:test';
import assert from 'node:assert/strict';
import * as logic from '../src/modules/scroll-keeper/logic.mjs';
import { position } from './fixtures/temp.mjs';

const { computeIsAtBottom, computeRestoreTarget, isAnchorCandidateVisible, parseCascadeIdsFromPath,
  pickTopAnchor, shouldIgnoreSave } = logic;
const snapshot = { viewportTop: 100, scrollTop: 300, scrollHeight: 2100, clientHeight: 350,
  stepRects: [{ stepIndex: 42, top: 140, bottom: 240 }], minStepIndex: 40, autoPaginateHistory: true };

test('解析单会话、分屏和 focused，拒绝其他路由', () => {
  const a = 'e4eb642f-beb7-42cd-90d1-cc70fe1279be';
  const b = '195104ae-bb4b-4762-b1a7-14a982f1a5ea';
  assert.deepEqual(parseCascadeIdsFromPath('/c/' + a), { cascadeIds: [a], focusedId: a });
  assert.deepEqual(parseCascadeIdsFromPath('/c/' + a + '+' + b, '?focused=' + b),
    { cascadeIds: [a, b], focusedId: b });
  assert.equal(parseCascadeIdsFromPath('/c/a+b', '?focused=elsewhere').focusedId, 'a');
  assert.deepEqual(parseCascadeIdsFromPath('/settings'), { cascadeIds: [], focusedId: null });
});

test('底部阈值包含等号且零溢出视为贴底', () => {
  assert.equal(computeIsAtBottom({ scrollTop: 0, scrollHeight: 200, clientHeight: 200 }), true);
  assert.equal(computeIsAtBottom({ scrollTop: 128, scrollHeight: 400, clientHeight: 200 }), true);
  assert.equal(computeIsAtBottom({ scrollTop: 127, scrollHeight: 400, clientHeight: 200 }), false);
});

test('锚点选首个越过视口顶部 4px 的步骤，全部在上方时选末项', () => {
  const steps = [{ stepIndex: 41, top: 60, bottom: 104 }, { stepIndex: 42, top: 104, bottom: 220 }];
  assert.deepEqual(pickTopAnchor(100, steps), { stepIndex: 42, offsetFromViewportTop: 4 });
  assert.deepEqual(pickTopAnchor(250, steps), { stepIndex: 42, offsetFromViewportTop: -146 });
  assert.deepEqual(pickTopAnchor(10, steps), { stepIndex: 41, offsetFromViewportTop: 50 });
  assert.equal(pickTopAnchor(100, []), null);
});

test('共享锚点可见性谓词不包含恰好 4px 的边界', () => {
  assert.equal(typeof isAnchorCandidateVisible, 'function');
  assert.equal(isAnchorCandidateVisible({ bottom: 104 }, 100), false);
  assert.equal(isAnchorCandidateVisible({ bottom: 104.5 }, 100), true);
});

test('恢复优先跳过无记录、贴底和不可用视口，并按锚点偏移定位', () => {
  assert.deepEqual(computeRestoreTarget(null, snapshot), { action: 'skip', reason: 'no_record' });
  assert.deepEqual(computeRestoreTarget(position('a', { isAtBottom: true }), snapshot),
    { action: 'skip', reason: 'at_bottom' });
  assert.deepEqual(computeRestoreTarget(position('a'), { ...snapshot, clientHeight: 49 }),
    { action: 'skip', reason: 'invalid_viewport' });
  assert.deepEqual(computeRestoreTarget(position('a'), snapshot),
    { action: 'scroll_to_anchor', top: 352, stepIndex: 42 });
  assert.equal(computeRestoreTarget(position('a', { offsetFromViewportTop: 3000 }), snapshot).top, 0);
});

test('历史切片缺锚点时分页；不分页时按内容高度选择绝对位置、比例兜底', () => {
  const rest = { ...snapshot, minStepIndex: 50, stepRects: [] };
  assert.deepEqual(computeRestoreTarget(position('a'), rest),
    { action: 'paginate_up', targetStepIndex: 42, currentMinStepIndex: 50 });
  assert.deepEqual(computeRestoreTarget(position('a'), { ...rest, autoPaginateHistory: false }),
    { action: 'scroll_to_fallback', top: 350, mode: 'absolute' });
  assert.deepEqual(computeRestoreTarget(position('a'), {
    ...rest, autoPaginateHistory: false, scrollHeight: 850,
  }), { action: 'scroll_to_fallback', top: 100, mode: 'ratio' });
});

test('恢复、卸载和瞬时零溢出不能覆盖有效历史记录', () => {
  assert.equal(shouldIgnoreSave(snapshot, { isRestoring: true }), true);
  assert.equal(shouldIgnoreSave(snapshot, { isUnloading: true }), true);
  assert.equal(shouldIgnoreSave({ ...snapshot, clientHeight: 40 }, {}), true);
  const empty = { scrollTop: 0, scrollHeight: 350, clientHeight: 350 };
  assert.equal(shouldIgnoreSave(empty, { existing: position('a') }), true);
  assert.equal(shouldIgnoreSave(empty, {}), false);
  assert.equal(shouldIgnoreSave(snapshot, { existing: position('a') }), false);
});
