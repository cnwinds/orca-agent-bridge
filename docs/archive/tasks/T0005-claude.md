# T0005 Claude 中心适配器

状态　已审核

1. 目标　实现 Claude Code 纯文本适配器。按 AGENTS.md 和 docs/agents/dispatch.md 工作。
2. 输入　src/agents/types.ts、src/agents/pi.ts、src/core/models.ts，系统已安装的 Claude Code 2.1.347 的 --help，orca agent models --agent claude --environment local --json 可读模型列表。只准用 CLI 查询帮助、模型目录或在隔离的假登录下回环测试，不得发任何真实模型请求，不读生产账号文件。
3. 写入范围　只写 src/agents/claude.ts、tests/claude.test.ts 和本任务书状态与第 7 节，临时文件限 .orca/T0005。不得安装依赖、编译、提交或另派工。
4. 正式入口　导出 createClaude() 返回 id 为 claude 的 TextAgent。优先复用现有登录，临时 cwd、禁用设置来源和钩子、工具、MCP、指令与持久会话，--tools 空串、--strict-mcp-config、--disable-slash-commands、--settings 禁用全部钩子，stdin 送文本，JSON 输出。模型需要真实来源，勿泄漏登录、用户目录等。未能隔离则明确阻塞，不允许其他智能体代用。
5. 验收　列模型、选模型、工具隔离、取消、错误脱敏、用量，运行本单测试。
6. 主验人　主控。尽快完成，先实现再补用例，5 分钟内交付初版，有阻塞马上说明。
7. 执行报告

完成内容（2026-12-24）：

- 新增 `src/agents/claude.ts`，导出 `createClaude(environment?, launcher?)` 与 `claude` 实例，`id` 为 `claude`、`name` 为 `Claude`。未改动中心装配、协议或其他适配器。
- 列模型：先校验本机 Claude Code 版本为 2.1.347，再以隔离参数运行 `claude -p --input-format stream-json --output-format stream-json --verbose`，通过 stdin `control_request/list_models` 读取真实目录，不发模型请求；模型值、解析模型、显示名和强度档位均来自 CLI 返回，不内置种子模型。解析后关闭临时进程并清理临时 cwd。
- 选模型：目录以 CLI 返回的解析模型和别名去重整理；`run` 仅接受最近一次 `models()` 目录中的模型与已列强度，拒绝目录外模型、参数注入和非空 cwd。执行时 stdin 传纯文本，`--output-format json`，按选定模型和可选 `--effort` 启动，并核对结果中的 `modelUsage`。
- 隔离：使用独立空临时 cwd；保留中心现有登录相关环境（HOME/USERPROFILE/APPDATA/LOCALAPPDATA、CLAUDE_CONFIG_DIR 及 Anthropic 认证/网关/代理变量），不复制或读取凭据。固定传 `--tools ""`、`--strict-mcp-config`、`--disable-slash-commands`、`--no-session-persistence`、`--setting-sources ""`、`--settings '{"disableAllHooks":true}'`、`--safe-mode`、`--permission-mode dontAsk`、`--permission-prompts none`、`--no-chrome`，并关闭非必要流量、遥测和自动更新。
- 结果与用量：输出必须是成功 `result`，校验单轮、无权限拒绝、无子代理；按 Claude usage 字段计算 `total/input/output/cached/reasoning`，仅在成功结果回报一次；上游错误、CLI 异常和取消均返回固定中文提示，不转发 stderr/stdout 原文、登录信息或路径。
- 取消：发送前及等待模型期间均可取消，取消后终止子进程并拒绝请求；模型目录查询与单次请求各有超时。
- 测试：新增 `tests/claude.test.ts`，共 6 项。主要用例在隔离的临时 HOME/CLAUDE_CONFIG_DIR、假 API Key、回环 HTTP 服务器下运行真实 Claude Code 2.1.347，覆盖真实列模型（零上游请求）、别名/默认模型选择、标准输入与 JSON 输出、工具/指令/钩子/MCP/持久会话隔离、用量回报、非法模型与强度拒绝、上游错误脱敏、等待模型期间取消；另用注入的 Node 假 CLI 覆盖 `modelUsage` 不一致拒绝与缺省缓存用量的精确回报。未发任何真实模型请求，未读取生产账号文件。

验证命令与结果：

- `claude --help`、`claude --version`：确认本机 Claude Code 为 2.1.347 及隔离参数可用。
- `orca agent models --agent claude --environment local --json`：核对可读模型目录结构，未写入固定种子或私有 ID。
- `node --experimental-strip-types --test tests/claude.test.ts`：6 项通过，0 失败，0 跳过（约 5.9 秒）。
- 临时探针脚本仅位于 `.orca/T0005`；未安装依赖、未编译、未提交、未另派工，未改动其他文件。

未验证项与阻塞：

- 按任务限制未使用真实登录或真实模型请求；真实账号登录可用性、真实配额与扣费未触碰。生产路径复用现有登录环境的逻辑由代码与回环假登录路径验证。
- 仅在 Windows 上实测；非 Windows 启动器搜索路径未实机运行。
- 版本按任务输入固定为 2.1.347；升级 Claude Code 后需重新核对版本与隔离参数。
- 上游在响应体中擅自更换模型时，Claude CLI 仍以请求模型写入 `modelUsage`，适配器无法从结果侧识别该情况；已验证请求侧模型与强度透传，以及 CLI 回报模型不一致时的拒绝。
- 无阻塞。

主验结论　复核隔离参数、目录 ID 和用量校验。中心可读取 8 个模型。适配器按连接复用，避免跨设备目录覆盖。
