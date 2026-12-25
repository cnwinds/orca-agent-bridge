# Orca Agent Bridge · 个人设备桥

[下载最新正式版](https://github.com/cnwinds/orca-agent-bridge/releases/latest) · [发布记录](https://github.com/cnwinds/orca-agent-bridge/releases)

在家里或公司的 Orca 里，用一个 **Pi Chat** 使用个人中心的全部模型。中心保存登录和额度，决定每台电脑能用哪些模型。读写文件和执行命令都在你面前这台电脑上进行。

工作机只需安装插件并配对，不用登录中心账号，也不用安装 Pi、Codex CLI 或 Node.js。

> 本文对应 0.14.2。从旧版升级请先看[升级须知](#升级须知)。请先用没有敏感资料的测试目录试用，已验证的范围见[联调与验收](docs/联调与验收.md)。

## 三步开始

1. **安装**　两台电脑都用 Orca 1.4.318 或兼容的更新版。打开「设置 → 插件 → 添加插件 → Git URL」，粘贴 `https://github.com/cnwinds/orca-agent-bridge`，核对发布者 `cnwinds` 后启用。
2. **配对**　在中心打开「个人设备桥 → 中心」，点「启动中心」，再点「添加」生成邀请。把邀请粘贴到另一台电脑的「工作机」页，点「连接」。两边显示的六位号码一致时，在中心点「号码一致，允许」。
3. **开放模型**　允许后会进入这台设备的页面。选择要开放的服务和模型，保存。

之后在工作机打开项目，**新建 Pi Chat**，选择带 🔗 的模型就能开始。

## 日常使用

所有中心模型都在同一个 Pi Chat 里。Pi 自己的模型直接显示名称，例如「🔗 GLM 5.3 Flash」。其他服务带来源，例如「🔗 Codex · GPT 6.3」「🔗 Claude · Opus」。没有执行任务时，可以在同一窗口换模型、换推理强度，也可以换到另一个服务。换服务会开始新的中心会话，并带上最近的对话和工具结果摘要。

- **审批**　默认每次执行命令或修改文件前，都要在侧栏确认。90 秒没有处理会自动拒绝。
- **完全访问**　在「工作机」页开启，只对当前项目生效，并按项目记住。开启后，全部中心模型都能以你的身份执行命令、改动项目外的文件和联网，不再询问。关闭立即生效，中心新开放服务后需要重新确认。Pi Chat 窗口里显示的权限不影响这里的设置。
- **多个会话**　可以同时开多个 Pi Chat，分别使用不同的项目、服务和模型。「工作机」页列出每个会话的进度和审批，可以单独停止。每台工作机最多同时进行 8 个。达到上限时，新会话会接替空闲最久的那个，全部在忙时会提示稍后再试。
- **切换项目**　不影响其他项目里正在进行的会话。每个会话始终在它启动时所在的项目里执行。
- **回到本机 Pi**　断开连接、移除中心或停用插件，Pi 恢复原来的启动命令。临时断网、重启和升级不会改动设置。

插件只修改 Orca 中 Pi 的 Command，其他智能体保持本机设置。Command 是 Orca 的全局设置，连接中心期间，所有项目新建的 Pi Chat 都经过设备桥。

不支持自定义工具。

### 图片、附件和历史会话

以下功能需要两端都升级。中心仍是 0.14.1 或更早版本时，只能发送 24000 字符以内的文字和文本附件。

- **图片**　直接粘贴或拖入，一次最多 20 张。哪些服务能看图见[服务表](#中心可以提供的服务)，不能看图时会提示换模型。过大的图片会先缩小，最长边不超过 2000 像素。WebP 不能缩小，单张请控制在 3 MB 以内。
- **附件**　文本文件的内容随消息发送，过长时截断，模型可以按路径继续读。PDF、Office 等文件只告诉模型位置，由它用工作机上的工具打开。
- **历史会话**　关闭窗口或重启 Orca 后，可以打开原来的聊天继续，模型和推理强度不变。Codex 会接着中心保存的完整会话，其他服务带上最近的对话和工具结果摘要。升级前的聊天没有保存，不能恢复。
- **Ultra 和 Persistent**　在模型列表里单独列出，例如「🔗 Codex · GPT-6.3-Astra · Ultra」。Ultra 会主动把工作分给子任务，额度消耗明显更高。子任务的命令同样在工作机执行，逐次审批时会依次询问。逐次审批时子任务不能提出文件修改，由主任务完成。

聊天内容以明文保存在工作机的 `~/.pi/agent/sessions`，与本机 Pi 的记录放在一起。使用 Codex 时，中心的 Codex 目录里也有一份，会出现在中心自己的 Codex 历史中。要删除时，在「工作机 → 更多」点「清除聊天记录」，两处一起清除。移除中心或移除设备不会删除记录，请先清除。

### 从命令行启动

`orca agent launch` 和 `orca orchestration worker-start` 启动的 Pi 会话同样使用中心模型，可以与窗口里的会话同时进行。先做两项设置：

- 在 Orca 设置的「以聊天或 CLI 打开」中，把 Pi 设为聊天。终端方式不能使用中心模型。
- 无人值守的任务需要在「工作机」页为该项目开启完全访问。逐次审批时，每条命令都要有人确认，90 秒没有处理会自动拒绝，包括上报结果的命令。

```powershell
orca agent models --agent pi --worktree current --json   # 查看模型标识
orca orchestration worker-start `
  --environment local --worktree current `
  --agent pi --model dsh/<模型 ID> `
  --task-title "T0001 任务标题" `
  --spec-file work/dispatch/T0001.md --json
```

`--model` 必须带来源，Orca 不接受单独的模型 ID。Pi 自己的模型写它原来的 `供应商/模型`，其他服务写 `服务/模型 ID`，例如 `dsh/…`、`codex/…`、`claude/…`，也可以直接用查到的标识。选用 Ultra 时在末尾加 `:ultra`，例如 `codex/gpt-6.3-astra:ultra`。任务说明与 Orca 附加的说明合计不能超过 40 万字符，任意一端是旧版时为 24000 字符。

## 中心可以提供的服务

只需在中心准备好对应的登录。新设备默认不开放任何模型。

| 服务 | 中心需要 | 调用工具的方式 | 图片 |
| --- | --- | --- | --- |
| Codex | 已登录的 Codex CLI，见 [Codex 运行环境](#codex-运行环境) | 原生 | 支持 |
| Pi | 全局 npm 安装的 `@earendil-works/pi-coding-agent@1.8.0`，用 `/login` 登录 | 原生 | 看模型 |
| Claude | Claude Code 2.1.347，已登录 | 原生 | 支持 |
| OpenCode | 全局 npm 安装的 OpenCode 1.19.6，已登录 | 原生 | 不支持 |
| Gemini | 环境变量 `GEMINI_API_KEY` | 原生 | 支持 |
| Kimi | 环境变量 `MOONSHOT_API_KEY`，中国站另设 `ORCA_BRIDGE_KIMI_REGION=cn` | 原生 | 看模型 |
| Antigravity | Antigravity CLI 1.6.3，已登录 | 原生 | 支持 |
| Cursor | Windows 自建命令 `%LOCALAPPDATA%\cursor-agent\agent-orca.cmd`，适配 `2026.12.04-3564be9` | 文本约定 | 不支持 |
| DSH | Comate Zulu 1.8.1 | 文本约定 | 不支持 |
| Kiro | Kiro CLI 3.13.0，已登录或设置 `KIRO_API_KEY` | 文本约定 | 不支持 |

**原生**　模型用自己训练时的格式调用工具，由各智能体负责解析，操作一律转到工作机执行。除 Codex 使用自己的工具外，设备桥只提供列目录、读文件、写文件和执行命令四项。Pi、Claude、OpenCode、Gemini 和 Kimi 一轮最多 80 次操作、30 分钟。

**文本约定**　这几项暂时不能接入外部工具，由模型按约定的 JSON 提出操作。一轮最多 12 次操作、10 分钟，每一步都会重新启动命令，速度较慢。

模型偶尔会把工具标记当成正文输出，例如 DeepSeek 的 DSML。设备桥不会从这类文字里猜测或执行命令，只要求模型重新调用一次。仍不正确时，本轮会提示换一个模型。

使用 Cursor 和 DSH 时，模型有时会去调用它们自带的工具。这类调用在中心执行前就会被拦下，设备桥要求模型改用约定的 JSON 重答，同一步连续三次仍不正确才结束本轮。

Gemini 和 Kimi 按 API 账户计费，不能使用 CLI 的订阅登录。环境变量在中心设置后需重启 Orca。Cursor 的脚本由中心执行，请自行检查脚本的代理和 TLS 证书校验。

## 管理中心

- **设备页**　点一台工作机，可以查看用量，调整开放的模型、限额和插件更新，或移除设备。每个服务可选「关闭」「指定模型」或「全部模型」，全部模型包含以后新增的。收紧权限会立即断开这台设备。
- **用量**　默认关闭。「仅统计」只记录经设备桥发送的轮次、模型和 Token，不保存对话。「智能限速」随 Codex 余额调速，其他服务用固定上限。「固定限速」只用固定上限。两种限速都可以给单台设备设优先级、每日上限和暂停。
- **中心设置**　右上角的齿轮。这里有自动更新工作机、账号分配和停止中心。

用量记录在中心本机的 SQLite 数据库里，保留最近 90 天。Token 以服务实际返回为准，缺报时标明，不按零计算。Antigravity 和 Kiro 只统计轮次。订阅余额和服务商账单口径不同，限速不能代替账单上限。限速模式下还有每轮调用上限，长任务提前停止时可以在「限速设置」里调高。

### 多个登录

中心的同一服务有两个以上登录时，「中心设置」会出现「账号分配」。勾选后，新会话自动选择空闲的登录，当前会话不变。

- **Codex**　可选系统登录和 Orca 托管的登录，按剩余额度和占用选择。额度读不到、过期或用尽的登录会被跳过。
- **Pi**　在中心终端运行 `pi --agent-dir ~/.pi/profiles/work`，用 `/login` 登录另一个账号。`work` 可换成其他短名。
- **Cursor**　在原命令旁增加独立登录的脚本，例如 `agent-orca-work.cmd`。只勾选可信脚本，脚本改动后需要重新勾选。

选中的登录全部失效时，不会自动改用其他账号。

## 升级须知

- **只剩 Pi Chat 一个入口**　旧版为 Codex、Cursor 和 Antigravity 配置过的启动命令会自动还原。手动改过的命令会保留，并在「工作机」页提示。请关闭旧窗口，新建 Pi Chat。
- **完全访问需要重新确认**　现在按项目记录，并覆盖全部中心模型，旧授权不沿用。升级后默认逐次审批。
- **多会话需要两端都升级**　任意一端仍是 0.13.0 或更早版本时，工作机一次只能进行一个会话。
- **图片、恢复聊天和 Ultra 需要两端都升级**　升级后请新建 Pi Chat，之前的聊天不能恢复。
- **配对、模型权限、账号分配和用量都保留**　两端版本可以暂时不同，建议尽快一起升级。中心升级后会自动更新空闲的工作机。
- 从文件夹安装的电脑，请把新版 `device-bridge` 放回原来的位置，再运行 `orca plugin update local.device-bridge --environment local --json`。Git 版和文件夹版不要同时启用。

## 遇到问题

| 现象 | 处理 |
| --- | --- |
| Pi Chat 里没有 🔗 模型 | 看「工作机」页的提示。中心还没有开放模型时，不会接入。 |
| 提示「目录不是本机 Orca 中的项目」 | 先把该目录加入 Orca，再从项目里新建 Pi Chat 或启动任务。 |
| 命令行启动时提示「只能在 Pi Chat 中使用」 | 在 Orca 设置的「以聊天或 CLI 打开」中把 Pi 设为聊天。 |
| 提示「所选模型不支持图片」 | 换成服务表里支持图片的模型。Pi 和 Kimi 的模型以中心读取到的说明为准。 |
| 提示「中心的插件版本较旧，还不能接收图片」 | 先升级中心。 |
| 提示「中心模型暂不可用」 | 在中心设备页点对应服务的「读取模型」，核对登录和安装。 |
| 提示「所选模型没有正确调用工具」 | 重试，或换一个模型。 |
| Pi Chat 使用了本机账号 | 「工作机」页会提示 Pi 的启动命令被改过，点「重新接入中心」。 |
| 中心用量为 0 | 确认已开启统计，并且消息来自连接之后新建的 Pi Chat。 |
| 工作机没有自动更新 | 在中心设备页查看插件状态。工作机正在使用时会等待，空闲后安装。 |

更多见[恢复与排查](docs/原生会话窗可行性.md#恢复与排查)。

## 安全边界

- **数据流**　提示词、图片、附件、项目路径、`AGENTS.md` 等说明、读取的文件和命令输出，会发送到中心和对应的模型服务。公司项目请先确认允许。
- **逐次审批**　命令在只读、禁止联网的沙箱里运行。沙箱仍可能读到项目外的文件，请不要批准读取密钥或看不懂的命令。文件修改限短文本，并在写入前重新核对原文。
- **完全访问**　没有沙箱，只对可信的中心开启。
- **中心**　不执行模型要求的本机操作，工具只在工作机运行。各智能体关闭了自带工具，但不等于操作系统级隔离。
- **连接**　只接受局域网、Tailscale 或本机地址，使用 TLS 1.3 和设备证书。插件不做公网中继、端口映射，也不改防火墙。邀请只能用一次，5 分钟内有效。
- **撤销**　在中心设备页「移除设备」会立即断开，并拒绝它以后连接。工作机上的「移除中心」只清除本机的配对信息。
- **插件权限**　插件以 `trusted-worker` 运行，拥有当前系统用户的权限。

## Codex 运行环境

插件优先使用本机的 Codex CLI `0.177.4`。没有时，会从 npm 官方源下载 [OpenAI 平台包](https://github.com/openai/codex/blob/rust-v0.177.4/codex-cli/bin/codex.js)到专用目录并校验，不改 PATH，也不影响已安装的版本。Windows x64 约下载 158 MiB，安装后约 386 MiB。工作机用它在沙箱里执行命令，不需要登录。

只有要共享 Codex 的中心需要登录。用 `codex login status` 检查，未登录时运行 `codex login`。使用插件下载的版本时，程序在以下目录的 `bin` 里，按实际架构替换末尾。

| 系统 | 目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\OrcaDeviceBridge\runtime\0.177.4-win32-x64` |
| macOS | `~/Library/Application Support/OrcaDeviceBridge/runtime/0.177.4-darwin-arm64` |
| Linux | `~/.local/share/orca-device-bridge/runtime/0.177.4-linux-x64` |

## 从文件夹安装

将发布包解压到固定的本地目录，在解压位置运行：

```powershell
orca plugin inspect ".\device-bridge" --json
orca plugin install ".\device-bridge" --json
```

首次返回 `approval_required` 是正常的。核对来源和权限后，执行它给出的确认命令。请保持文件夹完整并长期保留，自动更新会替换其中的文件，旧版备份在旁边的 `.orca-device-bridge-*/previous`。

## 可选的无界面中心

没有图形界面的服务器可以用 `headless.mjs`。需要普通用户、Node.js 22.18 以上和已登录的 Codex CLI 0.177.4。请将 `headless.mjs` 与 `device-bridge` 文件夹放在同一目录。

```sh
node headless.mjs --check
node headless.mjs --address 100.80.10.20 --port 47681 --name 个人服务器
```

| 命令 | 作用 |
| --- | --- |
| `invite`、`list` | 生成邀请，查看设备 |
| `approve <编号> <六位码>`、`deny <编号>` | 允许或拒绝配对 |
| `access <编号> pi <模型一>,<模型二>` | 开放指定模型。`*` 表示全部，`off` 表示关闭 |
| `usage observe`、`usage`、`usage <编号>` | 开启统计，查看总览或单台明细 |
| `usage smart reserve=20 weekend=25 auto=on hourly=60 steps=13` | 智能限速 |
| `limit <编号> daily=80 weight=3 paused=off` | 单台限额 |
| `auto-update on`、`auto-update off`、`update <编号>` | 更新工作机 |
| `revoke <编号>`、`stop` | 移除设备，停止中心 |

首次配对需要交互终端。数据默认保存在 `~/.orca-device-bridge`，目录权限 0700、文件权限 0600，没有接入系统钥匙串，请勿用 root 运行。跨系统的路径和沙箱兼容性仍待实机验证。

## 开发

需要 Node.js 24、npm、Go 1.25 和 Orca CLI。

```powershell
npm ci
npm run verify         # 类型、单元测试、构建和插件校验
npm run smoke          # 真实 Codex 双进程和发布包，使用模拟模型
npm run smoke:native   # Windows 隔离的真实 Orca 宿主
```

这些命令会重建 `dist/device-bridge` 和 `.orca/verify`。Orca 正从该目录加载插件时，请在仓库的副本里运行。默认测试不使用真实账号。面板源码在 `src/ui`，发布时合并为单个 `src/panel.tsx`。结构和验收标准见[联调与验收](docs/联调与验收.md)。

**签名**　在维护机器上设置 `$env:ORCA_SIGN_RELEASE='1'` 后运行 `npm run verify`，生成六个平台的启动器和 `release.json`，再用 `node scripts/update-host-probe.mjs` 测试升级。私钥在 `.orca/signing/release.pem`，不得提交、打包或发给工作机。未签名的构建不能分发更新。

**发布**　源码推到 `main` 后，给提交打 `release-x.y.z` 标签并推送。

```bash
git tag release-0.9.6
git push origin release-0.9.6
```

GitHub Actions 会构建、测试、签名，推送供 Orca 安装的 `v0.9.6` 标签，并创建 Release。不要直接给源码打 `v*` 标签。已发布的版本不会被覆盖，修复后请用更高的版本号。进度见 [Actions](https://github.com/cnwinds/orca-agent-bridge/actions/workflows/release.yml)。签名使用仓库 Secret `ORCA_RELEASE_KEY`，只允许受信任的维护者修改工作流或推送发布标签。
