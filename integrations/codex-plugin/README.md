# FL 适配工作台（Codex 插件）

在 Codex 插件列表中安装 FL 适配工作台，通过本地 MCP 工具查看
vLLM-Plugin-FL / SGLang-Plugin-FL 的 PR、CI、验收、设备和任务进展。
完整界面使用现有浏览器看板；DeepSeek Harness 的原生侧栏面板继续使用，
两个宿主可以共用同一套看板服务、配置和采集数据。

## 依赖

- 支持插件及本地 MCP 的 Codex。
- PATH 上可执行的 Node.js 22+，以及 Python 3.11+、Git。
- 本仓库的本地 checkout 和已有项目配置；无需安装 pip 或 npm 依赖。

插件不会自动 clone 仓库或启动看板。尚未配置时，在本仓库运行
`python -B scripts/configure.py`，按照向导准备项目配置。

## 发布包安装

从仓库 Releases 下载 `fl-upgrade-workflow-codex-0.9.0.zip`，完整解压到固定目录，
保留其中的 `.agents/` 目录，然后添加该解压目录并安装：

```sh
codex plugin marketplace add /absolute/extracted-directory
codex plugin add fl-upgrade-workflow@fl-workflow-local
```

公开包不含本机 checkout 配置。安装前按下文设置 `FL_WORKFLOW_REPO` 等环境变量并由
Codex 进程继承；已有同端口看板时也可直接读取。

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

若 Harness 或其他实例已启动同端口看板，状态中的 `adopted` 为真。
Codex 不会终止该服务；退出聊天也不会关闭共享看板。若端口被其他类型的
服务占用，桥接会报告冲突。

通过 `status` 返回的 `dashboardUrl` 打开完整浏览器页面。创建、启动任务、
填写凭据和其他写操作在看板页面完成；MCP 不提供这些写接口，也不返回原始
私有配置或任意 URL 的响应。界面上的采集错误或过期数据仍需单独处理，
不能仅凭进程处于运行状态判定监控正常。
