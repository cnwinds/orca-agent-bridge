# T0006 统一 Pi Chat 与界面重构

状态　已审核

1. 目标　全部中心模型进入工作机的一个 Pi Chat。解决模型把工具调用当作正文输出、工具未执行的问题。重做面板，减少重复信息和设置层级。
2. 输入　DeepSeek V4.1 Flash 在 Pi Chat 中显示 DSML 原文的问题记录、0.12.0 的四套窗口协议和文本工具约定、已安装的 Orca 1.4.320 与 Pi 1.8.0。
3. 写入范围　`src/agents`、`src/native`、`src/core`、`src/ui`、`launcher`、联调脚本、测试、发布工作流的测试清单和文档。保留工作区原有的未提交改动。版本、提交、发布和重载不在本单范围。
4. 正式入口　工作机的 Pi Chat 和插件的「工作机」「中心」页。
5. 验收与隔离条件　线协议兼容 0.3.0、0.4.0 和 0.4.1 的中心。漏出的工具标记不显示、不解析、不执行。旧版接管过的命令自动还原，手动改过的保留。全部测试在仓库的隔离副本中运行，使用临时配置、回环端口和模拟模型。
6. 主验人　主控。
7. 执行报告

**原因**　0.12.0 对非 Codex 模型关闭原生工具，要求输出统一的 JSON。模型改用训练时的格式后，设备桥把它当作最终答复。属于接入设计问题，逐个模型解析会不断增加格式，也有误执行正文内容的风险。

**结果**

- Pi、Claude、OpenCode、Gemini 和 Kimi 改用各自的原生工具通道。Cursor、DSH 和 Kiro 保留文本约定，并拦截漏出的标记。
- 工作机只接管 Pi 的 Command，同一窗口可换模型、强度和服务。删除 Codex、Cursor、Antigravity 的窗口协议及其测试脚本。
- 完全访问改为按项目记录，旧授权不沿用。中心新开放服务后需重新确认。
- 面板源码拆到 `src/ui`，发布时仍合并为一个文件，签名文件清单不变。

**隔离副本中的复验**

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build`、`orca plugin validate` 和 `check` | 通过 |
| `node --experimental-strip-types --test --test-concurrency=4 tests/*.test.ts` | 363 项通过 |
| `orca plugin test .orca/verify --json` | 34 项通过 |
| `scripts/smoke.ts`、`scripts/package.test.mjs` | 通过，使用真实 Codex 进程和真实启动器 |
| `scripts/run-native-smoke.mjs` | 通过，隔离的 Orca 1.4.320，Codex 两种选择各两轮 |
| `scripts/direct-host-probe.mjs` | 通过，真实 Pi CLI 先漏出 DSML，再正常调用工具。Cursor 使用模拟适配器 |
| `scripts/update-host-probe.mjs` | 通过，一次性密钥签名。之后只调整了模型名称函数和文案，未再次运行 |

**未验证**

- 真实 DeepSeek 供应商是否返回标准工具调用。拦截和重试已用模拟响应验证。
- Gemini 和 Kimi 的真实接口。Cursor、DSH 和 Kiro 能否安全地只接入外部工具。
- 真实账号、双机网络、可见桌面渲染和实际扣费。
- 单元测试满并发时，`tests/pi.test.ts` 和 `tests/opencode.test.ts` 曾偶发失败，单独运行和限制为 4 个并发时通过。
