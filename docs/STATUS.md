# 进行中的事

同一时间只由一个执行者修改主目录 `media-workspace` 的 `dev`。开工前登记任务，完成并提交后删行；已完成内容看提交记录和 `docs/decisions/`。

| 事项 | 谁在做 | 目录 / 分支 | 状态 | 下一步 |
|---|---|---|---|---|
| 每日 MP4 导出提速 | Codex | media-workspace / dev | 已验证，待提交 | 1120 导出 48.48 秒降至 28.86、30.23 秒，文件增至 70.8 MB |
| 每日封面选帧、测字提速 | Codex | media-workspace / dev | 已验证，待提交 | 1120 生成 40.32 秒降至 13.59 秒 |
| 工作台字幕合并与工程状态标记 | Codex | media-workspace / dev | 已验收，待提交 | 已移除每日生成按钮，保留合并与导出 |
| 修复每日工程审查发现的四个问题 | Codex | media-workspace / dev | 已验证，待提交 | 静态检查、604 项单元测试、16 项端到端测试及网页构建通过 |
| T6b 每日视频尾部与断句修正 | Codex | feat/daily-engine-fix（独立 worktree） | 进行中 | 修正并隔离验证；不合并、不推送 |
| T7 每日字幕补入口播短词 | Codex | feat/daily-extras（独立 worktree） | 进行中 | 实现并验证；不合并、不推送 |
| T8-lite 每日命令与批量生成 | Codex | feat/daily-cli（独立 worktree） | 进行中 | 实现命令并生成工程；不合并、不推送 |
| T8a 每日工程工作台 | Codex | feat/daily-cli（独立 worktree） | 进行中 | 工程列表、快捷键与三件套导出；不合并、不推送 |
