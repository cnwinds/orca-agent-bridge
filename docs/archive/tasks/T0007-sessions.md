# T0007 多会话与命令行启动的任务

状态　已随 0.14.0 发布

1. 目标　一台工作机可以像本机 Pi 一样同时进行多个会话。`orca orchestration worker-start` 等命令启动的 Pi 会话也能使用中心模型。
2. 输入　用户提出的两项要求和 `worker-start` 示例、0.13.0 的单会话实现、已安装的 Orca 1.4.322。
3. 写入范围　`src/core`、`src/native`、`src/ui`、`src/agents/claude.ts`、`launcher`、联调脚本、测试和文档。保留看板原有的未提交改动。版本、提交、发布和重载不在本单范围。
4. 正式入口　工作机的 Pi Chat、`orca agent launch` 和 `orca orchestration worker-start`，以及插件的「工作机」页。
5. 验收与隔离条件　多个会话分处不同项目并同时执行，目录、审批、停止和权限互不影响。旧版中心仍可单会话使用。全部构建和宿主测试在仓库的隔离副本中运行，使用临时配置、回环端口和模拟模型。
6. 主验人　主控。
7. 执行报告

**原因**　工作机只保存一个会话，并绑定侧栏当前项目。启动器和本机连接也要求窗口目录与该项目一致，因此第二个窗口、其他项目的窗口和命令行任务都会被拒绝。

**结果**

- 每个窗口对应一个独立会话，按启动目录确认所属项目。切换侧栏项目不影响进行中的会话。
- 中心公布每台工作机 8 个会话的上限。达到上限时接替空闲最久的会话，全部在忙时拒绝。单个会话出错不影响同一连接上的其他会话。
- 「工作机」页逐个列出会话的进度、审批和停止按钮。完全访问仍按项目记录，改动只结束该项目的会话。
- `--model` 可写 `服务/原模型 ID`。工具里的 `orca` 命令连接同一个 Orca，worker 可以上报结果。
- Orca 以终端方式打开 Pi 时，启动器提示改为聊天。

**隔离副本中的复验**

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build`、`orca plugin validate` 和 `check` | 通过 |
| `node --experimental-strip-types --test --test-concurrency=4 tests/*.test.ts` | 371 项通过，在仓库中运行，不生成构建产物 |
| `orca plugin test .orca/verify --json` | 通过 |
| `scripts/smoke.ts`、`scripts/package.test.mjs` | 通过，含两个窗口同时执行 |
| `scripts/run-native-smoke.mjs` | 通过，隔离的 Orca 1.4.322 |
| `scripts/direct-host-probe.mjs` | 通过，Pi 与 Cursor 各两轮 |
| `scripts/worker-host-probe.mjs` | 通过。一个 Pi Chat 与两个 `worker-start` 任务同时执行，分别使用 Pi 的模型和 `dsh/模型 ID`，主控收到两份 `worker_done` |
| `scripts/update-host-probe.mjs` | 通过，一次性密钥签名 |

发布后，本机文件夹安装已更新到 0.14.0，插件状态为运行中。

**使用条件**

- Orca 会直接拒绝不带来源的模型 ID，插件收不到这类请求。
- Orca 需以聊天方式打开 Pi。无人值守的任务需要为项目开启完全访问。
- 两端都升级后才能同时进行多个会话。

**未验证**

- 真实账号、双机网络、可见桌面渲染和多个会话同时进行时的供应商限速。
- 逐次审批的沙箱里，`orca` 上报命令能否连接 Orca。
- 单元测试满并发并与冒烟同时运行时，OpenCode 用例失败过一次。单独运行三次和限制为 4 个并发时通过。
