# 独立使用（浏览器页面）

[返回项目首页](../README.md) · [部署与局域网访问](DEPLOYMENT.md)

不装宿主插件也可以用：本项目自带一套浏览器页面，在本机起一个 Python 看板，
功能和 Harness 面板一致，还多了局域网只读访问和分享链接。浏览器、Harness 和 Codex
读的是同一份配置和采集数据，可以并存。Codex 的查询工具也连接这个看板，安装方式见
[Codex 插件说明](../integrations/codex-plugin/README.md)。

![独立看板页面的适配进展总览](images/dashboard-demo.jpg)

*浏览器里打开的独立看板。在线状态以最新采集结果为准。*

想在 Harness 侧边栏里用，见[项目首页](../README.md)。

## 快速部署

准备 **Python 3.11+、Git**，下载本项目。可以使用下方工作目录自动下载源码，也可以自行 clone 需要监控的插件仓库：
[vLLM-Plugin-FL](https://github.com/flagos-ai/vllm-plugin-FL)、
[SGLang-Plugin-FL](https://github.com/flagos-ai/sglang-plugin-FL)。插件 checkout 需包含
所选 remote 的目标分支；首次 clone 后通常已有，缺少时先执行 `git fetch <remote>`。

看板使用 Python 标准库，**无需 pip 安装依赖或 GPU 环境**。建议安装并登录 `gh` 读取
GitHub 状态；执行适配任务时再准备 agent CLI、SSH 和远端 GPU 环境。

在本项目目录运行（Windows / Linux / macOS；系统只有 `python3` 时替换命令中的 `python`）：

```sh
python -B dashboard.py configure
python -B dashboard.py start
```

向导选择一个或两个项目，填写插件 checkout 路径、remote、目标分支和端口；自动生成配置后，
启动器会检查配置及端口。打开 [本机看板](http://127.0.0.1:8766/)，保留启动终端；按 `Ctrl+C`
停止。端口冲突可用 `python -B dashboard.py start --port 9000`。

配置保存在 Git 忽略的 `runs/configured/`，各项目的会话与验收目录独立。向导不会覆盖已有
配置；需要另一套配置时指定 `--output-dir`。已有 `projects.json` 的部署可继续使用原启动
命令。迁移到另一台机器后重新运行向导，验收存档另行导入。

局域网部署沿用这份项目配置，单独启动免登录只读 HTTPS 服务。证书、防火墙、非交互配置及
Windows 登录后常驻的可复制步骤见 [部署指南](DEPLOYMENT.md)。

### 单独试一次新用户配置

**离线回归**（在项目根目录运行，无需提供任何账号）：

```sh
python -B -m unittest discover -s tests -p test_new_user_offline.py -v
```

测试使用临时用户目录和本地 Git 仓库，分别走已登录 gh、API token、JumpServer 密码恢复登录、三套已有 checkout / 缺失时首次 clone 的路径。它不会验证你的真实账号权限或实际连接设备。

**手动验收**：用一个新的操作系统用户或一次性虚拟机，从独立的干净应用目录运行本次版本。不要复制原用户的 `runs/`、SSH、gh 或浏览器配置。只换端口或 `--output-dir` 不等于隔离账号和所有运行状态。

1. **GitHub**：在测试用户终端执行 `gh auth login`、`gh auth status`，再用 `gh api repos/flagos-ai/vllm-plugin-FL/pulls --jq length` 和对应的 `sglang-plugin-FL` 路径检查读取权限。也可在启动看板的进程环境安全注入 `GH_TOKEN` 或 `GITHUB_TOKEN`，不要写进仓库、命令历史或 URL。SSH 私钥只管 Git 传输，不能代替 GitHub API token。读 PR 和检查状态不需要授予推送权限。
2. **工作目录**：下列命令使用相对路径，均在独立应用目录下执行。优先复用工作目录中的 `vllm-plugin-FL`、`sglang-plugin-FL`、`FlagScale-Agent`；`--clone-missing` 仅从官方仓库克隆缺少的目录，不拉取或覆盖已有 checkout。不希望联网就去掉此开关。已有目录不在一起时可分别指定 `--vllm-repo`、`--sglang-repo`、`--flagscale-repo`。

   ```sh
   python -B dashboard.py configure --non-interactive --workspace ../trial-checkouts --clone-missing --output-dir runs/trial --port 8876
   python -B dashboard.py start --config runs/trial/launch.json --check-only
   python -B dashboard.py start --config runs/trial/launch.json
   ```

   如果已安装 FlagScale Agent，可在 configure 时加 `--flagscale-python <解释器路径>`。**克隆源码不等于安装可执行 Agent**；配置检查不调用模型。使用说明见[参考手册](REFERENCE.md)。
3. **JumpServer**：在测试实例的 [本机设备页](http://127.0.0.1:8876/devices) 输入授权测试账号、HTTPS 平台地址与密码，勾选「在本机加密记住密码，自动登录」，同步资产；停止并重启**测试实例**，确认不再输入密码仍可刷新授权资产。持久记密依赖 Windows 当前用户 DPAPI；不支持安全存储的平台请测试仅本次登录。不要将密码发给他人，也不要为了自动登录而关闭服务端 MFA。资产授权不等于 SSH 已可用，本步骤无需创建任务。

## 页面入口

| 页面 | 用途 |
| --- | --- |
| `/` | 设备资源首页 |
| `/monitor?project=vllm` | 分支、PR、CI 和逐项验收详情 |
| `/sessions?project=vllm` | 查看工作流、创建会话、检查网页版更新 |
| `/tasks?project=vllm` | 旧地址，转到工作流；带会话编号的历史详情链接仍可用 |
| `/devices?project=vllm` | 设备资源、每卡状态与可用性（局域网免登录查看、手动刷新） |
| `/access-shares` | 本机创建、查看和撤销完整权限分享链接（需启用） |

查看 SGLang 时将 `project=vllm` 改为 `project=sglang`。

总览页点击 **“导出 HTML”**，将两个项目当前所选分支的 PR、CI 和验收明细保存为单个文件，
可直接发送、离线打开；本机与局域网访客均可导出。报告保留真实采集时间，缓存或采集未完成
会明确标注。

版本标签随所选分支变化，读取该分支提交的 `pyproject.toml` 中对应引擎的精确依赖版本；
尚未更新依赖声明的升级目标不会自动推断。

## 网页新建工作流

打开「工作流」→「新建 Workflow」，选择项目、分支、任务类型和执行方式。版本升级在新增模型测试前需人工确认范围。会话空闲不表示测试通过。

- **Harness 原生会话**需要桌面端加载插件并连接同一看板。可以关闭插件面板。网页发起任务后，在运行详情中可重新打开对应项目的原会话。归档后两端均隐藏这条运行，恢复会话后重新显示。
- **FlagScale** 可以脱离 Harness 独立运行。工作流不选机器时只创建本地 worktree 和会话，不预留设备。需要远程执行时另选已配置的机器。

在「FlagScale 设置」中填写协议、服务地址和 API Key，点击「默认模型」即可自动探测。可以搜索、重新探测，也可以在服务不提供列表时手动输入模型 ID。探测只读取模型目录。点击「验证并保存」会发送一条简短的测试消息，可能产生少量模型费用。验证成功后，本机各项目共用新的默认配置。更换服务地址时需重新填写密钥。

新建工作流时选择 FlagScale，可单独指定会话模型。已有会话可在输入框下方切换下一轮的模型，选择「跟随默认模型」即可恢复使用本机默认值。切换不会启动任务或更改其他会话。Harness 原生会话仍由 Harness 管理模型。

创建 FlagScale 工作流后会直接打开对话。也可在运行详情点击「打开 FlagScale 会话」，旧任务链接会自动转到对应对话。打开页面不会重新发起任务。页面显示最近的消息、工具名称和状态。跟进时复用原工作目录和上下文，FlagScale 会创建新的执行轮次，原生会话编号可能变化。

「FlagScale 会话」列出各项目的会话，可按名称、项目、分支或编号搜索。点击名称打开对话。可以重命名会话，也可以在执行结束后归档。归档会保留消息和工作目录，隐藏两端对应的工作流运行，并允许在原分支和后端新建会话。归档不会停止远程进程或清理磁盘。

切换至「已归档」可只读查看历史消息。点击「恢复」后原会话和工作流重新显示，不会自动发送消息或重新执行任务。归档与任务回收站相互独立。

如果模型服务返回 401，请在对话中点击「检查模型连接」，输入该服务的有效密钥并验证。连接成功后再点击「重试上一轮」。请勿把密钥粘贴到聊天输入框。

两种执行方式均需可用的技能文件。路径详见 [Workflow 技能文件](../integrations/dsh-plugin/README.md#workflow-技能文件)。

## 更新网页版

在本机工作流页点击「检查更新」，对照 GitHub 最新正式版。检查本身不会改动文件。存在新版本时，确认「更新网页版」可将干净的 main 工作副本快进到该发布标签。有未提交文件、分叉或其他分支时请手动处理。等任务结束后点击「重启看板」加载新代码。Harness 插件仍在桌面端单独更新。

## 任务与验收

任务工作台提供「活跃 / 全部 / 回收站」视图，可搜索名称、分支或设备，按状态和 Agent 筛选。
已结束的任务在「全部」中查看；删除任务会移入回收站，可恢复，工作目录和验收记录仍保留。
运行中的任务须先中断。

代码合入、CI 和验收结果分别展示。验收结果汇总 PR 作者在描述中报告的测试结论：通过、
部分通过、未通过或待验收，点击在当前页面展开验收表格，可继续查看原 PR。PR 暂无可识别
结果时，使用关联同一 PR 的本地记录或逐项结果；原始场景和测试版本保留在分支详情中。

新建任务的“验证设备”读取设备资源页的采集记录。新机器先在资源页采集；过期记录会标明并
在创建时重新核验，当前项目不支持的硬件标记为“仅资源监控”。如需手动指定 backend，可展开
高级设置并启用“使用自定义连接与验收配置”。

Claude 与 FlagScale 的 API key 独立配置，使用 Windows 当前用户的 DPAPI 加密保存；普通
局域网入口提供脱敏状态与验收表格。需要协作管理时，按
[部署指南](DEPLOYMENT.md#完整权限分享链接)启用分享，再从本机「访问分享」生成链接；
持有者可创建、启动和管理任务，默认 24 小时到期，也可选择“永久有效（可撤销）”。

## 设备资源

设备资源页支持两种来源：在本机页面登录 JumpServer 后直接同步授权机器，或沿用已有 SSH
档案。无需安装 TUI。控制服务每 5 分钟在后台采集设备读数，关闭设备页也会更新。打开或切回
页面即可读取最近结果。机器列表可按需手动同步。数据过期、重启后尚未核验或驱动异常时，
不计为空闲。

JumpServer 登录用于获取资产，实时资源采集还需可用的 SSH 网关认证；详见
[设备配置](REFERENCE.md#设备资源与-jms-top)。普通 LAN 地址可直接查看适配进展、设备及
进程明细，并手动刷新资源。多个访客共用同一份缓存，手动刷新共用 30 秒冷却。任务操作仍需
本机或有效管理分享权限，JumpServer 登录与配置仅限本机。

## 更多配置

- [部署指南](DEPLOYMENT.md)：配置向导、无人值守配置、HTTPS、免登录只读和后台常驻。
- [高级配置与验收参考](REFERENCE.md)：agent 配置、原生任务接入、结果归档、命令编排与异常恢复。
