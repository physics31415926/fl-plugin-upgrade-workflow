# FL 适配工作台（Codex 插件）

在 Codex 内打开 FL 适配工作台，切换项目与分支，查看
vLLM-Plugin-FL / SGLang-Plugin-FL 的 PR、CI、验收、设备和任务进展。
页面通过 MCP Apps 资源注册，提供全局入口和会话页签，跟随宿主主题；
DeepSeek Harness 的原生侧栏面板继续使用，两个宿主共用看板服务、配置和采集数据。

## 依赖

- 支持插件、本地 MCP、MCP Apps 和全局/会话入口扩展的 Codex 桌面客户端。
- PATH 上可执行的 Node.js 22+，以及 Python 3.11+、Git。
- 本仓库的本地 checkout 和已有项目配置；无需安装 pip 或 npm 依赖。

插件不会自动 clone 仓库或启动看板。尚未配置时，在本仓库运行
`python -B scripts/configure.py`，按照向导准备项目配置。

## 发布包安装

从仓库 Releases 下载 `fl-upgrade-workflow-codex-0.17.1.zip`，完整解压到固定目录，
保留其中的 `.agents/` 目录，然后添加该解压目录并安装：

```sh
codex plugin marketplace add /absolute/extracted-directory
codex plugin add fl-upgrade-workflow@fl-workflow-local
```

公开包不含本机 checkout 配置。安装前按下文设置 `FL_WORKFLOW_REPO` 等环境变量并由
Codex 进程继承；已有同端口看板时也可直接读取。

## 首次安装后显示侧边栏入口

本地插件安装后，Codex 桌面端默认不会自动把工作台固定到侧边栏。无论使用发布包还是本地构建，都可以按以下步骤添加入口。

1. 点击左侧栏的 **更多**，选择 **自定义侧边栏**。
2. 勾选 **FL 适配工作台**，点击 **完成**。
3. 点击左侧栏的 **FL 适配工作台**，直接打开全屏看板。

如果列表中没有工作台，按 Codex 提示重新加载插件，或完全退出并重新打开 Codex，再检查列表。仍未出现时，请参阅 [Codex 内页面](#codex-内页面) 中的 MCP Apps 设置。

## 本地构建和安装

在本仓库根目录执行，将示例替换为本机的绝对路径。输出目录必须是新目录或空目录：

```sh
python -B scripts/pack_codex_plugin.py --output-dir /absolute/output --repo-path /absolute/checkout
codex plugin marketplace add /absolute/output
codex plugin add fl-upgrade-workflow@fl-workflow-local
```

打包输出包含 `.agents/plugins/marketplace.json` 和
`fl-upgrade-workflow/` 插件目录。`--repo-path` 为本次本地安装生成私有的
`settings.json`；可附加 `--python-path` 和 `--port`。这些本机设置只写入
输出目录，不应提交或作为公开发布包分发。构建可分发的通用包时省略
`--repo-path`，由使用者通过环境变量指定 checkout。

发布者可给通用构建附加 `--archive`，在输出目录的父目录生成可复现 ZIP；
此选项拒绝包含本机 `settings.json` 的安装目录。Harness 的 `.tgz` 与 Codex 的 `.zip`
分别安装到对应宿主，两种包都复用同一份看板请求和摘要实现。

安装后按 Codex 的提示重新加载插件或新建聊天。可以请求：
“查看 FL 适配工作台状态”“查看 vLLM 的适配进展”或“打开本机 FL 适配工作台”。
先检查状态，再按需启动；安装成功与看板已配置、采集成功是不同状态。

## Codex 内页面

在支持 MCP Apps 的 Codex 桌面端，从左侧栏打开「FL 适配工作台」即可进入全屏页面。
插件同时注册了会话页签。两个入口都调用无参数的 `fl_upgrade_open`。
如果只能在聊天中使用文字工具，先运行 `codex features list` 检查客户端是否提供
`enable_mcp_apps`。如果该项存在且关闭，可运行 `codex features enable enable_mcp_apps`
启用这一实验功能，然后完全退出并重新打开 Codex。可用 `codex features disable enable_mcp_apps` 恢复。
也可以在会话中请求「打开 FL 适配工作台」，或复制以下地址到支持 Codex 协议的浏览器地址栏直接打开。

`codex://plugins/fl-upgrade-workflow@fl-workflow-local/app/fl_upgrade_open`

页面共用网页端的 React 顶栏和工作区页签。「设备」显示各项目共用的设备。「Workflow 运行」和「FlagScale 会话」汇总各项目、各分支未归档的记录。只有「新建 Workflow」需要用项目按钮选择目标项目。
进入「vLLM-Plugin-FL」或「SGLang-Plugin-FL」，可以查看后端进展、切换版本分支，或进入「任务」单独查看适配任务。
「完整管理页」打开对应的网页。修改公共顶栏后在仓库根目录运行 `npm run build --prefix web`，
同步生成离线插件页面中的导航和样式。

| 操作 | 效果 |
| --- | --- |
| 刷新 | 重新读取本机看板的项目、分支和当前数据 |
| 重载 | 重新读取当前插件服务提供的页面，保留项目、分支、页签和工作流类型。自动重载失败时可手动重试 |
| 检查更新 | 查询带有 Codex ZIP 的 GitHub 正式版。发现新版后可查看发布说明，点击「更新到 vX」即可下载、校验并安装 |
| 重新采集 | 请求后台采集分支或设备信息并轮询结果 |

如果旧界面没有「重载」按钮，安装后请完全退出并重新打开 Codex。重载不会重启本机看板，也不会中断正在运行的任务。页面通过宿主工具读取脱敏数据，不直接请求本机 HTTP 接口。

不支持 MCP Apps 的客户端仍可使用文字工具；完整任务管理和凭据录入保留在原看板页面。
页面注册方式参考 [OpenAI 官方示例](https://github.com/openai/mcp-extensions/tree/main/plugins/bits-and-bolts)。

## 在工作台内更新插件

1. 点击顶栏的「检查更新」。即使看板尚未启动，也可以检查插件版本。检查本身不会安装软件。
2. 出现新版时点击「更新到 vX」，保持工作台打开。插件会重新核对 GitHub 正式版和 SHA-256 校验值，下载并验证 ZIP，保留本地 `settings.json`，然后调用 `codex plugin add fl-upgrade-workflow@fl-workflow-local` 安装。
3. 安装成功后，工作台会在当前连接中切换到新版插件服务，自动重载页面并保留当前选择。看到「已更新到 vX」即可继续使用，无需重启 Codex。若页面重载失败，点击顶栏「重载」重试。

从 0.16.9 升级时，旧版服务仍需按提示重启一次，后续更新即可自动重载。若新版更改了 MCP 启动配置或服务无法在线切换，工作台会提示重新打开 Codex。侧边栏入口和技能等由宿主管理的信息按 Codex 的加载时机生效。

此操作只升级 Codex 插件，不改动看板仓库、Harness 或运行中的任务。需要保留安装时的本地 marketplace 目录，并确保插件进程能运行 Codex CLI 和 Python 3.11+。自动安装仅支持本文所述的可写本地 marketplace。

若发现本地修改、发布包缺少校验值或校验不符，插件会停止自动更新。安装失败时会尝试恢复旧版并显示结果。若提示无法确认恢复，请先保留本地配置和 marketplace 目录，再按上方安装说明处理。仅提供下载链接的旧版需要先升级一次，之后即可使用工作台内更新。

## 从 Codex 新建精度对齐工作流

1. 打开「工作流」中的「新建 Workflow」，点击目标项目按钮，选择分支。
2. 在「工作流类型」中选择「精度对齐」，查看八步执行计划。选择目标后端和执行方式，点击「打开配置表单」。网页会带入项目、分支、类型和已选项。若分支或后端不可用，请重新选择。
3. 在本机网页确认后端与执行器，填写模型与修订、同框架同版本的原生基线、测试用例和验收阈值。核对后再启动。打开表单不会分配设备或创建任务。

vLLM 和 SGLang 都使用 FlagScale-Agent 的 `infer-precision-check` 技能。请先更新本机看板代码并重启看板，确认配置的技能目录包含该技能。执行器可以是 DeepSeek Harness 或 FlagScale。Codex 只读取运行摘要并提供表单入口。任务结束后，请在完整管理页核对四项结果和证据时效。

## 本机配置

环境变量优先于安装目录中的 `settings.json`：

| 环境变量 | 本地设置字段 | 含义 |
| --- | --- | --- |
| `FL_WORKFLOW_REPO` | `repoPath` | 本仓库 checkout 的绝对路径 |
| `FL_WORKFLOW_PORT` | `port` | 回环端口，默认 `8766` |
| `FL_WORKFLOW_PYTHON` | `pythonPath` | Python 可执行文件，默认使用配置或 PATH 上的 `python` |
| `FL_WORKFLOW_PROJECTS_CONFIG` | `projectsConfig` | 项目配置文件的绝对路径 |

例如，在启动 Codex 的 PowerShell 环境中设置：

```powershell
$env:FL_WORKFLOW_REPO = 'D:\path\to\checkout'
$env:FL_WORKFLOW_PORT = '8766'
$env:FL_WORKFLOW_PYTHON = 'D:\path\to\python.exe'
$env:FL_WORKFLOW_PROJECTS_CONFIG = 'D:\path\to\projects.json'
```

环境变量需要由启动 Codex 的进程继承；修改后重新启动对应会话。
未显式指定项目配置时，桥接会查找 checkout 中已有的部署配置。
`repoPath-missing` 表示未指定 checkout，`projects-missing` 表示尚无项目配置。

## 工具和共享服务

MCP server 为 `fl_upgrade_workflow`，工具为 `fl_upgrade_dashboard`：

| `action` | 行为 |
| --- | --- |
| `status` | 返回配置、运行状态和 `dashboardUrl` |
| `start` | 按需启动本机看板；已有看板则复用 |
| `stop` | 仅停止本 MCP 实例启动的看板 |
| `read` | 用白名单中的 `path` 及可选 `project` / `branch` 读取脱敏摘要 |

读取 `/api/workflow-runs` 或 `/api/flagscale-sessions` 时必须指定 `project`，可用 `branch` 筛选。返回的摘要不含提示词、会话标识、原始日志或证据正文。

`fl_upgrade_open({})` 打开页面并返回初始状态；
`fl_upgrade_refresh({target: "branch" | "devices", project, branch?})` 只触发所选分支或设备的后台采集，
不创建或执行适配任务。采集期间仍可切换页签，后续读取会显示进度。

服务端以包目录为工作目录启动。`.mcp.json` 使用 `args: ["./server.mjs"]` 和 `cwd: "./"`，
避免未展开的根目录占位符导致工具和页面都无法加载。安装后需同时确认服务器已连接与页面可打开。

若 Harness 或其他实例已启动同端口看板，状态中的 `adopted` 为真。
Codex 不会终止该服务；退出聊天也不会关闭共享看板。若端口被其他类型的
服务占用，桥接会报告冲突。

通过 `status` 返回的 `dashboardUrl` 打开完整浏览器页面。创建、启动任务、
填写凭据和其他写操作在看板页面完成；MCP 不提供这些写接口，也不返回原始
私有配置或任意 URL 的响应。界面上的采集错误或过期数据仍需单独处理，
不能仅凭进程处于运行状态判定监控正常。
