# CLI 运行环境

## 使用范围

从 0.17.1 起，通过独立的「运行环境」页签管理本机程序。点程序名展开版本策略和操作。授权页提示程序异常或需要登录时，可直接前往对应程序，处理后点「返回授权」。0.17.0 的入口在「中心 → 运行环境」。

中心第一次读取服务模型或授权本机服务时检查所需的程序。工作机配对上线后为沙箱命令准备 Codex，下载失败时仍能保持连接。登录和模型留在提供服务的中心。安装程序不授予任何设备模型权限。

从 0.18.10 起，托管 Codex 的启动检查每轮最多 30 秒，遇到超时或文件占用会自动再试一轮。等待期间可在运行环境页取消。完整副本会保留，点「重试」时先在本机核对。提示中的 `PROBE_TIMEOUT` 表示整轮检查超时，括号里会指出正在检查的项目。下载、解压或移动目录失败时，请按显示的阶段排查。反馈时提供阶段和错误码即可，不要附上账号、目录或配对信息。

| 程序 | 内置版本 | 准备与核对 |
| --- | --- | --- |
| Codex | 0.177.4 | 检查主程序、同目录的 `codex-code-mode-host`、版本和两个服务器子命令 |
| Node.js | 24.14.0 | 专用 Pi 所需的运行时，可单独准备 |
| Pi | 1.8.0 | 官方包的入口、模块和包描述，检查离线 RPC 所需参数 |
| Claude Code | 2.1.347 | 官方平台包，检查输出格式和 MCP 参数 |
| OpenCode | 1.19.6 | 官方平台包，检查模型与运行命令 |
| Kiro、Antigravity | 3.13.0、1.6.3 | 本机安装，检查本机 CLI 版本 |
| Cursor、DSH | 见[适配档案](https://github.com/cnwinds/orca-agent-bridge/blob/release-0.17.0/src/agents/hooked/profiles.ts) | 本机安装，检查启动条件和固定文件指纹。仍需分别准备可信命令和 Comate |
| Gemini、Kimi | API | 使用中心的 API 配置 |

安装器支持 Windows、macOS、Linux 的 x64 和 arm64，Pi 使用通用包。当前真实安装验收范围见[联调与验收](联调与验收.md#0170-验收)。服务商使用条款和登录要求仍适用。未核实稳定的独立版本包或依赖用户专有安装的服务，仅做检查和登录引导。

首次安装可取消。检查修复会重新核对本机程序，在必要时重新下载托管副本。升级或回滚前先校验目标版本。切换时已有会话会让程序处于「等待中」，结束会话即可完成切换。回滚成功会选择「固定版本」。要继续跟进更新，重新选择「稳定版」。

无界面中心以普通用户运行，启动脚本本身需要系统 Node.js 22.18 以上。`node headless.mjs --prepare pi` 可提前准备 Pi，参数还支持 `node`、`claude`、`opencode`、`codex`。`--check` 单独检查内置版本的 Codex。命令不会自动登录或覆盖账号。

## 发现、分工与验收

[定时任务](https://github.com/cnwinds/orca-agent-bridge/actions/workflows/cli-compatibility.yml) 每天北京时间 11:17 在独立的 Linux 运行器检查上游稳定版本，Node.js 限定 24 系列。定时任务在临时目录检查有更新的候选，手动运行默认只查元数据。任务只有仓库读取权限，不传发布密钥，不修改默认版本。候选包会执行外部程序，临时目录和独立环境变量不能替代隔离的测试机。

```sh
npm run cli:discover -- --out-dir reports
npm run cli:discover -- --check-candidates --services pi,claude --out-dir reports
```

1. 主控核对 `cli-discovery.json` 和 `cli-discovery.md`。区分版本不变、探测失败、需要登录以及已通过的协议检查。离线回归使用模拟模型，不能证明真实订阅可用。
2. 主控按[派工流程](agents/dispatch.md)将 `cli-review-draft.md` 拆成独立任务，安排子智能体复现协议差异、实现适配、补测和独立复核。固定包来源、权限、用量、工具审批、中转和回滚均需复查。工作流只生成草案，由主控在本机派工。
3. 主控复核测试和实际启动结果。只改版本即可兼容的，按下节制作兼容清单。协议、工具接管档案或文件布局变化时先改适配器，按插件发布流程验证。自动探测不会自行授权、签名或切换生产环境。

## 兼容清单

使用 Python 3.11 以上从上游重新固定包，核查来源、版本、平台依赖、压缩包摘要、文件偏移和逐文件摘要。以下示例用内置版本演示。命令在仓库根目录执行，输出路径应为新的临时文件。

```sh
python scripts/pin_cli.py pi 1.8.0 --output pi-candidate.json
python scripts/pin_codex.py 0.177.4 --output codex-candidate.json
node scripts/prepare-cli-feed.mjs --sequence 1 --days 30 --channel beta --output unsigned.json pi-candidate.json codex-candidate.json
```

`pin_cli.py` 还支持 node、claude、opencode。`pin_codex.py` **省略** `--output` 时会重写内置 Codex 版本表。组装步骤用临时密钥验证客户端能否装入整份清单，输出文件不含签名。生产清单序号须递增，并保留还需向新设备提供的条目。每个条目用三段数字版本，测试渠道由 `channel` 字段标记。

只有获授权的维护者在独立签名环境运行 `node scripts/sign-cli-feed.mjs unsigned.json signed.json`，使用与发布公钥对应的 `ORCA_RELEASE_KEY`。核验后将签名文件原样发布到主分支 `cli-feeds/<插件版本>.json`。运行时固定读取本仓库的 HTTPS 原始文件，不接受远端指定的下载地址。不得把私钥交给子智能体或候选探测任务。

客户端启动约一分钟后检查，随后每 24 小时复查有当前版本且未固定的程序。也可点「检查兼容更新」。校验覆盖独立签名域、插件版本、序号、有效期、来源与文件表。稳定渠道只采用稳定版，测试渠道取两个渠道的较高版本。清单过期后仍可核对已安装的旧副本。没有兼容更新时，初次使用仍能按内置基线安装。正式下发与插件自身升级分开进行。
