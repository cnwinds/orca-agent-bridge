# T0002 智能体清单和接入能力

状态　已审核

1. 目标　核查设备桥尚未覆盖的 Claude、Gemini、Kimi、Kiro、OpenCode、DSH 六个智能体。按 AGENTS.md 和 docs/agents/dispatch.md 工作。
2. 输入　当前 Orca 安装版、.orca/orca-ref 参考源、Orca agent installed 和模型目录，以及各 CLI 本机帮助。只读公开产品代码和帮助，禁读用户账号、设置和凭据。不要向在线模型发送请求。不得用裸命令派工。
3. 写入范围　只改本任务书状态和第 7 节。临时文件可放 .orca/T0002。禁止修改生产配置、装依赖、编译、提交或另派工。
4. 正式入口　提供各自原生 Chat 可用性、原生协议、模型枚举、纯文本无工具模式可行性，重点给出 Claude、Gemini、Kimi、Kiro 的确切证据，确认旧参考源和当前版本差异。不要记录用户路径、密钥或自定义 ID。
5. 验收　给出可复查的结论和未验证项。只做短时核对，超过三分钟请先报阶段结论。
6. 主验人　主控。
7. 执行报告

结论（2026-12-24，本机核对，未发在线模型请求，未读账号与凭据）：

| 智能体 | 原生 Chat | 原生协议 | 模型枚举 | 纯文本无工具 | 本机版本 |
| --- | --- | --- | --- | --- | --- |
| Claude | 有，内置结构化会话（claude/codex 为仅有的两个内置 provider） | Claude Code stream-json 控制协议 | 可用：`orca agent models --agent claude` 返回 probe 目录（含默认模型与 low–max 强度） | 可行：`--tools ""` 即无工具，另有 `--permission-mode dontAsk`、`--disallowedTools`、`--strict-mcp-config`、`--restricted`、`--no-session-persistence` | claude 2.1.347 |
| Gemini | 有，ACP | `gemini --acp --approval-mode default`（Orca 规格原文） | CLI 目录不可用（`orca agent models` 拒绝，kind unavailable：仅登录会话内可列）；应用内用固定种子目录 | 部分可行：`--approval-mode plan` 只读模式 + `-p` 无头，无直接“全工具禁用”开关 | gemini 0.32.1，低于 Orca 最低 0.68.0，原生 Chat 会被版本门拒绝 |
| Kimi | 有，ACP | `kimi acp`（stdio ACP，帮助原文“Run kimi-code as an ACP server over stdio”） | `orca agent models` 拒绝（目录靠 Orca 的一次性列目录会话，kind session）；模型来自 KIMI_CODE_HOME 下 config.toml | 未证实：帮助无全工具禁用开关；有 `--plan`、`--yolo/--auto`、`--agent/--agent-file` 档案（能否 tools 为空未验证） | kimi 2.10.0 ≥ 最低 2.5.0 |
| Kiro | 有，ACP | `kiro-cli acp --agent-engine v3 --auth-method cli`（本机 `kiro-cli acp --help` 证实两参数存在；终端命令 `kiro-cli chat --tui` 不提供 ACP） | Orca 用 `kiro-cli chat --list-models --format json`（本机参数有效）；本机未登录，仅返回“Not logged in”，实际目录未取得 | 阻塞：v3 引擎拒绝 v2 信任标志（Orca 注释原文），ACP 下无禁用工具参数，只能逐项审批；chat 模式有 `--trust-tools=`（清空）但属 v2 路径且与 ACP 规格不符 | kiro-cli 3.13.0 ≥ 最低 3.1.0 |
| OpenCode | 有，ACP（1.x/2.x 两条规格） | `opencode acp`（本机顶级帮助可见该子命令），env `OPENCODE_CLIENT=acp` | 可用：`orca agent models --agent opencode` 返回 probe 目录；1.x 走 CLI 列表参数，2.x 走一次性会话 | 部分可行：`run` 有 `--agent`（可指向自定档案）、`--pure`（不加载外部插件），帮助无全工具禁用开关 | opencode 1.19.6 ≥ 最低 1.18.31（2.x 线 2.0.14）；opencode2 未装 |
| DSH | 有，ACP | `dsh --profile acp`（Orca 规格原文；终端命令 `dsh-tui` 不提供 ACP） | 本机 `orca agent models --agent dsh` 返回 live-session 目录（实际标识不入库） | 本机不可验证：官方 DeepSeek Harness CLI 未安装，PATH 上的 `dsh`/`dsh-tui` 是本机既有的 Zulu 适配器，Orca 规格中有 toolFreeSessionStoreArgs 说明官方支持无工具会话 | 官方 CLI 缺失；shim 自报 1.8.1 |

重点证据（均可复查）：

- Claude　Orca 侧 `src/shared/agent-session/options/model-catalog/claude-model-list-probe.ts`（ref 与安装版一致）：模型经 `claude -p --input-format stream-json --output-format stream-json --verbose` 加 stdin 控制帧 `control_request/list_models` 读取，不发 API 轮；无工具文本生成在 `claude-background-run-isolation.ts` 用 `--tools`（空）、`--disallowedTools`、`--permission-mode dontAsk`。本机 `claude --help` 原文含 `--tools <tools...>`（“\"\" for none”）与 `--effort`、`--restricted`。强度 low/medium/high/xhigh/max，默认 high。
- Gemini　Orca 规格 `src/main/gemini/gemini-acp-launch-spec.ts`：args `['--acp','--approval-mode','default']`、env `NO_BROWSER=true`、最低 0.68.0（0.68.0 才会在 session/load 后完成回放）、modelDiscovery kind `unavailable`（原文“Gemini lists its models only inside a signed-in session”）、keepsEverySession。种子目录 5 条（gemini-3.1-pro-preview 等，产品常量）。本机帮助显示 ACP 参数名为 `--experimental-acp`，与 Orca 传入的 `--acp` 是否为别名未验证（本机 0.32.1 本就低于版本门，原生 Chat 不放行）。
- Kimi　Orca 规格 `src/main/kimi/kimi-acp-launch-spec.ts`：args `['acp']`、env `KIMI_CODE_NO_AUTO_UPDATE=1`、账户绑定 KIMI_CODE_HOME（.kimi-code）、最低 2.5.0、permissionModeConfig ask→default、auto→yolo、full-access→auto（原文注明其 ACP 语义互换：yolo 仍对高危命令询问、auto 从不询问）、modelDiscovery kind `session`（列目录会话用后即删）。本机 `kimi --help` 证实 `acp` 子命令、`-p` 单发（`--output-format text|stream-json`）、`-m` 别名、`provider`/`session` 非交互管理、`login` 设备码流程。
- Kiro　Orca 规格 `src/main/kiro/kiro-acp-launch-spec.ts` 与 `acp-chat-command-display.ts`：命令固定 `kiro-cli acp --agent-engine v3 --auth-method cli`（`ignoreAgentCommandSetting`），账户绑定 KIRO_HOME（.kiro），最低 3.1.0（“V3 before 2.31 ignores KIRO_HOME”），模型枚举 `KIRO_MODEL_LISTING_ARGS = ['chat','--list-models','--format','json']`（“Lists the account's models without starting the V3 engine”），AUTO 模型 `auto`，其他模型的强度标注为 chat-only 未证实。本机 `kiro-cli acp --help` 存在且含 `--agent-engine`/`--auth-method`；`chat --list-models --format json` 未登录被拒。
- OpenCode　Orca 规格 `acp-launch-registry.ts`：1.x/2.x 共用 `opencode acp` 型启动，env `OPENCODE_ENABLE_QUESTION_TOOL=false`，1.x 目录走 CLI 列表参数（<2.0.0），2.x 走一次性会话；最低 1.18.31 / 2.0.14。本机帮助证实 `opencode acp`、`opencode models [provider]`、`run -m provider/model --variant（推理档） --format json --pure`。
- DSH　Orca 规格 `src/main/dsh/dsh-acp-launch-spec.ts`：命令 `dsh --profile acp`、最低 0.2.0、目录 kind session 且 listsOnDemand、在私有文件夹用 `--patch` 重定向会话存储、含 `toolFreeSessionStoreArgs`；指令经 Cordis `--patch` 插件注入并强制 sandbox/approval 不高于约定。本机官方安装目录不存在（两处标准路径均无）。

旧参考源与当前版本：

- `.orca/orca-ref` 为 Orca v1.4.318 源（docs/原生会话窗可行性.md 注明），安装版为 1.4.320。逐文件语义比对六智能体相关模块：TUI 配置（tui-agent-config）、ACP 启动规格（kimi/kiro/gemini/dsh/opencode）、目录 provider（claude-codex/gemini-cursor/dsh/opencode）、Claude 模型探测，均无差异（差异仅为编译去注释与格式）。
- `orca agent models --agent <id>` 对 gemini/kimi/kiro 报 “does not support --model at launch”，源于该 CLI 仅放行 `supportsWorkerLaunchPreferences` 的目录（claude/codex/dsh/opencode 有，gemini/kimi/kiro 无）；这不代表原生 Chat 不能枚举模型，三者走会话内/命令/种子路径。orchestration worker-start `--model` 对这三者同样不可用，派工通道注意。
- 本机智能体清单 `orca agent installed` 十项齐全：claude、codex、opencode、pi、gemini、antigravity、kiro、cursor、kimi、dsh（DeepSeek Harness）。

未验证项：

1. Gemini：`--acp` 在 ≥0.68.0 上的实际行为、登录会话内的真实模型列表（本机 0.32.1 低于版本门且未登录）。`--experimental-acp` 与 `--acp` 的关系。
2. Kimi：无工具会话能否通过 `--agent/--agent-file` 档案实现（tools 清空）；列目录会话的实际输出（需登录状态，未发真实请求）。
3. Kiro：v3 ACP 下逐项审批作为文本降级的可行性；`chat --list-models` 的实际 JSON（需登录）。
4. OpenCode：自定 agent 档案能否 tools 全关（帮助未见开关，需查官方文档或实测回环）。
5. DSH：官方 CLI 全部结论（协议、目录、无工具）在本机均不可验证，需先安装官方 DeepSeek Harness；本机的自建包装器实际调用 Zulu，不代表官方 DSH。
6. 各 CLI 真实账号下的登录、额度与扣费未触碰。

执行范围声明：只改本任务书状态与第 7 节；临时产物在 .orca/T0002（asar 提取副本与帮助输出），未改生产配置、未装依赖、未编译、未提交、未派工、未发在线模型请求。

主验结论　已复核本机包装器源码、安装版窗口命令处理和隔离宿主行为。修正了最初对 DSH 包装器来源的判断。DSH 和 Kiro 原生窗口忽略命令覆盖，扩展目录统一通过 Pi Chat。
