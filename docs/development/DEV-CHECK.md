# 提交前门禁

提交前运行：

```bash
node scripts/dev-check.mjs
```

脚本只读，不修改文件、不创建提交。逐项输出 PASS / WARN / FAIL，任一 FAIL 时以非 0 退出。

## 检查项

- 分支：当前分支必须是 `main` 或 `feature|fix|docs/<short>`。
- 工作区：有未提交改动时告警；有与本次任务无关的文件应清理后再提交。
- 测试：运行 `npm test`（可用 `DSH_INSTALL_DIR` 覆盖解析器目标）。
- 图分析：优先提示用 GitNexus MCP `detect_changes`；若本机 CLI 可用则执行 `node .gitnexus/run.cjs detect-changes`；没有工具时明确标记未执行，禁止宣称通过。

## 失败处理

- 测试失败：修复后重跑，不得跳过。
- 图分析未执行：安装/连接 GitNexus 或显式说明未检查，提交标题注明风险。
- 非允许分支：切回 main 或改用规范短期分支名。