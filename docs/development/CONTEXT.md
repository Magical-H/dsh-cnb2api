# 项目上下文与交接

> 给所有会话与 Agent 使用：接手任务前先读本文，确认架构、接口、状态与交接格式。本文只描述仓库内可见事实，本机工具与路径由本机全局约定承载。

## 1. 项目一句话

dsh-cnb2api 是 DSH 插件：把 CNB 工作区里的 cnb2api 网关包装成地址固定的 OpenAI 兼容供应商，自动跟随工作区漂移、按需重启，并显示额度与核时。

## 2. 代码分层

每层只依赖其下层；改动前按 `AGENTS.md` 的 GitNexus 规则做影响分析。

| 文件 | 职责 |
|---|---|
| `lib/address.mjs` | 地址识别、打码与仓库写法归一 |
| `lib/quota.mjs` | 三个额度接口合并为一笔账 |
| `lib/state.mjs` | 原始事实映射为状态码、徽标与动作 |
| `lib/monitor.mjs` | 单账号巡检与启动（冷却、额度判定） |
| `lib/gateway.mjs` | 固定端口网关：鉴权、流式转发、故障转移 |
| `lib/models.mjs` | 模型清单与账号可用性排序 |
| `lib/publish.mjs` | 写入/撤出官方供应商配置 |
| `lib/index.mjs` | DSH 接入：工具、路由、配置对账与发布 |
| `ui/client.js` | 状态面板、配置表单、悬浮球 |

## 3. 对外接口速查

### Agent 工具

- `cnb2api_status`：查看账号状态与额度。
- `cnb2api_start`：启动指定账号工作区。
- `cnb2api_quota`：查询组织 AI credits 与核时。

### HTTP 路由（本机网关侧）

- `GET /cnb2api/status`、`POST /cnb2api/start`、`GET /cnb2api/diagnose`。
- `POST /cnb2api/login/{token,orgs,repos,proxy-key,repo-scopes}`。
- `POST /cnb2api/backup/{export,import,webdav}`。

### 配置链路

设置页只接受 `.volatile()` 字段写入；`apply()` 按配置指纹对账：新增账号启动巡检、移除账号停止定时器、换凭据作废旧地址。首次打开插件页或 `/status` 时由 HTTP 请求发起供应商写入（避免 HMR 事务嵌套）。

## 4. 开发状态

### 已开发

- 固定网关、状态跟随、按需启动、多账号切换与故障转移。
- 额度/核时显示、凭证登录与权限提示、账号备份/还原（本地 + WebDAV）。
- dsh-Go 原生界面、配置就地生效、18 个测试文件。

### 待开发 / 待评估

- 暂无已登记项；新需求先在共享任务板或交接记录中登记，再按 `BRANCHING.md` 开工。

### 已知坑

- 多账号指向同一仓库时共用工作区；PROXY_KEY 按仓库保存。
- 冷启动 30–90 秒；升级时 HMR 可能中断一次对话。
- `dist/` 为本地构建产物，不入库；构建前清空，只保留本次产物。

## 5. 交接模板

每个会话/任务结束时，在共享任务板或提交正文写清：

```text
任务：<做了什么>
作用域：<修改的文件/模块>
验证：<测试命令与结果、实机检查>
遗留：<未完成项、风险、下一步>
```

新会话接手：先读 `README.md` 的开发章节 + 本文 + `BRANCHING.md` + `DEV-CHECK.md`，再按 GitNexus 规则做影响分析。