# AGY 2.36.0–2.39.0 CDP 架构与滚动恢复

## 发现、筛选与窗口生命周期

AGY 使用 `--remote-debugging-port=0`。Chromium 把当次启动的端口写到 `%APPDATA%\Antigravity\DevToolsActivePort` 首行（十进制 `1..65535`），次行可含浏览器级 WebSocket 路径。本项目只连接目标级端点，不使用浏览器级端点。

1. 端口覆盖值优先于端口文件。发现层向 `http://127.0.0.1:<port>` 请求 `/json/version`、`/json/list`，各有 2500ms 超时，不跟随重定向。
2. 候选是 `type === 'page'`、URL 为 HTTP(S) 且 hostname 为 `127.0.0.1`、`localhost` 或 `[::1]` 的目标，并且调试 WebSocket 端点位于同一个本地 CDP 端口。排除 iframe、worker、webview，以及 `data:`、`devtools:`、`plugin:`、`chrome-extension:`、`about:` 等协议。
3. Supervisor 为每个 `target.id` 建立独立连接。启用 `Runtime` 和 `Page` 后，每次挂载前都用只读探测确认顶层默认执行上下文是 HTTP(S) loopback，且存在 `#root .agy-shell` 或 `[data-testid="conversation-view"]`。`doctor` 停在上一步，不能确认 DOM。
4. 探测通过后，为连接注册 `Runtime.addBinding({name:"__agyUiToolkitBridge"})`，释放页面上可能残留的控制器并等待桥接写盘，然后读取最新快照，通过 `Runtime.evaluate` 执行自包含的挂载表达式。表达式也会确认页面仍满足宿主条件。不注册新文档脚本，也不在页内排队等待 React。DOM 未就绪时不构建或发送快照，不计为已同步；导航或发现循环会重试。首次挂载失败且顶层上下文已变化时立即再试一次，否则断开并交给发现循环。`connectedTargets` 只列出连接仍然打开、当前上下文已确认挂载的窗口。
5. 分屏或会话的同文档导航先复核宿主标记。标记仍在时重扫；两种标记都消失时释放页面实例，窗口退出 `connectedTargets`，标记恢复后可在下一次导航或发现循环重新挂载。配置或命令广播返回 `{ total, synced, failedTargetIds }`；同步失败按 `target.id` 记住，断线后仍保留，直到成功载入最新配置和磁盘快照。
6. `Runtime.bindingCalled` 仅路由已通过探测的顶层默认上下文中的模块消息。断线只移除该会话，其他窗口不受影响；失败间隔按 1s、2s、5s、10s 退避。停止或重挂时最多等待 1500ms 释放仍可达的页面，再等已收到的桥接写入完成后断连。

Chrome 行为依据：[Runtime 协议定义](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/json/js_protocol.json)、[Page 协议定义](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/json/browser_protocol.json)。MCP 默认用 [stdio 逐行 JSON](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，另兼容 `Content-Length` 帧；按请求的帧风格发送响应。请求 ID 须为非空字符串或安全整数，`params` 若存在须为对象。关闭走 [stdio EOF 或进程信号](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#shutdown)，不注册 `shutdown` RPC。握手版本读取 `package.json`，回归测试校验它与 `plugin.json` 一致。

## DOM 和路由契约

| 作用 | AGY 实机契约 |
| --- | --- |
| 单会话 / 分屏 | `/c/<UUID>` / `/c/<A>+<B>?focused=<B>`；以 DOM 的会话 ID 绑定视口，路由 `focused` 用于分屏键盘让权。 |
| 会话面板 | `[data-testid="conversation-view"][data-cascade-id]`；外层虽有 `overflow-y-auto`，实际不负责消息滚动。 |
| 真正的视口 | `[data-autoscroll-overlay-host] > [data-testid="autoscroll-viewport"]`；找不到时只在当前面板内降级查找同名 viewport。 |
| 消息锚点 | `[data-step-index="<n>"]`，仅接受非负安全整数，记录节点顶部相对视口的偏移。 |
| 观察根节点 | `[data-main-content-body]`，回退至 `#root`；80ms 合并 DOM 扫描。 |
| 导航事件 | AGY 使用 `history.pushState` / `replaceState`。宿主监听 `Page.frameNavigated` / `Page.navigatedWithinDocument`，页内还监听 `navigation.currententrychange` / `popstate`。 |
| 子代理侧栏对话 | `[data-testid="subagent-tab-conversation"][data-cascade-id]`，位于 `[data-testid="subagent-tab-content"]` 内，直接携带子代理真实 UUID。 |
| 子代理侧栏输入框 | `[data-testid="subagent-tab-composer"][data-side-panel-composer]`，与侧栏对话容器同级；原生传 `hideModelSelector: true` 隐藏了模型选择器。 |
| 输入框底部工具栏与位置 A 槽位 | `.agy-composer-footer` 左侧紧邻子代理角色标识 `[title="Subagent"]`（渲染 `robot_2` + 角色名）后的 `div.flex.items-center.gap-1.min-w-0` 即原生模型选择器槽位；主会话或完整视图中由 `[data-testid="model-selector-trigger"]` 占据，子代理侧栏及子代理完整视图中为空。 |

## 子代理真实模型徽章（`subagent-model-badge`）

Antigravity 的 `ConversationService` 与 `conversation_summaries.db` 均不返回子代理模型，但每个子代理在 `%USERPROFILE%\.gemini\antigravity\brain\<cascadeId>\.system_generated\logs\transcript.jsonl` 的每条 `PLANNER_RESPONSE` 中都会写入真实执行的 `model` 字段。

1. 页面模块识别子代理侧栏（`subagent-tab-conversation` + `subagent-tab-composer`）及可选的子代理完整视图（`conversation-view` 中无 `model-selector-trigger` 且存在子代理角色标识，兼容原生 `[title="Subagent"]`、汉化标题及 `robot_2` 图标），通过 `__agyUiToolkitBridge` 上报当前可见的子代理 `cascadeId` 集合。
2. Node 宿主校验 `cascadeId` 后对 `transcript.jsonl` 做增量字节偏移读取（以 `StringDecoder('utf8')` 防跨 64KB 块多字节劈裂，仅接受 `type === 'PLANNER_RESPONSE'` 的合法 `model` 与 `step_index`，不采集正文），仅在存在活跃订阅时按需短句柄轮询；窗口断开、重载清空上下文或同文档失宿主时立即清空订阅停表。
3. 宿主以无原型字典防 `__proto__` 污染，经非置脏的 `sendCommand` 定向推送回对应窗口（仅确认送达后记账，瞬时失败自动在下轮轮询重试且不牵连其他模块）。页面在位置 A 槽位挂载只读胶囊徽章（排空 `MutationObserver.takeRecords()` 防自激扫描），通过 `ResizeObserver` 按工具栏宽度四档降级（窄屏用元素/图例缩写并保留 `tiered` 星标），仅由自绘 Tooltip 呈现完整原始 ID 与中途切模型轨迹。

## 恢复状态机

```text
新 viewport ──无记录 / 贴底──▶ 不干预
     │ 有非贴底记录
     ▼
等待有效高度及溢出 ──过期──▶ 停止
     │
     ├─ 锚点比已加载历史更早 ─▶ 翻页 ── 有进展 ─▶ 再查锚点
     │                             └─ 到限或无进展 ───┐
     └─ 锚点可用或无需翻页 ──────────────────────────┤
                                                     ▼
                                           锚点定位 / 像素或比例兜底
                                                     │
                                       脱离贴底阈值，连续误差 ≤2px 达到 settleMs
                                                     ▼
                                                   收敛

等待、翻页和定位期间，相关面板内的用户输入、面板解绑或清缓存均可立即中止。
```

### AGY 2.39.0 如何解除跟底

AGY 按 `key=cascadeId` 重建视口。2.36.0 的原生 `ResizeObserver` 在距底约 70px 内继续跟底。2.39.0 的 `useAutoScroll` 改用黏性状态 `isFollowing`，挂载时默认为 `true`。只要仍在跟底，`useLayoutEffect` 和观察内容、视口的 `ResizeObserver` 都会立即滚到底部，不再检查距离。只有视口的 `scroll` 回调看到负位移（`pa = scrollTop - lastScrollTop < 0`）且未命中防误触守卫 `na`，才会解除跟底。

在 `requestAnimationFrame` 中跳到锚点后，原生 `scroll` 可能要到下一帧才送达。同帧的 `ResizeObserver` 若先把视口拉回底部并更新 `lastScrollTop`，下一帧回调看到的就是 `pa === 0`。持续重排会让恢复反复跳转，直到默认的 1500ms 窗口超时。

`RestoreSession.jump()` 先把请求位置 `top` 限制在视口当前可滚动的范围内，得到实际目标 `target`。这样，即使内容在测量后收缩，也不会把浏览器的正常截断误判为反拉。

1. **抢在跟底前通知**：每次 `scrollTo({ top, behavior: 'instant' })` 后，用 `viewport.dispatchEvent(new Event('scroll'))` 同步通知宿主。缺少 `Event` 或 `dispatchEvent` 任一事件 API 时，跳过同步通知与微跳。恢复期间本模块的 `onScroll` 由 `binding.restore` 拦截，不采集这些跳转，也不模拟滚轮等用户输入。
2. **让首跳产生负位移**：尚未解除跟底且起点 `before <= target + 1` 时，若目标下方还有至少 4px 空间，先跳到 `target + 4` 再回到目标。翻页离开顶部哨兵的 `lifting` 跳转和 `resize` 模式不做微跳。若下一帧目标步骤已出现，正常定位仍可微跳。同步通知向上位移后，若误差在 2px 内，就标记本次恢复已解除跟底，后续校正不再微跳。
3. **只重试一次**：若视口近期没有用户输入，`maxScrollTop < lastMaxScrollTop` 或 `clientWidth !== lastClientWidth` 都会触发 `na`。宿主保留跟底状态，刷新最大滚动位置和宽度基线，并同步弹回底部。若通知后误差仍大于 2px，非 `resize` 模式在本次 `jump()` 内只再跳到目标并通知一次。仍有偏差时交回原有逐帧校正。

### 锚点校正与让权

`scroll-keeper` 结合 `ResizeObserver`（视口及直接子节点）、`MutationObserver` 和逐帧校正，在 `restoreWindowMs` 内维持锚点偏移。目标距底不超过模块自己的 `bottomThresholdPx` 时，即使已静默 `settleMs` 也继续校正。恢复收敛、超时，或因无溢出、无可用目标而结束后，只有该面板收到用户输入才恢复采集。

稳态浏览期间，`scroll-keeper` 还会持续监听已绑定视口的宽度变化（忽略高度增长、零宽折叠与 `<2px` 抖动）。在滚动采样、恢复收敛及（处于非贴底且可采集状态时的）`pointerdown` / `keydown` 预触发时，于页内内存记录视窗顶部首个可见行字符级 `Range`（跳过 `sticky`/`fixed`、隐藏节点、非元素注释节点与空白占位，无文本时退回首个可见媒体或步骤叶节点，不采集也不落盘任何消息文本）。当打开/关闭侧栏或拖拽分屏导致主视口宽度变化且已有非贴底记录时，以 `resize` 模式优先按该内存行锚点钉死视窗可见第一行（节点失效或折叠为 `0×0` 时退回 `stepIndex`/比例兜底，不触发滚顶历史翻页、不改动 `awaitingUserScroll` 与磁盘快照），并拦住伴随重排触发的漂移 `scroll` 采样。

捕获阶段会记录绑定前 80ms 扫描间隔内的输入，随后绑定时跳过该面板的自动恢复。面板外的滚轮、触控和点击不影响其他会话；面板外的滚动键只作用于路由 `focused` 的会话，即使该面板尚未绑定也会让权。

长会话先加载末尾切片（实测常见 `startIndex: -50`）。向 `top = 0` 滚动触发原生 `IntersectionObserver` 顶部哨兵，`minStepIndex` 下降代表追加了更早历史。已经在顶部时，先离开哨兵再返回以重新触发。如果视口先有溢出而步骤尚未渲染，先按位置兜底，步骤出现后仍可翻页。两次没有更早节点，或达到次数/耗时上限后，停止探测并尝试兜底。

## 保存与扩展

通过采集守卫的滚动事件立即更新页内缓存，桥接上报采用 150ms 节流和 250ms 停滚防抖。切换时卸载旧视口会补发已采集的待发进度；页面隐藏或卸载前只刷新已开始采集的视口。停止、重挂或断线重连时释放旧实例，不重新采样：通常原样补报仍绑定视口的最新快照，即使已调用过桥接；同步失败的窗口只补报待发快照。补报都保留原采集时间。

宿主按采集时间 `updatedAt` 择新并串行原子写盘。时间戳须为不超过 JS `Date` 上限的正安全整数，`scrollTop` 不得超过 `scrollHeight`，锚点索引为空或非负安全整数。无效或超前 60 秒以上的页面时间改用收到时的时间；磁盘上的有效 ISO 时间可转为毫秒时间戳。只读查询过滤损坏记录；有写权限的运行时备份原文件为 `.corrupt.<时间戳>`，再用有效记录重建状态。`scroll_keeper_clear` 先在内存登记单会话或全局清理时间并删除磁盘记录，再同步页内缓存；采集时间不晚于屏障的迟到快照不会写回。

添加模块时，在 `ModuleRegistry` 注册 `id`、不依赖外部作用域的 `factorySource`，以及可选的 `initialData(config)`、`handleBridge(type, payload, context)`、`status(config)`。页面工厂返回 `dispatch(command, payload)` 和 `dispose(republish = true)`。`dispatch` 应确认已处理的同步命令；`false`、`null` 或 `undefined` 表示未同步。`dispose` 不重新采集数据；`republish` 为 `false` 时只发送待发数据。Supervisor 不需要知道新模块的选择器；同一页面控制器统一分发 `configure`、`rescan` 和工具命令。
