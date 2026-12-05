# AGY UI Toolkit

![AGY UI Toolkit 首屏横幅](https://raw.githubusercontent.com/ONEGAYI/agy-ui-toolkit/master/docs/images/hero-banner.png)

**AGY UI Toolkit** 是面向 **Google Antigravity**（AGY）桌面端的 UI 增强插件集合。它通过本机 Chrome DevTools Protocol（CDP）挂载到 Antigravity 窗口，并以 MCP 服务随宿主常驻。每个模块补齐一处原生界面的缺口，可以单独开关和调参。

## 为什么做成一个集合

- **一次安装，持续扩展**：所有模块共用同一条 CDP 连接、同一份配置文件和同一个 MCP 服务。以后加入的新模块随插件更新一起到位，不需要另装插件或多开进程。
- **模块各自独立**：每个模块在 `modules.<模块名>` 下有自己的开关和参数，通过 `toolkit_configure` 在线修改，修改会同步到所有已挂载的窗口。
- **零外部 npm 依赖**：只用 Node.js ≥22 标准库和内置的 `fetch` / `WebSocket`，同时作为常驻 MCP Server、Agent 技能和独立 CLI 运行。
- **只在本机运行**：只连接本机回环地址上的 CDP，**不采集、不保存任何对话正文或凭证**。

## 模块一览

| 模块 | 状态 | 解决的问题 |
| --- | --- | --- |
| [`scroll-keeper`](#scroll-keeper会话滚动位置记忆) | 已上线 | 切换会话再切回时，回到上次的阅读位置，而不是被拉回最底部 |
| [`subagent-model-badge`](#subagent-model-badge子代理真实模型徽章) | 已上线 | 在子代理侧栏与完整视图输入框底部挂载真实模型胶囊，窄窗口自动切换元素/图例缩写，悬停查看完整 ID 与切换轨迹 |

更多模块会陆续加入，加入后在这张表和下方的模块章节中同步说明。

## scroll-keeper：会话滚动位置记忆

切走看一眼别的对话、对比一个方案，再切回 Antigravity 长会话——消息列表又重建并滚到了最底部，刚才正在核对的那段代码和报错日志瞬间不见。

`scroll-keeper` 自动记住每个会话你看到了哪一步、这一步离视口顶部多少像素。切走再回来时原位续看；原本就停在底部的会话，则继续交给原生的自动跟底。

### 特性

- **锚点级还原，不怕长对话动态加载**：不只记一个脆弱的 `scrollTop` 像素值——优先记录 `[data-step-index]` 消息锚点与视口顶部偏移，并以像素和滚动比例兜底；就算切回后历史列表只加载末尾切片、整体高度重排数百像素，仍能精准对齐同一条消息。
- **自动触发历史翻页，拉回更早进度**：AGY 长会话重新挂载时默认仅渲染末尾切片（实测常见 `startIndex: -50`）。当目标锚点位于更早页面时，`scroll-keeper` 会自动滚顶触发原生 `IntersectionObserver` 哨兵拉取历史，在限额内把你看到的旧消息拉回来。
- **抗住原生跟底，又不抢人手操作**：切回恢复窗口内持续抑制 AGY 原生的 `useLayoutEffect` 与 `ResizeObserver`（~70px 阈值）自动滚底，直到误差收敛到 `≤ 2px` 维持 `settleMs`；只要你在会话面板内轻推滚轮、触控、点击或按滚动键，立刻交还控制权，而滚动侧栏绝不误中断。
- **贴底会话零打扰，双分屏各自独立**：原本停在底部的会话（默认 `distFromBottom ≤ 72px`）继续交给原生自动跟底，流式输出不断；分屏模式下多个 `[data-testid="conversation-view"]` 按各自 `cascadeId` 独立保存与恢复，键盘让权只作用于路由 `focused` 面板。

### 隔离宿主与 CDP 探针实机展示

以下画面与数据均采集自 **独立隔离的 Antigravity 2.36.0 桌面端宿主**（独立 `userDataDir`、官方 `--use_mocked_data` 200 步长会话与独立 `AGY_UI_TOOLKIT_DATA_DIR`），由真实鼠标滚轮与点击驱动，并通过本机 CDP 探针实时测得。

#### 1. 实机录制：原生滚底对照 vs. `scroll-keeper` 自动翻页原位回归

![隔离宿主实机切换对比动图](https://raw.githubusercontent.com/ONEGAYI/agy-ui-toolkit/master/docs/images/scroll-restore-demo.gif)

1. **前段**（无插件对照）：在 200 步长会话中向上翻阅到第 167 步，点击切换到第二个会话，再点回第一个会话——原生视口重建后瞬间滚至末尾第 195 步（`distFromBottom = 0px`），进度消失。
2. **后段**（开启 `scroll-keeper`）：继续上翻加载出更早历史至 `step #129`（超出初始末尾切片），切到贴底的第二个会话查看（其自身保持 `distFromBottom = 0px` 正常跟底），再点回第一个会话——模块发现目标锚点未挂载后自动触顶翻页、抑制原生跟底，稳定回到 **第 129 步**（顶部偏移误差 0.17px）。

#### 2. 前后截图对比：从 `step #195` 拉回原阅读点 `step #129`

![原生重置与 scroll-keeper 原位恢复前后对比](https://raw.githubusercontent.com/ONEGAYI/agy-ui-toolkit/master/docs/images/before-after.png)

#### 3. 分屏独立恢复实测与 MCP 工具返回

![双分屏隔离实测与 MCP 探针观测数据](https://raw.githubusercontent.com/ONEGAYI/agy-ui-toolkit/master/docs/images/split-and-probe.png)

| 实测场景 | 离开或分屏前实测 | 切回 / 分屏重排后实测 | 观测结果 |
| --- | --- | --- | --- |
| 原生切换返回（未启插件） | `step #167`，距顶 `-43px` | `step #195`，`scrollTop = 4930px`（`distFromBottom = 0px`） | 原位置丢失 |
| 跨翻页历史恢复 | `step #129`（`+142px`），高度 `12428px` | 自动扩展 `165..199 → 93..199`，`scrollTop = 4041.3px`、`step #129`（`+142.17px`） | **0.17px** 误差 |
| 双分屏左栏（窄屏重排） | `step #129`（`+142px`），宽度 `1015px` | 宽度缩至 `508px`、`scrollHeight` 增至 `13268px`，仍停 `step #129`（`+144.33px`） | **2.33px** 误差 |
| 贴底会话对照组 | `distFromBottom = 0px` | `distFromBottom = 0px`，保持原生跟随 | **零干预** |

## subagent-model-badge：子代理真实模型徽章

在侧栏查看子代理或 Swarm Worker 对话时，Antigravity 原生隐藏了模型选择器，只能看到角色名称（如 `cli-dev`），无法确认该子代理实际运行在哪个模型及思考档位，也看不出中途是否发生过模型切换。

`subagent-model-badge` 通过子代理面板自带的 `data-cascade-id`，在本地只读增量扫描对应 `transcript.jsonl` 中的 `PLANNER_RESPONSE.model` 字段（不采集对话正文），并将真实模型徽章挂载到子代理底部输入框工具栏左侧（紧邻角色标识，与主窗口模型按钮位置对齐）：

- **精简展示与多档窄窗口自适应**：常规宽度显示键帽与精简名（如 `10Ne Neon High`、`OP Opus 5.5 High`）；窗口变窄时通过 `ResizeObserver` 自动压缩为图例缩写（如 `10Ne H`、`1H* H`、`6C M`、`OP H`、`SN M`、`#0 ORCH`），极窄时仅保留单键帽，不挤压右侧发送/停止按钮。
- **悬停查看完整 ID 与切换轨迹**：鼠标悬停或键盘聚焦即刻弹出自绘主题提示层（不与原生 `title` 重叠），展示完整原始模型 ID（如 `gemini-4-neon-xhigh`、`gemini-4-hydrogen-tiered-high`）、最新步号以及中途切模型轨迹。
- **按需监听、零目录锁**：仅对当前打开可见的子代理按需增量读取，关闭侧栏或窗口断连即停表；短连接只读打开不持有 Windows 目录句柄，且不干扰主会话原生模型选择器。

### 隔离宿主与 CDP 探针实机展示

以下画面与数据均采集自 **独立隔离的 Antigravity 2.36.0 桌面端宿主**（独立 `userDataDir`、自定义 `--mock_fixture` 3 个并发子代理与独立 `AGY_ANTIGRAVITY_DIR` 合成日志），由真实 `agy-ui-toolkit` 运行时经本机 CDP 挂载并实时测得。

#### 1. 前后截图对比：原生隐藏模型 vs. 位置 A 真实模型胶囊与悬停提示

![子代理侧栏原生隐藏与 subagent-model-badge 挂载前后对比](https://raw.githubusercontent.com/ONEGAYI/agy-ui-toolkit/master/docs/images/subagent-before-after.png)

1. **左图（原生无插件对照）**：主会话底部正常显示 `gemini-3.1-pro`，但右侧子代理侧栏（`cli-dev`）底部工具栏仅剩 `+` 与操作按钮，原生隐藏了模型选择器，无法确认该子代理实际运行模型、思考档位与切模情况。
2. **右图（开启 `subagent-model-badge`）**：运行时按侧栏 `data-cascade-id` 增量解析 `transcript.jsonl`，在位置 A 挂载只读胶囊 **`10Ne Neon XHigh •`**；真实鼠标悬停触发自绘 Tooltip，直接展示完整原始 ID `gemini-4-neon-xhigh`、切换轨迹 `gemini-4-hydrogen-tiered-high → gemini-4-neon-xhigh` 与最新推理步 `Step #9`。

#### 2. 多模型识别、四档窄屏自适应实拍与 MCP 探针返回

![多模型与四档窄屏实拍条带及 toolkit_status MCP 返回](https://raw.githubusercontent.com/ONEGAYI/agy-ui-toolkit/master/docs/images/subagent-responsive-and-probe.png)

| 实测档位 / 场景 | 工具栏实测宽度 | 实测渲染文本 | 观测结果 |
| --- | --- | --- | --- |
| 常规宽度（`≥420px`，`cli-dev`） | `542px` | `10Ne Neon XHigh •` | 完整键帽 + 精简名 + 切换圆点 |
| 常规宽度（`≥420px`，Claude） | `542px` | `OP Opus 5.5 High` | 识别 Opus / Sonnet / Haiku 图例 |
| 紧凑宽度（`320–419px`，tiered） | `342px` | `1H Hydrogen* H` | 思考档位压缩为首字母，虚线键帽标出 tiered |
| 窄窗口（`250–319px`） | `310px` | `1H* H` / `10Ne XH •` | 切换元素/图例缩写并保留 `*` 区分度 |
| 极窄窗口（`<250px`） | `220px` | `10Ne` | 单键帽显示，不挤占右侧发送/停止按钮 |
| 主会话对照（含原生选择器） | `550px` | 原生 `gemini-3.1-pro` | **`mountedBadgeCount = 0`**，零误挂 |

## 本地安装与启用

### 1. 环境与端口预检

确认本机已安装 Node.js ≥22，在运行中的 Antigravity 环境下于本仓库根目录执行只读预检：

```powershell
node src/cli.mjs doctor
```

输出中的候选窗口数应大于 `0`（确认 AGY 以 `--remote-debugging-port=0` 启动，且 `%APPDATA%\Antigravity\DevToolsActivePort` 可读）。`doctor` 不会修改数据目录，也不会连接页面 WebSocket。

### 2. 镜像安装到本地插件目录

先用 PowerShell 7 运行 `-DryRun` 预览安装清单，确认无误后再**由你手动执行**正式安装。默认目标为 `%USERPROFILE%\.gemini\config\plugins\agy-ui-toolkit`：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1 -DryRun
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1
```

安装脚本会自动清理目标目录内清单之外的旧文件与空目录，只复制插件运行所需文件（不包含 `docs/` 等说明素材），拒绝目标路径上的联接或符号链接，并原子替换目标文件。可用 `-TargetDir` 指定其他独立安装目录，但不可指向源码仓库及其子目录或上级目录。

### 3. 重启 AGY 并完成验收

重启 Antigravity 桌面端，在插件或 MCP 管理中确认 `AGY UI Toolkit` 的 `toolkit` 服务已启用。宿主会通过 `mcp_config.json` 启动常驻 Node 进程并自动挂载所有主 UI 窗口。

你可以直接在对话中对 Agent 说出 `plugin.json` 内置的常用指令：

- 「**查看 AGY UI Toolkit 的连接状态和已保存的会话数量**」
- 「**列出最近保存的会话滚动位置**」
- 「**关闭历史自动翻页，保留会话滚动恢复**」
- 「**查看或调整子代理真实模型徽章配置**」

在 `toolkit_status` 的 `cdp.connectedTargets` 确认主窗口已挂载后，可分别验证两个模块：打开一个长会话向上滚动一段距离，切走再切回查看原位恢复；打开任意子代理侧栏查看底部工具栏真实模型胶囊，悬停核对完整原始 ID。

> [!TIP]
> 默认同时开启 `scroll-keeper` 与 `subagent-model-badge`，无需安装任何 npm 依赖。仅在不使用 MCP 时才需使用 `node src/cli.mjs run`；请勿同时启动两个实例管理同一个 AGY 窗口或同一份数据目录。

## MCP 工具与在线调优

| 工具名 | 作用与参数说明 |
| --- | --- |
| `toolkit_status` | 查看当前 CDP 端口、候选窗口数、已确认挂载的 `connectedTargets` 与模块状态。 |
| `toolkit_configure` | 传 `{}` 查看当前配置；传局部 JSON 补丁实时更新并广播同步；变更端口来源会触发重连。 |
| `scroll_keeper_list` | 默认按更新时间倒序列出滚动记录；可传 `{"cascadeId":"<id>"}` 查询单个会话。 |
| `scroll_keeper_clear` | 传 `{"cascadeId":"<id>"}` 或 `{"all":true}` 先删除磁盘记录，再同步清空在线窗口缓存并阻断迟到回写。 |
| `toolkit_reattach` | 先补报已采集快照再断开现有 CDP 会话，随后立即重新发现并挂载各主 UI 窗口。 |

修改配置与清理缓存均会返回 `sync` 同步摘要（`total`、`synced` 与 `failedTargetIds`）；如果某个在线窗口暂时未同步成功，会在后续同文档导航、CDP 发现或断线重连时自动补齐配置并清理旧缓存，重连补报会保留原采集时间戳。

例如，保留滚动恢复但关闭历史自动翻页，可通过 `toolkit_configure` 传入：

```json
{
  "modules": {
    "scroll-keeper": {
      "autoPaginateHistory": false
    }
  }
}
```

### 默认参数一览（`modules.scroll-keeper`）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用滚动位置保存与恢复（设为 `false` 仅暂停，保留磁盘记录） |
| `bottomThresholdPx` | `72` | 距底部不大于该阈值视作“贴底会话”，切回不干预原生跟底 |
| `maxSavedConversations` | `200` | 最多保留的会话记录条数，按最近更新淘汰旧记录 |
| `restoreWindowMs` | `1500` | 切回后最长护航恢复时间窗口（毫秒） |
| `settleMs` | `350` | 锚点误差维持 `≤ 2px` 后收敛稳定的确认时长（毫秒，不得超过 `restoreWindowMs`） |
| `autoPaginateHistory` | `true` | 目标锚点比已渲染列表更早时是否自动触顶触发 AGY 历史翻页 |
| `maxPaginateSteps` | `8` | 单次恢复允许触发历史翻页的最大步数 |
| `paginateTimeoutMs` | `6000` | 单次历史翻页阶段的总超时上限（毫秒） |

### 默认参数一览（`modules.subagent-model-badge`）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否在子代理底部工具栏挂载真实模型徽章 |
| `pollIntervalMs` | `1500` | 仅当存在可见子代理时增量检查日志变化的轮询间隔（毫秒，最小 `20`） |
| `showFullView` | `true` | 是否在子代理「完整视图」底部工具栏也挂载徽章（主会话存在原生选择器时绝不挂载） |

## 独立 CLI 用法

```powershell
node src/cli.mjs doctor                         # 只读：检查 Node、端口、候选窗口与数据目录权限
node src/cli.mjs list --json                    # 只读：查看磁盘滚动记录（去掉 --json 输出精简表格）
node src/cli.mjs clear --cascade-id <会话ID>    # 清理指定会话磁盘记录（建议停用 MCP 后使用）
node src/cli.mjs clear --all                    # 清理全部磁盘记录
node src/cli.mjs run                            # 无 MCP 场景下独立挂载，Ctrl+C 退出
```

当 MCP 正在运行时，请优先使用 `scroll_keeper_clear`，以免 CLI 只删除了磁盘记录而在线页面缓存仍持有旧快照；日常仅排查 CDP 连通性请运行只读 `doctor`，无需启动 `run`。

## 排障、测试与数据边界

<details>
<summary>展开查看排查清单、测试运行方式与隐私数据边界</summary>

1. **找不到 CDP 端口**：确认 AGY 进程包含 `--remote-debugging-port=0` 启动参数，并核对 `%APPDATA%\Antigravity\DevToolsActivePort`。若使用自定义调试来源，可在 `toolkit_configure` 中设置 `activePortFileOverride` 或 `cdpPortOverride`；设回 `null` 即恢复默认自动发现。
2. **有候选窗口但 `connectedTargets` 为空**：`doctor` 仅请求 `/json/version` 与 `/json/list` 两个本地 HTTP 端点，不建 WebSocket 也不校验页内宿主标记（`#root .agy-shell` 或 `[data-testid="conversation-view"]`）。已启用插件时，请调用 `toolkit_status` 确认挂载状态，必要时执行 `toolkit_reattach`，详细诊断日志输出在 stderr。
3. **恢复位置偶发偏差**：若历史锚点尚未被 AGY 加载且达到翻页限制，模块会退回像素或比例估算；若 AGY 大版本更新调整了核心 DOM 选择器，请参阅 [CDP 架构与契约文档](docs/cdp-architecture.md) 核对页面节点约定。
4. **数据与网络安全边界**：
   - 数据目录按 `AGY_UI_TOOLKIT_DATA_DIR`、`PLUGIN_DATA`、`%LOCALAPPDATA%\agy-ui-toolkit`、`~/.local/share/agy-ui-toolkit` 顺序解析。
   - `config.json` 存配置；`scroll-positions.json` 仅保存 `cascadeId`、`isAtBottom`、`stepIndex`、偏移量、像素高度及时间戳；`subagent-model-badge` 仅按需只读增量提取 `transcript.jsonl` 中的 `PLANNER_RESPONSE.model` 与 `step_index`（短读即关、不持有目录锁），**不采集、不存储任何聊天文本、标题或凭证**。
   - 只连接本地回环地址（`127.0.0.1`、`localhost`、`[::1]`），诊断记录的页面 URL 均剔除查询参数与片段；切勿将本机 CDP 调试端口暴露给外部网络。
5. **本地开发与测试**：在已将 Node.js ≥22 与 `pwsh` 加入 `PATH` 的环境中运行全量原生测试：

```powershell
node --test tests/*.test.mjs
```

</details>

---

详见 [AGY 2.36.0 CDP 架构与恢复细节](docs/cdp-architecture.md) · 插件定义见 [plugin.json](plugin.json) · 配套推荐：[agy-title](https://github.com/ONEGAYI/agy-title)（Antigravity 会话自动命名插件）
