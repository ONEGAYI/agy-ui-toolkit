import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, link, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { projectRoot, testDirectory } from './fixtures/temp.mjs';

const exec = promisify(execFile);
const shellHome = (dir) => path.join(dir, 'shell-home');
const powershell = (dir, args, cwd = projectRoot) => {
  const home = shellHome(dir);
  const cache = path.join(dir, 'shell-cache');
  return exec('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    cwd, windowsHide: true, timeout: 8000,
    // Keep PowerShell startup files separate from the install tree being checked.
    env: { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: cache, APPDATA: cache, XDG_CACHE_HOME: cache,
      PSModuleAnalysisCachePath: path.join(cache, 'module-cache'), POWERSHELL_TELEMETRY_OPTOUT: '1' },
  });
};
async function installFixture(t) {
  const dir = await testDirectory(t);
  // 源码和目标互为旁路，实际安装仍完全隔离在仓库测试目录内。
  const source = path.join(dir, 'source');
  const entryPoint = 'scripts/install-local.ps1';
  const script = path.join(source, entryPoint);
  await mkdir(path.dirname(script), { recursive: true });
  const entries = [entryPoint, 'README.md', 'assets', 'mcp_config.json', 'package.json', 'plugin.json', 'skills', 'src'];
  await Promise.all(entries.map((entry) => cp(path.join(projectRoot, entry), path.join(source, entry), { recursive: true })));
  const install = (target, { dryRun = false } = {}) => powershell(dir, [
    '-File', script, '-TargetDir', target, ...(dryRun ? ['-DryRun'] : []),
  ]);
  return { dir, source, script, install };
}

test('安装镜像预览列出 Copy/Remove 且不写盘，实际同步移除过时文件和空目录', async (t) => {
  const { dir, install } = await installFixture(t);
  const target = path.join(dir, 'mirror [1]');
  const obsolete = path.join(target, 'skills', 'old-keeper');
  await mkdir(path.join(obsolete, 'empty'), { recursive: true });
  await writeFile(path.join(obsolete, 'SKILL.md'), 'obsolete skill');
  await writeFile(path.join(target, 'old.log'), 'no longer shipped');
  await writeFile(path.join(target, 'README.md'), 'old readme');

  const preview = await install(target, { dryRun: true });
  assert.match(preview.stdout, /\[DryRun\]\[Copy\].*plugin\.json/);
  assert.match(preview.stdout, /\[DryRun\]\[Remove\].*old-keeper.*SKILL\.md/);
  assert.match(preview.stdout, /\[DryRun\]\[Remove\].*old\.log/);
  assert.deepEqual((await readdir(target)).sort(), ['README.md', 'old.log', 'skills']);
  assert.equal(await readFile(path.join(target, 'README.md'), 'utf8'), 'old readme');
  assert.equal(await readFile(path.join(obsolete, 'SKILL.md'), 'utf8'), 'obsolete skill');

  await install(target);
  assert.deepEqual((await readdir(target)).sort(),
    ['README.md', 'assets', 'mcp_config.json', 'package.json', 'plugin.json', 'skills', 'src']);
  assert.deepEqual(await readdir(path.join(target, 'skills')), ['agy-ui-toolkit']);
  for (const file of ['plugin.json', 'assets/logo.svg', 'skills/agy-ui-toolkit/SKILL.md', 'src/index.mjs']) {
    assert.equal(await readFile(path.join(target, file), 'utf8'), await readFile(path.join(projectRoot, file), 'utf8'));
  }
  const sourceReadme = await readFile(path.join(projectRoot, 'README.md'), 'utf8');
  const installedReadme = await readFile(path.join(target, 'README.md'), 'utf8');
  assert.doesNotMatch(sourceReadme, /!\[[^\]]*\]\((?:\.\/)?docs\/images\//);
  assert.match(
    sourceReadme,
    /!\[AGY UI Toolkit 首屏横幅\]\(https:\/\/raw\.githubusercontent\.com\/ONEGAYI\/agy-ui-toolkit\/master\/docs\/images\/hero-banner\.png\)/,
  );
  assert.doesNotMatch(installedReadme, /\]\((?:\.\/)?docs\//);
  assert.match(
    installedReadme,
    /!\[AGY UI Toolkit 首屏横幅\]\(https:\/\/raw\.githubusercontent\.com\/ONEGAYI\/agy-ui-toolkit\/master\/docs\/images\/hero-banner\.png\)/,
  );
  assert.match(
    installedReadme,
    /\[CDP 架构与契约文档\]\(https:\/\/github\.com\/ONEGAYI\/agy-ui-toolkit\/blob\/master\/docs\/cdp-architecture\.md\)/,
  );
  assert.match(installedReadme, /\[plugin\.json\]\(plugin\.json\)/);
});

test('相对 TargetDir 使用 Set-Location 后的目录，而不是 PowerShell 进程初始目录', async (t) => {
  const { dir, script } = await installFixture(t);
  const workingDir = path.join(dir, 'working dir');
  await mkdir(workingDir);
  await powershell(dir, ['-Command',
    `Set-Location -LiteralPath 'working dir'; & '${script.replaceAll("'", "''")}' -TargetDir '.\\rel-plugin'`], dir);
  assert.equal(await readFile(path.join(workingDir, 'rel-plugin', 'plugin.json'), 'utf8'),
    await readFile(path.join(projectRoot, 'plugin.json'), 'utf8'));
  assert.ok(!(await readdir(dir)).includes('rel-plugin'));
});

test('拒绝空路径、非文件系统路径、驱动器根、用户主目录根和源仓库根', async (t) => {
  const { dir, source, install } = await installFixture(t);
  const home = shellHome(dir);
  for (const target of [' ', path.parse(home).root, home + path.sep, source]) {
    await assert.rejects(install(target, { dryRun: true }), /TargetDir/);
  }
  await assert.rejects(install('Env:' + path.join(dir, 'no-install'), { dryRun: true }), /TargetDir.*filesystem/);
});

test('源码子目录不能用作安装目标，预览也不列出删除 .git 内容', async (t) => {
  const { source, install } = await installFixture(t);
  const target = path.join(source, '.git');
  const marker = path.join(target, 'HEAD');
  await mkdir(target);
  await writeFile(marker, 'ref: refs/heads/main\n');

  await assert.rejects(install(target, { dryRun: true }), (error) => {
    assert.match(error.stderr, /TargetDir.*source repository/);
    assert.doesNotMatch(error.stdout, /\[DryRun\]\[Remove\]/);
    return true;
  });
  await assert.rejects(install(target), /TargetDir.*source repository/);
  assert.deepEqual(await readdir(target), ['HEAD']);
  assert.equal(await readFile(marker, 'utf8'), 'ref: refs/heads/main\n');
});

test('安装替换硬链接目标但不改写旁路文件', async (t) => {
  const { dir, source, install } = await installFixture(t);
  const target = path.join(dir, 'mirror');
  const outside = path.join(dir, 'outside.txt');
  const destination = path.join(target, 'README.md');
  await mkdir(target);
  await writeFile(outside, 'original');
  await link(outside, destination);

  await install(target);
  const installed = await readFile(destination, 'utf8');
  assert.match(
    installed,
    /https:\/\/raw\.githubusercontent\.com\/ONEGAYI\/agy-ui-toolkit\/master\/docs\/images\/hero-banner\.png/,
  );
  assert.doesNotMatch(installed, /\]\((?:\.\/)?docs\//);
  assert.equal(await readFile(outside, 'utf8'), 'original');
  assert.ok(!(await readdir(target)).some((entry) => entry.includes('.tmp.')));
});

test('安装拒绝目标内部、根和祖先的目录联接或符号链接，不触碰旁路目录', async (t) => {
  const { dir, install } = await installFixture(t);
  const outside = path.join(dir, 'outside');
  const target = path.join(dir, 'mirror');
  const linkedRoot = path.join(dir, 'linked-root');
  await mkdir(outside);
  await mkdir(target);
  await writeFile(path.join(outside, 'marker.txt'), 'original');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(outside, path.join(target, 'unused'), kind);
  await symlink(outside, linkedRoot, kind);

  for (const candidate of [target, linkedRoot, path.join(linkedRoot, 'not-yet-created')]) {
    await assert.rejects(install(candidate, { dryRun: true }), /ReparsePoint/);
    await assert.rejects(install(candidate), /ReparsePoint/);
  }
  assert.deepEqual(await readdir(target), ['unused']);
  assert.deepEqual(await readdir(outside), ['marker.txt']);
  assert.equal(await readFile(path.join(outside, 'marker.txt'), 'utf8'), 'original');
});

test('安装改写 README 支持相对前缀、标题属性与锚点编码，且不改写行内代码与源码 README', async (t) => {
  const { dir, source, install } = await installFixture(t);
  const target = path.join(dir, 'mirror');
  const sample = [
    '![dot](./docs/images/demo.gif "demo title")',
    '[文档](docs/中文说明.md#核心章节)',
    '[清单](plugin.json)',
    '保留行内代码 `docs/images/hero-banner.png` 原样。',
  ].join('\n');
  await writeFile(path.join(source, 'README.md'), sample, 'utf8');

  await install(target);
  const installed = await readFile(path.join(target, 'README.md'), 'utf8');
  assert.equal(await readFile(path.join(source, 'README.md'), 'utf8'), sample);
  assert.match(
    installed,
    /!\[dot\]\(https:\/\/raw\.githubusercontent\.com\/ONEGAYI\/agy-ui-toolkit\/master\/docs\/images\/demo\.gif "demo title"\)/,
  );
  assert.match(
    installed,
    /\[文档\]\(https:\/\/github\.com\/ONEGAYI\/agy-ui-toolkit\/blob\/master\/docs\/%E4%B8%AD%E6%96%87%E8%AF%B4%E6%98%8E\.md#%E6%A0%B8%E5%BF%83%E7%AB%A0%E8%8A%82\)/,
  );
  assert.match(installed, /\[清单\]\(plugin\.json\)/);
  assert.match(installed, /`docs\/images\/hero-banner\.png`/);
});
