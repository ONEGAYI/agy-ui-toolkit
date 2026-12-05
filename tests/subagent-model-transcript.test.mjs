import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { TranscriptModelResolver } from '../src/modules/subagent-model-badge/transcript.mjs';
import { testDirectory } from './fixtures/temp.mjs';

async function writeTranscript(antigravityDir, cascadeId, entries) {
  const dir = path.join(antigravityDir, 'brain', cascadeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  const content = entries.map((item) => JSON.stringify(item)).join('\n') + (entries.length ? '\n' : '');
  await writeFile(file, content, 'utf8');
  return file;
}

test('仅采集 PLANNER_RESPONSE 的真实模型，忽略非规划行与非法值，并支持增量与截断重读', async (t) => {
  const root = await testDirectory(t);
  const resolver = new TranscriptModelResolver({ antigravityDir: root });
  t.after(() => resolver.dispose());

  assert.equal(await resolver.resolve('../escape'), null);
  assert.equal(await resolver.resolve('bad/id'), null);

  const missing = await resolver.resolve('sub-missing');
  assert.equal(missing.status, 'pending');
  assert.equal(missing.rawId, null);

  // 非 PLANNER_RESPONSE 即使携带顶层 model 字段也不得污染模型结果
  const file = await writeTranscript(root, 'sub-live', [
    { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', model: 'spoofed-system-model', content: 'hi' },
    { step_index: 1, type: 'GENERIC', status: 'DONE', model: 'spoofed-tool-model', content: 'tool' },
  ]);
  assert.equal((await resolver.resolve('sub-live')).status, 'pending');

  await appendFile(file, JSON.stringify({
    step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen-tiered-high',
    content: 'secret body should never leak',
  }) + '\n', 'utf8');
  const first = await resolver.resolve('sub-live');
  assert.equal(first.status, 'ready');
  assert.equal(first.rawId, 'gemini-4-hydrogen-tiered-high');
  assert.equal(first.stepIndex, 2);
  assert.deepEqual(first.history, ['gemini-4-hydrogen-tiered-high']);
  assert.doesNotMatch(JSON.stringify(first), /secret body/);

  // 忽略损坏行与超长/带控制字符的异常 model，接受正常切模型
  await appendFile(file, '{broken json line\n'
    + JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'bad\nmodel' }) + '\n'
    + JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'x'.repeat(200) }) + '\n'
    + JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh' }) + '\n', 'utf8');
  const switched = await resolver.resolve('sub-live');
  assert.equal(switched.rawId, 'gemini-4-neon-xhigh');
  assert.equal(switched.stepIndex, 5);
  assert.deepEqual(switched.history, ['gemini-4-hydrogen-tiered-high', 'gemini-4-neon-xhigh']);
  assert.equal(switched.switched, true);

  await writeTranscript(root, 'sub-live', [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'claude-opus-5-5-high' },
  ]);
  const reset = await resolver.resolve('sub-live');
  assert.equal(reset.rawId, 'claude-opus-5-5-high');
  assert.deepEqual(reset.history, ['claude-opus-5-5-high']);
  assert.equal(reset.switched, false);
});

test('UTF-8 多字节中文跨越 64KB chunk 边界时仍准确解析最新模型，不发生字符劈裂', async (t) => {
  const root = await testDirectory(t);
  const resolver = new TranscriptModelResolver({ antigravityDir: root });
  t.after(() => resolver.dispose());

  // 精确对齐使一个 3 字节中文字符的字节横跨 65535..65537（64KB 块边界）
  const lineStart = '{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","content":"';
  const padLen = 65535 - Buffer.byteLength(lineStart, 'utf8');
  const line = lineStart + 'a'.repeat(padLen) + '中文跨块测试","model":"gemini-4-neon-high"}\n';
  const dir = path.join(root, 'brain', 'sub-utf8', '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'transcript.jsonl'), line, 'utf8');

  const info = await resolver.resolve('sub-utf8');
  assert.equal(info.status, 'ready');
  assert.equal(info.rawId, 'gemini-4-neon-high');
  assert.equal(info.stepIndex, 1);
});

test('__proto__ 作为 cascadeId 不发生原型污染，且自有属性完整保留', async (t) => {
  const root = await testDirectory(t);
  await writeTranscript(root, '__proto__', [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
  ]);
  const pushed = [];
  const resolver = new TranscriptModelResolver({
    antigravityDir: root,
    pollIntervalMs: 40,
    onUpdate: (targetId, models) => { pushed.push({ targetId, models }); return true; },
  });
  t.after(() => resolver.dispose());

  await resolver.setSubscriptions('win-1', ['__proto__']);
  assert.equal(pushed.length, 1);
  assert.equal(Object.getPrototypeOf(pushed[0].models), null);
  assert.equal(Object.hasOwn(pushed[0].models, '__proto__'), true);
  assert.equal(pushed[0].models['__proto__'].rawId, 'gemini-4-neon-high');
  assert.equal(({}).rawId, undefined);
});

test('推送瞬时失败（返回 false 或抛错）时不提前标记 delivered，下轮轮询自动重试送达', async (t) => {
  const root = await testDirectory(t);
  await writeTranscript(root, 'sub-retry', [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
  ]);
  let attempts = 0;
  const delivered = [];
  const resolver = new TranscriptModelResolver({
    antigravityDir: root,
    pollIntervalMs: 30,
    onUpdate: (targetId, models) => {
      attempts++;
      if (attempts === 1) return false;
      if (attempts === 2) throw new Error('transient');
      delivered.push({ targetId, models });
      return true;
    },
  });
  t.after(() => resolver.dispose());

  await resolver.setSubscriptions('win-1', ['sub-retry']);
  const deadline = Date.now() + 2000;
  while (delivered.length < 1 && Date.now() < deadline) await sleep(20);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].models['sub-retry'].rawId, 'gemini-4-neon-high');

  // 送达成功后再等几轮不再重复推送
  const countAfter = attempts;
  await sleep(100);
  assert.equal(attempts, countAfter);
});

test('pollIntervalMs 校验合法上下限，且配置未变时不无谓重置定时器', async (t) => {
  const root = await testDirectory(t);
  assert.throws(() => new TranscriptModelResolver({ antigravityDir: root, pollIntervalMs: 0 }), TypeError);
  assert.throws(() => new TranscriptModelResolver({ antigravityDir: root, pollIntervalMs: 2_147_483_648 }), TypeError);

  const pushed = [];
  const resolver = new TranscriptModelResolver({
    antigravityDir: root,
    pollIntervalMs: 40,
    onUpdate: (targetId, models) => { pushed.push({ targetId, models }); return true; },
  });
  t.after(() => resolver.dispose());

  await resolver.setSubscriptions('win-1', ['sub-watch']);
  assert.equal(resolver.isPolling(), true);
  // 重复传入相同配置不应崩溃或停表
  resolver.setConfig({ enabled: true, pollIntervalMs: 40 });
  assert.equal(resolver.isPolling(), true);

  const file = await writeTranscript(root, 'sub-watch', [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
  ]);
  const deadline = Date.now() + 2000;
  while (pushed.length < 2 && Date.now() < deadline) await sleep(20);
  assert.equal(pushed.at(-1).models['sub-watch'].rawId, 'gemini-4-neon-high');

  const before = pushed.length;
  await appendFile(file, JSON.stringify({
    step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh',
  }) + '\n', 'utf8');
  const deadline2 = Date.now() + 2000;
  while (pushed.length === before && Date.now() < deadline2) await sleep(20);
  assert.equal(pushed.at(-1).models['sub-watch'].rawId, 'gemini-4-neon-xhigh');

  resolver.clearSubscriptions('win-1');
  assert.equal(resolver.isPolling(), false);
});
