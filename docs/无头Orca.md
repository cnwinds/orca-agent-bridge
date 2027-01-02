# 无头 Orca 部署与使用

在没有桌面的机器上，`orca serve` 运行插件，`node headless.mjs orca` 管理该插件，`orca agent` 使用共享模型。每台机器都可以当中心、工作机或同时承担两种角色。作为中心无需登记项目。

需要 Node.js 22.18 以上、支持插件的 Orca、同一版本的 `headless.mjs` 和 `device-bridge/`。0.17.1 及更早的正式包只有独立中心模式，不认识 `orca` 子命令。原来的 `node headless.mjs --address …` 仍可单独使用，数据与 Orca 插件分开保管。

## 1. 每台机器首次安装

在普通系统用户下运行。进入解压目录，保持这个目录长期可用。下载正式包时先核对发布页提供的 ZIP 摘要，再运行 `node headless.mjs orca verify` 核验插件签名和版本。自行构建的未签名开发包无法通过这一步，只用于隔离测试。

以下示例使用 Bash。在各终端和后台服务中设置相同的环境变量。已有无头实例请使用它原来的 `ORCA_USER_DATA_PATH`，不要另建配置。Linux 上使用 Orca 自带的 CLI，避免误调用同名的屏幕阅读器。

```bash
export ORCA_CLI_COMMAND="${ORCA_CLI_COMMAND:-$(command -v orca-ide)}"
export ORCA_USER_DATA_PATH="$HOME/.local/share/orca-bridge-host"
export BRIDGE_HOME="$PWD"
bridge() { node "$BRIDGE_HOME/headless.mjs" orca "$@"; }
hostcli() { "$ORCA_CLI_COMMAND" "$@" --environment local; }

bridge --help
bridge init
```

Windows PowerShell 可用以下等价写法。后续把 Bash 的 `"$BRIDGE_HOME/device-bridge"` 换成 `(Join-Path $env:BRIDGE_HOME 'device-bridge')`，命令中的变量按 PowerShell 语法赋值。

```powershell
if (-not $env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND = (Get-Command orca.exe -CommandType Application | Select-Object -First 1).Source }
$env:ORCA_USER_DATA_PATH = Join-Path $env:LOCALAPPDATA 'orca-bridge-host'
$env:BRIDGE_HOME = (Get-Location).Path
function bridge { node (Join-Path $env:BRIDGE_HOME 'headless.mjs') orca @args }
function hostcli { & $env:ORCA_CLI_COMMAND @args --environment local }
bridge init
```

没有运行中的宿主时，用独立终端启动服务并保持运行。Serve 本身只绑定回环地址，设备桥另有独立私网端口。远程管理可先 SSH 登录目标机器。

```bash
"$ORCA_CLI_COMMAND" serve --bind 127.0.0.1 --no-pairing --refuse-public
```

回到管理终端，确认 `hostcli status` 对应预期实例。安装时先查看请求的权限和指纹，再按 Orca 给出的指令确认。首次要求确认会返回 `approval_required`。已经安装同版插件时，跳过安装，执行 `bridge init` 后稍等一两秒再查状态。

```bash
hostcli status
hostcli plugin install "$BRIDGE_HOME/device-bridge"
hostcli plugin install "$BRIDGE_HOME/device-bridge" --approve "$fingerprint"
hostcli plugin list
bridge status
```

`init` 只启用命令行管理。状态中 `host.running` 表示中心是否已启动，`host.interfaces` 列出网卡名和 IP，`host.addresses` 列出可选地址，`host.listening` 列出正在监听的 IP。控制通道只在同机使用，独立于中心服务。保持配置目录仅本人可写，保护其中的管理凭据。不要让不受信任的进程共用这个系统用户。

### 同时接入多个私网

启动时用 `bridge host start all 47681 书房`。已运行的中心可以直接切换，端口保持不变。以下示例的邀请地址应替换为 `host.listening` 中工作机可以访问的 IP。

```bash
bridge host listen all
bridge status
bridge host invite 192.168.1.20 --raw
```

`all` 仅包括本机局域网、Tailscale 范围和回环 IPv4。网卡改变后运行 `bridge refresh` 重新枚举。用 `bridge host listen 192.168.1.20` 可恢复单地址。连接占用或绑定失败时会保留原监听。工作机仍通过配对时保存的 IP 重连，移除前请确认这个地址不再需要。

## 2. 配对并按设备开放模型

1. 在中心选择工作机可达的私网地址。跨机器时不能选回环地址，防火墙只向可信工作机放通桥端口。默认随插件恢复中心，可在启动时追加 `auto=off`。
2. 在工作机运行 `bridge work pair 工作机名`，在提示后粘贴中心生成的邀请。邀请五分钟内一次有效，输入不回显。不要放进命令行、脚本文件或日志。
3. 对照工作机 `work code` 和中心 `host pending` 的六位码。只有确认设备和号码一致时，才在中心运行批准命令，并在提示后输入工作机显示的六位码。不同则用 `host deny` 拒绝。非交互脚本也从标准输入读取一行，不能省略核对步骤。

```bash
# 中心。示例地址要替换为 status 中的本机地址
bridge host start 192.168.1.20 47681 书房
bridge host invite --raw

# 工作机
bridge work pair 开发机
bridge work code

# 中心。device 取自 pending 的 id
bridge host pending
bridge host approve "$device"
bridge host devices
bridge host alias "$device" 笔记本
```

未选组的新设备默认没有模型权限。在中心执行以下命令，先准备运行环境、根据登录引导在该机器上完成登录，再读取模型。安装和版本切换可能异步完成，查看 `runtime show` 确认实际状态。如果返回 `preparing`，等待准备完成后重新读取模型。`runtime login` 只展示引导，不收集凭据。

```bash
bridge runtime list
bridge runtime prepare pi
bridge runtime show pi
bridge runtime login pi
bridge host models pi
bridge host access "$device" pi "$model"
```

`model` 取自中心模型列表的 `model` 字段。多项用逗号分隔。`all` 包括将来新增的模型，`off` 收回该智能体。收紧授权只结束使用失权模型的会话，连接保留。按需为其他服务重复授权。

### 让多台工作机共用模型

运行中的中心可以用已配置的未分组设备创建分组。省略设备编号会创建空白组。`group` 取自创建结果的 `id` 或 `host groups`，支持至少 12 位的唯一前缀。

```bash
bridge host group-create 工作室 "$device"
bridge host groups
bridge host group-access "$group" pi "$model"

# 新机器在批准配对时入组，六位核对码仍从标准输入读取
bridge host approve "$pending" "$group"

# 也可以把已配对的机器移入该组
bridge host group-set "$other" "$group"
```

组员使用 `host group-access` 和 `host group-relays` 统一调整直连和中转模型，参数与单机命令相同。收紧权限只结束失去授权的会话。二次分享开关仍用 `host relay` 按设备设置。

用 `host group-rename <组编号> <新名称>` 改名。`host group-set <设备编号> none` 退出分组，`host group-delete <组编号> confirm` 解散分组。两种操作都保留当前模型为单机配置。

## 3. 工作机使用共享模型

```bash
bridge work centers
bridge work alias primary 书房
bridge work models
hostcli repo add --kind folder --path "$project"
bridge work projects
bridge work project "$projectId"
hostcli agent launch --agent pi --surface chat --worktree "path:$project" --model "$route" --prompt '概括项目目录结构'
hostcli agent list
hostcli agent read "$chatId"
hostcli agent send "$chatId" '继续说明测试入口'
```

`project` 是工作机的具体项目绝对路径。项目已在 Orca 登记时跳过 `repo add`。`projectId` 来自 `work projects`，只在当前配置中使用。`route` 用工作机 `work models` 返回的完整 `model`，其中包含中心标识。同名模型也能区分。可选 `--effort` 使用该模型列出的档位。`chatId` 来自 Orca 的启动结果或 `agent list`。后续可用 `hostcli agent wait "$requestId"` 等待 `agent send` 返回的请求完成。

项目工具由工作机执行。默认逐次审批。连接到同一 Pi Chat 的客户端可在会话内选择「允许本次」「本会话完全访问」「本项目完全访问」或「拒绝」。空闲时单独发送 `/bridge-permissions` 查看、开启或撤销会话和项目授权。中转仅允许逐次审批，普通聊天回复不能代替点击。

没有连接聊天界面时，在工作机管理终端用桥的会话编号查看待批命令，再按审批编号决定。审批详情可能含项目内容，只在可信终端查看。若聊天卡片未显示或提示内容需要在本机核对，也用以下入口。每项审批有 90 秒期限，切换入口不会重置期限。

```bash
bridge work sessions
bridge work approval "$sessionId"
bridge work approve "$approvalId"
# 如需拒绝，改用 bridge work reject "$approvalId"
# 如需停止会话，使用 bridge work cancel "$sessionId"
```

完全访问允许以你的身份执行命令、联网和修改项目外的文件。会话授权限于当前直连会话，不保存到项目。授权后立即生效，包括正在进行的这一轮。撤权也立即生效，正在以完全访问运行的任务会停止。以下命令按需选择。

```bash
# 批准这一次操作，同时授予本会话完全访问
bridge work approve-session "$approvalId" confirm
# 单独开启或撤销会话授权，编号从 work sessions 获取
bridge work session-access on "$sessionId" confirm
bridge work session-access off "$sessionId"
```

`work sessions` 的 `access` 表示当前授权，取值为 `ask`、`session`、`project` 或 `relay`。`fullAccess` 表示会话启动时是否为完全访问，中途授权的会话到下一轮才变为 `true`，不影响授权生效。下一轮重建会话会改变桥的会话编号，请重新查询。打开项目开关不会代为批准正在等待的那一项，仍需单独确认，之后的操作不再询问。

工作机的 `work sessions` 在各服务等待模型响应满 15 秒或收到明确重试通知时返回 `responseWait`。`phase` 为 `waiting` 或 `retrying`，`elapsedSeconds` 是已等待的秒数。上游报告当前次数时提供 `attempt`，同时报告上限时才有 `maxAttempts`。恢复、执行工具或结束后移除 `responseWait`。

只有信任中心和项目时才考虑完全访问。先用 `work select`、`work project` 核对中心和项目，再显式执行 `bridge work full-access on "$grantId"`。这会允许直接执行命令和修改项目文件。关闭时重新读取当前项目的 `grantId`，再执行 `bridge work full-access off "$grantId"`。切换项目或授权后旧标识失效。中转请求仍需末端审批。

## 4. 运维

下表命令均在 `bridge` 后执行。中心设备编号支持完整编号或至少 12 位的唯一前缀，工作机中心编号用完整值。

| 目的 | 命令 |
| --- | --- |
| 多中心 | 重复 `work pair`，用 `work centers` 核对编号。`work select <中心>`、`work disconnect <中心>`、`work reconnect <中心>`、`work forget <中心>` 分别选择、断开、重连和忘记 |
| 二次共享 | 上游执行 `host relay <中转设备> on`。中转机启动自己的中心，配对下游，执行 `host relays` 查看可转发模型，再用 `host relays <下游设备> <编号,编号>` 授权。两级均可用 `off` 收回。只允许转发一次，中转机可读对话与工具数据 |
| 账号分配 | `pool codex`、`pool pi`、`pool cursor` 查看本机可选登录的匿名编号。追加逗号分隔的编号启用分配，追加 `off` 恢复默认登录 |
| 用量 | 中心 `host usage observe` 开启统计，`host usage [设备]` 查看。工作机 `work usage [中心]` 查看本机五个周期 |
| 限额 | `host usage smart reserve=20 weekend=25 auto=on hourly=60 steps=13`、`host limit <设备> daily=80 weight=2 paused=off`。仅统计模式不拦截请求 |
| 版本维护 | `runtime refresh`、`runtime check <程序>`、`runtime policy <程序> stable\|pinned\|beta`、`runtime cancel <程序>`、`runtime rollback <程序>` |
| 工作机更新 | `host auto-update on`、`host update <设备>`。工作机从 0.18.8 起允许所有已配对中心独立管理更新。首次升级需使用原主中心或本机。插件更新后也应同步管理脚本与文档 |
| 工作机传包 | 支持的工作机统一接收中心签名包，手动和自动更新使用相同流程。旧设备的来源设置不再生效，旧版过渡见[升级须知](../README.md#升级须知) |
| 排错 | `refresh`、`status`、`diagnostics`、`diagnostics agent=pi offset=20`。检查同一用户、同一配置、插件是否处于 running、管理脚本和插件是否匹配。插件停在 idle 时可在维护窗口重新启动 serve |
| 停用 | `host revoke <设备>` 撤销设备。`host stop` 停止中心并关闭自动启动。`disable confirm` 只关闭本机管理入口，重新执行 `init` 可恢复 |

脚本使用 `bridge --json status` 可取得单行 JSON。成功为 `{"ok":true,"result":...}`，失败为 `{"ok":false,"error":"..."}` 且退出码非零。配对、下载和设备更新的成功返回可能只表示已开始，需继续查询对应状态。超时后先核对结果，避免重复生成邀请或重复执行变更。

## 等待任务结束后升级中心

使用目标版本的正式 ZIP，解压到独立目录，保持当前中心运行。按本文开头的方式指定中心的 `ORCA_USER_DATA_PATH` 和随宿主安装的 `ORCA_CLI_COMMAND`，确保同一配置已启用本机管理。先在新目录检查签名与安装来源，再执行升级。

```sh
node headless.mjs orca check-update
node headless.mjs orca upgrade-center
node headless.mjs orca status
```

中心会暂时拒绝新会话和新消息，继续处理已有任务和审批。管理命令每秒检查一次本机、直连和中转任务，连续空闲至少三秒才安装。等待约半小时仍未空闲就放弃本次升级。工作机显示的升级进度与中心升级相互独立，最后请核对中心运行版本和工作机重连回报。超时或失去安装回执时先查状态，避免重复提交。

查看 `status` 中的 `host.busy`、`host.sessions` 和 `host.draining` 可以区分执行中的远端会话、全部远端会话和暂停接单状态。`work.sessions` 只反映本机作为工作机的会话。0.19.7 和更早版本没有这些中心字段，也不支持升级保护。新版命令在旧中心上会停止安装。首次过渡需提前确认各工作机均已结束任务，并在没有新请求的维护窗口按原来源升级。直接通过 Orca 更新或重启仍会断开远端会话。

## 只读检查更新来源

工作机卡在旧版且中心只能看到 `UPDATE_INSTALL` 时，下载 0.18.11 或更高版本的正式 ZIP，核对发布页的摘要后解压到新的目录。保留原安装来源，在新目录运行以下命令。保持原来的 Orca 实例运行，无需运行 `init`。

```sh
node headless.mjs orca check-update
```

默认 Windows 桌面版可直接运行。多实例、非默认安装或其他系统请指定原实例的 `ORCA_USER_DATA_PATH` 和随 Orca 提供的命令行程序绝对路径 `ORCA_CLI_COMMAND`。显式设置优先。只使用自己确认过的本机程序。

- `ok: true` 表示签名与来源检查通过。`installed` 和 `target` 分别是工作机版本和解压包版本，只有 `newer: true` 才有更高版本。新版脚本只读本机来源和签名，不访问 GitHub。0.19.0 及更早版本的检查脚本仍可能查询 GitHub。
- `ok: false` 时进程以非零状态退出。反馈时提供 `code`、`updateStep` 和已显示的系统码、HTTP 状态码或退出码即可。不要发送目录、账号和配对信息。
- 检查仅向 Orca 查询插件列表，不写入插件、不切换安装目录、不批准权限、不重载。它无法验证写权限、临时文件占用或实际安装能否成功。
