# 每日视频固定指令

默认素材目录 `~/Desktop/原片`（模板 `inputs.folder` 可覆盖），文案为 `文案.txt`，视频为 `<日期>.mp4`。工作工程、日志和中间文件只放 `~/MediaWorkspace/runs/`。

“剪辑原片文件夹”默认执行固定批次：用 `mw daily list --json` 匹配有原片的日期，按日期顺序一次调用 `mw daily <日期1> <日期2> --json`，生成待审工程后通过同一个多工程工作台打开。已有可审工程优先复用。文案支持“YYYYMMDD-标题”加逐行正文，也支持原有双行括号标题。识音疑点汇总给负责人；失败保留阶段和报错，无需自动改写文案、转码素材或重复重试。

在工作台字幕列表中，选中一句点「与下一条合并」，可在「编辑」中改字，也可撤销。审查完成后点顶栏「导出成品（三件套）」。

| 用户意图 | 命令 | 前置检查 |
|---|---|---|
| 生成 XXXX | `mw daily XXXX`，可传多个日期 | 文案日期唯一、视频可读；模板、layout、片尾、模型、两个主字体可用 |
| 看状态 | `mw daily list` | 模板和文案可读 |
| 打开 XXXX | `mw daily open XXXX` | 该日期有可读工程；5170 空闲或由本命令持有 |
| 导出 XXXX | `mw daily export XXXX` | 该日期有可读工程及封面，交付目录不存在；指定 `--replace` 才备份后替换 |

每个命令支持 `--json`。`daily export` 也可传 run 目录；单日期生成可用 `--video`、`--script` 覆盖默认路径。

绝不往原片目录写工作文件；只有 export 发布三件套，默认不覆盖已有成品。不要 push，不手动删除文件；不得修改 `schema.ts`、`ops.ts`、`validate.ts`、`compile.ts`、`store.ts`、`render.ts`、`mcp/server.ts`、`review-hook.ts`。账号 layout、样式库、outro.json、daily-template.json 只读。

生成完成后每个日期只报告一行：字幕条数、补入词、警告数、封面时间、耗时；随后列出需要人看的项目和打开命令，不贴整张字幕表。

## 处理日期批注

用户说“处理 XXXX 的批注”时，先用 `mw daily list --json` 找到该日期最新 run 的工程，再用 `mw comments <工程路径>` 读取未处理批注（`--all` 可查看全部）。逐条根据时间和内容使用现有 ops 修改；完成后用 `mw resolve <工程路径> <批注ID> --note <处理说明>` 标记已处理。逐条汇报修改；有歧义的批注不猜测，列出并询问用户。
