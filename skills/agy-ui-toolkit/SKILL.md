---
name: agy-ui-toolkit
description: 查看 Antigravity 滚动恢复与子代理真实模型徽章状态，调整模块参数，或排查本机 CDP 连接时使用。
---

# AGY UI Toolkit

先调用 `toolkit_status`：`cdp.connectedTargets` 只列出连接仍打开、当前页面已确认挂载的主 UI 窗口。`modules.scroll-keeper.savedConversations` 是磁盘中的有效记录数；`modules.subagent-model-badge` 返回当前追踪的子代理数、已解析模型数和轮询状态。

## 调整模块行为

调用 `toolkit_configure` 并传 `{}` 可以查看当前配置。更改时只传需要更新的字段。例如，想保留滚动恢复但不自动加载更早消息：

```json
{"modules":{"scroll-keeper":{"autoPaginateHistory":false}}}
```

- `modules.scroll-keeper`：`enabled` 控制启用；`bottomThresholdPx` 是贴底阈值；`maxSavedConversations` 限定保留数量；`restoreWindowMs` 和 `settleMs` 控制恢复与收敛窗口；`autoPaginateHistory`、`maxPaginateSteps`、`paginateTimeoutMs` 控制历史翻页。时间单位为毫秒。`settleMs` 不得大于 `restoreWindowMs`；目标仍在贴底阈值内时，不会因达到 `settleMs` 提前结束恢复。
- `modules.subagent-model-badge`：`enabled` 控制启用；`pollIntervalMs` 控制活跃子代理 `transcript.jsonl` 增量检查间隔（毫秒，默认 `1500`，无可见子代理时不轮询）；`showFullView` 控制是否在子代理「完整视图」底部也挂载徽章（默认 `true`，不影响主会话原生模型选择器）。

更改配置或清理缓存后查看 `sync`：`total` 为本轮尝试数，`synced` 为成功数，`failedTargetIds` 是本轮未同步的窗口。窗口后续导航或 CDP 重新发现时会补同步。改变端口来源时，摘要按新端口的候选窗口统计。

## 查询或清理

- `scroll_keeper_list` 返回滚动位置记录列表，可传 `cascadeId` 过滤。
- 清理已指定的会话用 `scroll_keeper_clear {"cascadeId":"<id>"}`；只有用户要求清理全部时才用 `{"all":true}`。工具先删除磁盘数据，再同步在线缓存。清理前采集的迟到快照不会写回，之后的新滚动可以重新保存。
- MCP 不可用时，在仓库或已安装插件的根目录运行 `node src/cli.mjs list --json`。停止在线服务后，可运行 `node src/cli.mjs clear --cascade-id <id>` 或 `node src/cli.mjs clear --all` 清磁盘。

## 排查 CDP

1. 运行 `node src/cli.mjs doctor` 检查 Node、数据目录、端口和候选。该命令不写盘、不连接 WebSocket；候选数不等于已通过 DOM 验证的窗口数。
2. 检查 `%APPDATA%\Antigravity\DevToolsActivePort` 和 AGY 启动参数 `--remote-debugging-port=0`。仅当端口来源确实不同，才用 `toolkit_configure` 设置 `cdpPortOverride` 或 `activePortFileOverride`。
3. 服务已经启用且需要重连时，调用 `toolkit_reattach`，再查看 `toolkit_status`。`node src/cli.mjs run` 会主动注入脚本，只在用户允许独立调试且 MCP 未运行时使用。
