import test from 'node:test';
import assert from 'node:assert/strict';
import { formatModelInfo, parseModelId, pickBadgeMode } from '../src/modules/subagent-model-badge/format.mjs';

test('Gemini 4 元素周期表模型：正确映射原子序数、元素符号、精简名、分层标记与思考档位', () => {
  const neonHigh = parseModelId('gemini-4-neon-high');
  assert.equal(neonHigh.rawId, 'gemini-4-neon-high');
  assert.deepEqual(neonHigh.keycap, { num: '10', sym: 'Ne' });
  assert.equal(neonHigh.family, 'Gemini 4');
  assert.equal(neonHigh.displayName, 'Gemini 4 Neon');
  assert.equal(neonHigh.shortName, 'Neon');
  assert.equal(neonHigh.tiered, false);
  assert.deepEqual(neonHigh.effort, { raw: 'high', label: 'High', short: 'H', tone: 'high' });

  const neonXHigh = parseModelId('gemini-4-neon-xhigh');
  assert.deepEqual(neonXHigh.keycap, { num: '10', sym: 'Ne' });
  assert.deepEqual(neonXHigh.effort, { raw: 'xhigh', label: 'XHigh', short: 'XH', tone: 'xhigh' });

  const hydrogenTiered = parseModelId('gemini-4-hydrogen-tiered-high');
  assert.deepEqual(hydrogenTiered.keycap, { num: '1', sym: 'H' });
  assert.equal(hydrogenTiered.displayName, 'Gemini 4 Hydrogen Tiered');
  assert.equal(hydrogenTiered.shortName, 'Hydrogen*');
  assert.equal(hydrogenTiered.tiered, true);
  assert.deepEqual(hydrogenTiered.effort, { raw: 'high', label: 'High', short: 'H', tone: 'high' });

  // 兼容 -high-tiered 逆序及 -preview / -thinking 修饰后缀
  const reversedTiered = parseModelId('gemini-4-hydrogen-high-tiered');
  assert.deepEqual(reversedTiered.keycap, { num: '1', sym: 'H' });
  assert.equal(reversedTiered.tiered, true);
  assert.deepEqual(reversedTiered.effort, { raw: 'high', label: 'High', short: 'H', tone: 'high' });

  const previewNeon = parseModelId('gemini-4-neon-preview-xhigh');
  assert.deepEqual(previewNeon.keycap, { num: '10', sym: 'Ne' });
  assert.equal(previewNeon.shortName, 'Neon');
  assert.deepEqual(previewNeon.effort, { raw: 'xhigh', label: 'XHigh', short: 'XH', tone: 'xhigh' });

  const carbonMed = parseModelId('gemini-4-carbon-medium');
  assert.deepEqual(carbonMed.keycap, { num: '6', sym: 'C' });
  assert.equal(carbonMed.shortName, 'Carbon');
  assert.deepEqual(carbonMed.effort, { raw: 'medium', label: 'Med', short: 'M', tone: 'medium' });

  const argonLow = parseModelId('gemini-4-argon-low');
  assert.deepEqual(argonLow.keycap, { num: '18', sym: 'Ar' });
  assert.deepEqual(argonLow.effort, { raw: 'low', label: 'Low', short: 'L', tone: 'low' });

  const oganesson = parseModelId('gemini-4-oganesson-xhigh');
  assert.deepEqual(oganesson.keycap, { num: '118', sym: 'Og' });
  assert.equal(oganesson.shortName, 'Oganesson');
});

test('Claude 与 Orchestrator 模型：对齐图例缩写 OP / SN / HK / #0 ORCH，并剥离日期与 thinking 后缀', () => {
  const opus = parseModelId('claude-opus-5-5-high');
  assert.deepEqual(opus.keycap, { num: '', sym: 'OP' });
  assert.equal(opus.displayName, 'Claude Opus 5.5');
  assert.equal(opus.shortName, 'Opus 5.5');
  assert.deepEqual(opus.effort, { raw: 'high', label: 'High', short: 'H', tone: 'high' });

  const datedSonnet = parseModelId('claude-sonnet-4-5-20250514-medium');
  assert.deepEqual(datedSonnet.keycap, { num: '', sym: 'SN' });
  assert.equal(datedSonnet.displayName, 'Claude Sonnet 4.5');
  assert.equal(datedSonnet.shortName, 'Sonnet 4.5');
  assert.deepEqual(datedSonnet.effort, { raw: 'medium', label: 'Med', short: 'M', tone: 'medium' });

  const thinkingSonnet = parseModelId('claude-3-7-sonnet-thinking-20250219');
  assert.deepEqual(thinkingSonnet.keycap, { num: '', sym: 'SN' });
  assert.equal(thinkingSonnet.shortName, 'Sonnet 3.7');

  const haiku = parseModelId('claude-haiku-4-5');
  assert.deepEqual(haiku.keycap, { num: '', sym: 'HK' });
  assert.equal(haiku.shortName, 'Haiku 4.5');
  assert.equal(haiku.effort, null);

  const orch = parseModelId('orchestrator');
  assert.deepEqual(orch.keycap, { num: '#0', sym: 'ORCH' });
  assert.equal(orch.shortName, 'Orchestrator');
});

test('传统 Gemini、GPT 及未知模型兜底不崩溃且保留完整原始 ID', () => {
  const g25 = parseModelId('gemini-2.5-flash-preview');
  assert.equal(g25.rawId, 'gemini-2.5-flash-preview');
  assert.equal(g25.keycap.sym, 'G2.5');
  assert.equal(g25.shortName, 'Flash');

  const unknown = parseModelId('custom-fast-v3');
  assert.equal(unknown.rawId, 'custom-fast-v3');
  assert.ok(unknown.keycap.sym.length >= 2 && unknown.keycap.sym.length <= 6);
  assert.equal(unknown.displayName, 'custom-fast-v3');
});

test('formatModelInfo 生成紧凑视图模型（无冗余死字段）与完整悬停元信息', () => {
  const info = formatModelInfo({
    cascadeId: 'sub-1',
    status: 'ready',
    model: 'gemini-4-neon-xhigh',
    history: ['gemini-4-hydrogen-high', 'gemini-4-neon-xhigh'],
    stepIndex: 42,
    updatedAt: 1700000000000,
  });
  assert.equal(info.status, 'ready');
  assert.equal(info.rawId, 'gemini-4-neon-xhigh');
  assert.equal(info.label, 'Neon');
  assert.equal(Object.hasOwn(info, 'labels'), false);
  assert.equal(info.effort.label, 'XHigh');
  assert.equal(info.effort.short, 'XH');
  assert.equal(info.fullTitle, '10Ne · Gemini 4 Neon (XHigh)');
  assert.deepEqual(info.history, ['gemini-4-hydrogen-high', 'gemini-4-neon-xhigh']);
  assert.equal(info.switched, true);
  assert.equal(info.stepIndex, 42);

  const pending = formatModelInfo({ cascadeId: 'sub-2', status: 'pending' });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.rawId, null);
  assert.equal(pending.label, 'Model…');
});

test('pickBadgeMode 按工具栏宽度平滑降级：regular -> compact -> narrow -> tiny', () => {
  assert.equal(pickBadgeMode(520), 'regular');
  assert.equal(pickBadgeMode(420), 'regular');
  assert.equal(pickBadgeMode(380), 'compact');
  assert.equal(pickBadgeMode(320), 'compact');
  assert.equal(pickBadgeMode(290), 'narrow');
  assert.equal(pickBadgeMode(250), 'narrow');
  assert.equal(pickBadgeMode(210), 'tiny');
  assert.equal(pickBadgeMode(0), 'regular');
});
