# T0003 OpenCode 中心适配器

状态　已审核

1. 目标　实现 OpenCode 中心独立模型目录与安全纯文本生成。按 AGENTS.md、docs/agents/dispatch.md 工作。
2. 输入　src/agents/types.ts、src/agents/pi.ts、src/core/models.ts、官方本机 CLI 帮助。只可通过隔离子进程核对 CLI 帮助与回环假模型。不得调用真实模型、读取生产配置、凭据或用户内容，不用裸命令派工。
3. 写入范围　只写 src/agents/opencode.ts、tests/opencode.test.ts 与本任务书状态、第 7 节。临时目录 .orca/T0003。禁止修改其他文件、装依赖、编译共享 dist、提交或另派工。
4. 正式入口　导出 createOpenCode() 返回 id 为 opencode 的 TextAgent。要求临时工作目录，禁用中心工具、项目指令、MCP、插件，禁止自动批准、转用其他智能体或在日志和代码公开私密信息。应能使用对应官方登录。无法保证时明确报告阻塞，不提供假适配器。
5. 验收　目录、完整模型 ID、取消、错误脱敏、用量、工具隔离与测试。仅运行本单测试，受阻及时报告。
6. 主验人　主控。
7. 执行报告

执行报告（2026-12-24）：

实现（`src/agents/opencode.ts`，导出 `createOpenCode()` 与默认环境实例 `opencode`）：

- 启动器只直接运行本机全局 npm 官方包 `opencode-ai` 的 `bin/opencode.exe`，校验包名、固定版本 `1.19.6`、bin 字段、常规文件与真实路径，不解释项目目录的 `.cmd/.ps1` 或脚本包装器。
- 每次调用创建受控临时 `XDG_CONFIG_HOME`、写入隔离 `opencode.json` 并同时传入 `OPENCODE_CONFIG_CONTENT`；不覆盖 HOME、USERPROFILE、XDG 数据/状态/缓存目录，使用户通过 `opencode providers login` 写入官方数据目录的登录仍可供子进程使用。适配器自身不读取登录文件、配置或凭据。
- 隔离配置只保留一个名为 `bridge` 的 primary agent：`tools: {"*": false}`、`permission` 全部 deny、固定纯文本系统提示；同时禁用 `title/summary/compaction/build/plan/explore/general` 内置 agent，`plugin: []`、`mcp: {}`、`instructions: []`，`--pure` 加 `OPENCODE_DISABLE_PROJECT_CONFIG`、`OPENCODE_DISABLE_CLAUDE_CODE*`、`OPENCODE_PURE`、`OPENCODE_DISABLE_DEFAULT_PLUGINS`、`OPENCODE_DISABLE_SHARE`、`OPENCODE_DISABLE_AUTOUPDATE`、`DO_NOT_TRACK`。不传 `--auto`，不允许转用其他智能体。
- `models()` 在空临时 cwd 中运行 `opencode models --verbose --pure`，解析“完整 ID 行 + JSON 元数据”；白名单投影 provider/model、名称、文本能力与 variants，跳过非 active、非文本输入或非法标识。暴露完整 `provider/model`（模型部分可含 `/`），档位映射到 OpenCode `--variant`，不转发供应商地址、请求头、选项或私有别名（仅当显示名与模型 ID 同文时保留）。
- `run()` 要求调用方提供真实路径一致的空绝对临时目录；先用同一隔离环境重新读取目录校验完整模型 ID 与档位，再运行 `opencode run --format json --agent bridge --model <完整ID> [--variant <档位>] --pure`，提示词只经 stdin 传递，不出现在命令行参数。
- 只接受单步 `step_start → text → step_finish(stop)` JSON 事件流；出现 `tool_use`、`error`、多步、非 stop 结束、未知事件、超限或空文本立即杀掉子进程并返回固定错误，不回传上游错误、地址或密钥。`step_finish` 的 tokens 按 `core/meter.ts` 约定归一为 `{ total, input(含缓存), output, cached, reasoning(正数时) }` 并只上报一次。
- 取消、超时、生成进程异常均映射为固定中文提示；临时配置目录、临时 cwd 与读取目录用的临时目录在 `finally` 清理。

测试（`tests/opencode.test.ts`，回环 HTTP 假 OpenAI 兼容模型，无真实模型请求）：

1. 目录与安全纯文本生成：校验完整模型 ID（含 `bridge-fixture/vendor/text-two`）、友好名与私有别名回退、档位列表、目录不泄露地址/密钥/别名；运行 `--variant high` 时请求体锁定 `model=text-one`、`reasoning_effort=high`、`tools=undefined`、提示词原文完整；无标题生成等额外请求；用量为 `{ total: 22, input: 15, output: 7, cached: 4 }`；诱饵全局配置、AGENTS/CLAUDE、插件均未加载，工作目录保持为空。
2. 拒绝与脱敏：模糊模型、目录外模型、错配档位、非法档位、`--help` 模型、非空项目目录均在请求前拒绝；Provider 400 错误只返回固定文案，不包含上游错误原文、地址或密钥。
3. 工具隔离：假模型主动返回 `write` 工具调用时请求被拒绝且不产生文件。
4. 取消：发送前取消不发请求；等待模型期间取消能杀掉子进程且工作目录保持为空。

实际命令与结果：

- `node --experimental-strip-types --test tests/opencode.test.ts`　4 项全部通过（42.7s，0 fail，0 skip）。
- `npx tsc -p . --noEmit`　本单 `opencode.ts`/测试文件无类型错误；当前全量检查因工作区并行出现的 `src/agents/dsh.ts` 两处类型错误退出非 0（非本单改动，未处理）。
- `npx prettier --write src/agents/opencode.ts tests/opencode.test.ts`　仅格式化本单两个文件。

未验证项与注意：

1. 未使用真实官方账号验证登录后的供应商模型目录与实际模型请求（任务禁止）；已通过隔离环境确认配置目录可替换且官方数据/登录目录保持不变，本机 `opencode` 为 1.19.6。
2. 仅在本机 Windows 核对；Linux/macOS 未实机验证（已按官方包 postinstall 行为使用 `bin/opencode.exe` 与各平台全局 npm 根目录）。
3. OpenCode CLI 会在其官方数据目录保存自身会话数据库/日志（沿用官方登录目录以保持登录可用），适配器不读取也不输出这些内容；是否需要后续清理会话记录待主控评估。

执行范围声明：只修改 `src/agents/opencode.ts`、`tests/opencode.test.ts` 与本任务书状态及第 7 节；临时探索脚本与输出在 `.orca/T0003`；未修改其他文件、未装依赖、未编译共享 dist、未提交、未另派工、未调用真实模型、未读取生产配置或凭据。

主验结论　复核了安装包入口、禁用工具配置和模型目录。中心可读取 9 个模型，其中 4 个提供强度。保留官方数据目录的记录边界已告知用户。
