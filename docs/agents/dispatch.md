# 派工与审核

> 摘要　个人设备桥的派工、隔离、审核与收尾规则。
> 何时读　接单、派工、接管或收尾前。
> 维护　主控。入口见 [AGENTS.md](../../AGENTS.md)。

## 1. 派工前

主控先查 [看板](../status/board.md)、进行中的任务和 Git 状态。按[模板](../tasks/_TEMPLATE.md)写清目标、输入、写入范围、正式入口、验收和主验人。同时在途最多三单，写入路径互斥。主控负责公用文件、集成、联调、发布和部署。

## 2. 通过 Orca 派工

使用本机 Orca CLI。派工前用 `orca agent models --agent dsh --environment local` 等命令核对实际模型 ID。本地配置的完整标识只用于调用，不写进公开仓库。主控所在工作区可能与目标项目不同，跨项目必须使用明确的目标路径。

| 通道 | 模型 | 分工 |
| --- | --- | --- |
| dsh | deepseek-v4.1-flash | 实现边界明确的代码与测试，不传推理档位 |
| pi | glm-5.3-flash，high | 配置、清单、协议核对与独立验证 |
| cursor | grok-4.7，high 或 xhigh | 仅限专项优势明确且任务书写明理由的工作 |

这些限制只用于任务分派。插件可接入的智能体另按实际能力验收。普通复核、补位和通道故障不启用其他模型。

```powershell
orca orchestration worker-start --environment local --worktree "path:$ProjectPath" --agent dsh --model $ModelId --task-title $Title --spec-file $SpecPath --json
```

一次连续分发独立任务。ready 只说明进程已启动，首次接入核对首回合。优先等 Orca 完成通知，必要时用 worker-list 和 worker-read 核实状态。追问或断流续跑用 `orca orchestration send --environment local --to dispatch:<id> --subject <主题> --body-file <文件>`，保留原会话。只有 exited 表示进程已退出。误派或重复任务用 worker-stop 停止，先核对派工编号。失败或未收到交付不得标完成。

## 3. 隔离与交付

各单使用独立临时目录、回环动态端口、测试登录和临时数据库。不读取生产凭据，不修改实际用户配置。不得在共享工作区覆盖运行中的 dist 插件或构建产物。实机操作和发布由主控单独执行。子智能体只写任务书约定的文件及本单第 7 节，交付时标为待审核，列出实际命令、结果、未验证项及阻塞。

## 4. 审核与接管

主控逐项检查改动与验收标准，至少抽查三个事实。适配器须验证授权目录、模型与强度传递、中心工具隔离、工作机审批、用量与撤权。明确区分模拟、隔离宿主与真实账号。能力不足时记录原因，禁止用其他智能体冒充。小问题由主控修正，需接管时先确认原任务停止写入，分别记录原交付、接管与复验。

## 5. 收尾

先更新看板。把仍有效的结论并入[架构](../架构.md)，未验证项并入[联调与验收](../联调与验收.md#尚未验证)，再删除已完成的任务书，历史由 Git 保留。文档只写当前方案。按路径暂存，检查 `git diff --cached --check` 和 `git status --short`。发布使用专门的版本标签，发布与重载按用户授权执行。
