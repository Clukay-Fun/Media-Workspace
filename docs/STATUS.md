# 进行中的事

同一时间只由一个执行者修改主目录 `media-workspace` 的 `dev`。开工前登记任务，完成并提交后删行；已完成内容看提交记录和 `docs/decisions/`。

| 事项 | 谁在做 | 目录 / 分支 | 状态 | 下一步 |
|---|---|---|---|---|
| 每日批量原片直读与封面边界 | Codex | dev | 已验证，待提交 | 两条原件一次生成共 41.52 秒 |
| T6b 每日视频尾部与断句修正 | Codex | feat/daily-engine-fix（独立 worktree） | 进行中 | 修正并隔离验证；不合并、不推送 |
| T7 每日字幕补入口播短词 | Codex | feat/daily-extras（独立 worktree） | 进行中 | 实现并验证；不合并、不推送 |
| T8-lite 每日命令与批量生成 | Codex | feat/daily-cli（独立 worktree） | 进行中 | 实现命令并生成工程；不合并、不推送 |
| T8a 每日工程工作台 | Codex | feat/daily-cli（独立 worktree） | 进行中 | 工程列表、快捷键与三件套导出；不合并、不推送 |
