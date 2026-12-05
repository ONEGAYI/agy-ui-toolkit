import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { discoverCdpTargets } from './cdp/discovery.mjs';
import { loadConfig, resolveDataDir } from './config.mjs';
import { isCascadeId } from './modules/scroll-keeper/module.mjs';
import { createToolkitRuntime, stderrLogger } from './runtime.mjs';
import { STATE_FILE, StateStore } from './state-store.mjs';

async function checkDataDir(dataDir) {
  const directory = path.resolve(dataDir);
  for (let item = directory; ; item = path.dirname(item)) {
    try {
      if (!(await stat(item)).isDirectory()) return { ok: false, message: '路径不是目录' };
      await access(item, constants.W_OK);
      return { ok: true, message: item === directory ? '通过' : '通过（尚未创建，检查了上级目录）' };
    } catch (error) {
      if (error.code !== 'ENOENT' || item === path.dirname(item)) {
        return { ok: false, message: error.code ?? '无法检查' };
      }
    }
  }
}

function openStore(dataDir, readOnly) {
  return new StateStore(path.join(dataDir, STATE_FILE), { readOnly });
}

async function doctor(dataDir) {
  const validNode = Number(process.versions.node.split('.')[0]) >= 22;
  const writable = await checkDataDir(dataDir);
  console.log('Node ' + process.version + (validNode ? '（满足 ≥22）' : '（需要 ≥22）'));
  console.log('数据目录写入权限预检：' + writable.message + '；未尝试写入');
  const positions = await openStore(dataDir, true).getAll().catch((error) => {
    console.log('已存记录：无法读取（' + (error.code ?? '读取错误') + '）');
    return null;
  });
  if (positions) console.log('已存记录：' + positions.length);
  const config = await loadConfig(dataDir, { repair: false });
  const discovery = await discoverCdpTargets({
    portOverride: config.cdpPortOverride, activePortFileOverride: config.activePortFileOverride,
  });
  const source = { override: '配置端口', 'file-override': '指定端口文件', 'active-port-file': 'DevToolsActivePort' };
  console.log('CDP 端口：' + (discovery.port ?? '未发现') + '（' + source[discovery.source] + '）');
  if (!discovery.ok) console.log('CDP 探测：' + discovery.error);
  else {
    console.log('CDP 探测：/json/version、/json/list 正常，共 ' + discovery.allTargetsCount + ' 个 target');
    console.log('主 UI target 候选：' + discovery.mainTargets.length + '（仅 HTTP 元数据，未验证 DOM）');
    for (const target of discovery.mainTargets) console.log('  ' + target.url);
  }
  return validNode && writable.ok && positions && discovery.ok && discovery.mainTargets.length ? 0 : 1;
}

async function list(dataDir, json) {
  const records = await openStore(dataDir, true).getAll();
  if (json) console.log(JSON.stringify(records, null, 2));
  else if (!records.length) console.log('尚无保存的会话进度');
  else for (const record of records) {
    const stamp = new Date(record.updatedAt);
    console.log(record.cascadeId + '\t' + (record.isAtBottom ? '贴底' : '步骤 ' + (record.stepIndex ?? '—')
      + '，scrollTop ' + record.scrollTop + 'px') + '\t' + (Number.isFinite(+stamp) ? stamp.toISOString() : '—'));
  }
}

async function run() {
  const { supervisor, modelResolver } = await createToolkitRuntime();
  let stop;
  const stopping = new Promise((resolve) => { stop = resolve; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  supervisor.start();
  console.log('AGY UI Toolkit 已启动，按 Ctrl+C 停止。');
  try {
    await stopping;
  } finally {
    await supervisor.stop();
    modelResolver?.dispose();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function main([command, ...args]) {
  const dir = resolveDataDir();
  if (command === 'doctor' && !args.length) return doctor(dir);
  if (command === 'list' && (!args.length || (args.length === 1 && args[0] === '--json'))) {
    await list(dir, args[0] === '--json');
    return 0;
  }
  if (command === 'clear') {
    const store = openStore(dir, false);
    let count;
    if (args.length === 1 && args[0] === '--all') count = await store.clear();
    else if (args.length === 2 && args[0] === '--cascade-id' && isCascadeId(args[1])) count = await store.delete(args[1]);
    if (count !== undefined) {
      console.log('清除了 ' + count + ' 条磁盘记录；在线窗口请使用 MCP scroll_keeper_clear 清理页内缓存。');
      return 0;
    }
  }
  if (command === 'run' && !args.length) {
    await run();
    return 0;
  }
  console.error('用法：node src/cli.mjs doctor | list [--json] | clear (--cascade-id <id> | --all) | run');
  return command === '--help' || command === '-h' ? 0 : 2;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
  stderrLogger.warn(error.code ?? error.message);
  process.exitCode = 1;
});
