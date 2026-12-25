# T0008 推理强度、图片、附件与恢复

状态　已随 0.14.2 发布

1. 目标　Pi Chat 使用中心模型时，体验尽量与本机一致。可以选用 Ultra 和 Persistent，发送图片和附件，并恢复历史会话。
2. 输入　用户提出的四项限制、0.14.1 的实现、已安装的 Orca 1.4.322、Codex CLI 0.177.4 和 Pi 1.8.0。
3. 写入范围　`src/core`、`src/native`、`src/agents`、`src/antigravity`、`src/ui`、`launcher`、联调脚本、测试和文档。版本、提交、发布和重载不在本单范围。
4. 正式入口　工作机的 Pi Chat、`orca agent launch` 和 `orca orchestration worker-start`，以及「工作机 → 更多 → 清除聊天记录」。
5. 验收与隔离条件　子任务和附件只在工作机处理。旧版中心和旧版工作机保持原有行为。全部构建和宿主测试在仓库的隔离副本中运行，使用临时配置、回环端口、模拟模型和一次性签名密钥。
6. 主验人　主控。
7. 执行报告

**原因**

- Orca 的 Pi 窗口只有七档强度，Ultra 和 Persistent 放不进去。中心也不处理子线程的命令和审批。
- 两端的消息只有 24000 字符以内的纯文本，没有图片通道。
- 中心使用临时线程，工作机不写会话文件，窗口关闭后没有可恢复的内容。

**结果**

- Ultra 和 Persistent 是单独的模型条目。Ultra 的子任务在工作机执行，审批依次显示，Orca 聊天里出现子任务条目。
- Codex、Claude、Gemini、Antigravity，以及声明支持图片的 Pi、Kimi 模型可以接收图片。过大的图片由启动器缩小。其他服务提示换模型。
- 文本附件随消息发送，过长时截断并给出路径。二进制文件只给出路径。
- 聊天记录以明文写入工作机的 Pi 目录。Codex 恢复中心保存的完整线程，其他服务补发最近的对话和工具结果摘要。
- 可以在「工作机」页清除本机记录和中心保存的线程。中心离线时，重连后补做。

**隔离副本中的复验**

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build`、`orca plugin validate` 和 `check` | 通过。六个平台的启动器均可编译，只在 Windows x64 上运行过 |
| `node --experimental-strip-types --test --test-concurrency=4 "tests/*.test.ts"` | 404 项通过 |
| `orca plugin test .orca/verify --json` | 36 项通过 |
| `scripts/smoke.ts`、`scripts/chat-smoke.ts`、`scripts/package.test.mjs` | 通过 |
| `scripts/run-native-smoke.mjs` | 通过，隔离的 Orca 1.4.322。退出并重新启动后，同一个聊天恢复了原线程 |
| `scripts/direct-host-probe.mjs`、`scripts/worker-host-probe.mjs` | 通过 |
| `scripts/update-host-probe.mjs` | 通过，一次性密钥签名 |
| `scripts/smoke.ts` 与 0.14.1 源码混用 | 通过。新工作机配旧中心、旧工作机配新中心各一次 |

发布后，两端文件夹安装已更新到 0.14.2，插件状态为运行中。

联调中发现并修正两处问题。

- Orca 换到 Ultra 条目后仍会发送之前保存的档位。插件原先返回错误，Orca 随即放弃整条消息。现在与 Pi 一样忽略。
- `src/panel.check.ts` 的会话样例含 `undefined`，`several` 和 `approval` 两个场景一直没有真正渲染。

**使用条件**

- 两端都升级后才能使用图片、完整恢复和 Ultra。升级前的聊天没有保存，不能恢复。
- 完整恢复要求中心保存 Codex 线程，它们会出现在中心自己的 Codex 历史里。从中心移除设备不会删除这些线程。
- 逐次审批时，Codex 子任务只能执行命令，不能提出文件修改。
- WebP 图片不能缩小，超过单张限额时会提示。

**未验证**

- 真实账号、双机网络和可见桌面渲染。
- 真实模型是否按预期分派子任务，以及 Persistent 的长时间运行。
- 各服务真实账号对图片的接受情况，包括 Kimi 目录里声明图片能力的字段。
- macOS 和 Linux 上的启动器与缩图。
