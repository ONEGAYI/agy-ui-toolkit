# AGY UI Toolkit 项目约定

## 定位与目录

本项目通过本机 CDP 扩展 Antigravity 桌面端 UI。首个模块 `scroll-keeper` 保存和恢复会话浏览进度，不采集消息正文。

- `src/cdp/`：发现本地端口、连接并按窗口管理 CDP 会话。
- `src/modules/`：注册 UI 模块，生成页面脚本，路由桥接消息；`scroll-keeper/` 负责纯滚动逻辑、页面状态机和记录校验；`subagent-model-badge/` 负责模型缩写解析、日志增量读取和子代理徽章挂载。
- `src/mcp/`：处理 stdio 协议与工具请求。`src/config.mjs` 和 `src/state-store.mjs` 分别负责配置、状态落盘；`src/index.mjs` 和 `src/cli.mjs` 是入口。
- `tests/`：使用 Node 原生测试运行器；仿真 DOM、本地 CDP 服务和测试目录辅助函数在 `tests/fixtures/`。
- `plugin.json`、`mcp_config.json`、`assets/`、`skills/`：插件交付内容。`scripts/` 提供本地安装入口；`docs/` 沉淀实机契约和架构。

## 开发与安全边界

- 要求 Node.js ≥22，使用 ESM、`node:*` 与全局 `fetch`、`WebSocket`。不声明第三方 npm 依赖，不执行 `npm install` / `npm ci`，不创建 `node_modules`。
- 行为变更先写能暴露问题的测试，再实现并验证。迭代运行受影响的测试，交付运行 `node --test tests/*.test.mjs`；首次全量将输出和退出码留在 `.tmp/`。
- 注入、滚动、导航和重连行为用模拟 DOM 与本地 mock CDP 测试。未经明确授权，面向实机 AGY 只运行 `node src/cli.mjs doctor`，不向正在运行的 AGY 注入代码，也不自动安装插件。面向真实插件目录的验收只用 `-DryRun`；自动化测试仅在仓库内的临时隔离目录中验证安装逻辑。
- 文本使用 UTF-8；源码标识符用英文，注释说明设计原因。保持模块边界：运行时和 CDP 层不依赖具体页面的滚动选择器。

## 提交

默认使用中文，格式为 `类型: 简述`。正文必写，说明变更和理由；涉及多个模块时分条写。未授权不提交、不推送。
