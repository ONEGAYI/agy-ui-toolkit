# AGY UI Toolkit

切回 Antigravity 会话时，原生界面会重建消息列表并滚到底部。`scroll-keeper` 记住每个会话正在看的消息和它离视口顶部的距离；再次打开会话时恢复这一位置。原来就贴底的会话继续交给 AGY 跟随最新消息。

## 工作方式

```text
Antigravity 宿主 ── stdio ── MCP Server ── 配置 / 滚动记录 JSON
                                │
                          CDP Supervisor
               DevToolsActivePort → /json/version → /json/list
                                │
                  每个主 UI target 一条 WebSocket
                                │
                     ModuleRegistry 页面脚本
                                │
            scroll-keeper → 各会话的真实滚动视口
                └── 位置快照经 Runtime binding 返回宿主
```

分屏中的两个视口各自恢复。锚点还没加载时，模块可以在限额内触发 AGY 自带的历史翻页；找不到锚点就按像素或比例兜底。目标仍在贴底阈值内时，恢复会持续防止原生跟底，直到超时或目标脱离阈值并收敛。会话面板内的滚轮、触控、点击或滚动键会立即让权；滚动侧栏不会中断会话恢复。

## 本地安装与启用

1. 在仓库根目录使用 Node.js ≥22，打开 AGY，并运行 `node src/cli.mjs doctor`。候选窗口应大于 0。
2. 先用 PowerShell 7 预览安装清单。`[DryRun][Copy]` 列出将复制的文件，`[DryRun][Remove]` 列出将删除的旧文件和目录，预览不修改安装目录。确认后，**由你手动**运行第二条命令。默认目标是 `%USERPROFILE%\.gemini\config\plugins\agy-ui-toolkit`。可用 `-TargetDir` 指定本地专用安装目录，但不能选源码仓库、其子目录或上级目录。安装会删除清单之外的文件和空目录，并拒绝目标路径上的联接或符号链接；更新文件时原子替换目标，不会沿硬链接改写旁路文件。

   ```powershell
   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1 -DryRun
   pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1
   ```

3. 重启 AGY，在其插件或 MCP 管理中确认 `AGY UI Toolkit` 的 `toolkit` 服务已启用。宿主用 `mcp_config.json` 中的 `${PLUGIN_ROOT}/src/index.mjs` 启动 Node。调用 `toolkit_status`，在 `cdp.connectedTargets` 确认窗口已连接且当前页面已确认挂载；随后在一个长会话向上滚动，再切换回来验收。

默认启用 `scroll-keeper`，无需安装 npm 依赖。不使用 MCP 时才用 `run`，不要同时启动两个实例管理同一个 AGY 窗口或数据目录。

## MCP 工具

| 工具 | 用法 |
| --- | --- |
| `toolkit_status` | 查看端口、候选数、成功挂载的窗口及模块状态。 |
| `toolkit_configure` | 传 `{}` 查看配置；传局部 JSON 补丁更新并同步。改变端口来源会触发重连。 |
| `scroll_keeper_list` | 默认按时间倒序列出记录；可传 `{"cascadeId":"<id>"}` 查一条。 |
| `scroll_keeper_clear` | 传 `{"cascadeId":"<id>"}` 或 `{"all":true}`，先清理磁盘记录，再同步在线窗口的页内缓存。晚到的旧记录不会写回。 |
| `toolkit_reattach` | 补报已采集的进度后断开 CDP 会话，立即重新发现并挂载各主 UI 窗口。 |

修改配置与清理缓存都会返回 `sync`：`total` 表示本轮尝试同步的窗口数，`synced` 是成功数，`failedTargetIds` 列出未同步的窗口。更换端口来源时按重新发现的候选统计；在线窗口同步失败后，会在同文档导航、CDP 发现或断线重连时补齐配置与快照。重连补报保留原采集时间，不会把清盘前的快照当作新进度。

例如，要保留恢复但不自动翻页，调用 `toolkit_configure`：

```json
{"modules":{"scroll-keeper":{"autoPaginateHistory":false}}}
```

默认底部阈值为 72px，最多保存 200 个会话；`restoreWindowMs` 为 1500、`settleMs` 为 350。历史翻页最多 8 次、6000ms，两次探测无进展即停止。可把 `modules.scroll-keeper.enabled` 设为 `false` 暂停模块，已有记录保留。

## CLI

```powershell
node src/cli.mjs doctor                         # 只读：端口、候选窗口、数据目录权限预检
node src/cli.mjs list --json                    # 只读：磁盘记录（不带 --json 则为简表）
node src/cli.mjs clear --cascade-id '会话ID'    # 替换为实际的会话 ID
node src/cli.mjs clear --all                    # 清全部磁盘记录
node src/cli.mjs run                            # 独立挂载，Ctrl+C 停止
```

MCP 在运行时请用 `scroll_keeper_clear`，以免 CLI 只清磁盘、在线窗口仍持有旧记录。`run` 会注入页面脚本；只是排查 CDP 时用 `doctor`。

## 排障与数据边界

- **找不到端口**：确认 AGY 进程已用 `--remote-debugging-port=0` 启动，检查 `%APPDATA%\Antigravity\DevToolsActivePort`。若端口另有来源，设置 `activePortFileOverride` 或 `cdpPortOverride`；设回 `null` 恢复默认发现。
- **候选存在但未连接**：`doctor` 只请求两个本地 HTTP 端点，不建 WebSocket，不能校验页内标记。已启用插件时，用 `toolkit_status` 看挂载状态；同文档导航时若宿主标记消失，窗口也会从 `connectedTargets` 移除。必要时执行 `toolkit_reattach`。协议日志在 stderr。
- **恢复位置偏差**：锚点未加载时只能翻页或按位置兜底。页面布局或选择器变化可能使恢复失效；AGY 2.36.0 的 DOM 契约详见源码仓库 `docs/cdp-architecture.md`。
- 数据目录按 `AGY_UI_TOOLKIT_DATA_DIR`、`PLUGIN_DATA`、`%LOCALAPPDATA%\agy-ui-toolkit`、`~/.local/share/agy-ui-toolkit` 顺序选择。`config.json` 存配置；`scroll-positions.json` 只存会话 ID、锚点、坐标和时间，不存对话正文或 CDP URL。
- 只访问 loopback CDP，诊断 URL 不含查询参数和片段。不要把 CDP 端口暴露给其他机器。`doctor` 不写入数据目录；权限预检不会创建文件。

开发验证：将 Node 和 `pwsh` 加入 PATH，然后运行 `node --test tests/*.test.mjs`。注入测试使用模拟环境，安装测试使用仓库内的临时目录。
