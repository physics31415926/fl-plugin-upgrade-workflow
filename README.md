# FL 插件适配工作台

跟踪 **vLLM-Plugin-FL** 和 **SGLang-Plugin-FL** 在各硬件 backend 上的适配进展：PR 状态、CI 结果、验收门禁、GPU 设备和 Agent 任务。同时支持 **DeepSeek Harness** 侧边栏面板和 **Codex** 可视工作台，两个宿主共用同一份本机看板服务和配置。

## 快速开始

只使用浏览器时，请参阅[独立看板使用指南](docs/STANDALONE.md)。

Harness 工作流不要求逐步人工签字：环境、测试和 CI 根据实际记录自动核验，分析和适配可使用独立 AI 审核，范围授权仍由人决定。见[审核方式和项目配置](docs/DEPLOYMENT.md#harness-workflow哪些检查点会停下来)。

### DeepSeek Harness

从 [Releases](../../releases) 下载最新 `.tgz`，在侧边栏 **插件 → 添加插件** 里填绝对路径安装，或命令行：

```sh
dsh plugin install /绝对路径/physics31415926-fl-upgrade-workflow-0.17.0.tgz
```

依赖：本机有 **Python 3.11+** 和 **Git**（纯标准库，无需 pip 依赖，无需 GPU）。

`repoPath` 留空时，插件先复用已配置的默认副本，再查找 `~/Documents/GitHub` 和 `~/GitHub` 下的工作副本。找不到本地副本时才会浅克隆到 `~/.dsh/fl-plugin-upgrade-workflow`。详见[路径选择规则](integrations/dsh-plugin/README.md#工作副本选择)。

### Codex

从 [Releases](../../releases) 下载最新 `.zip`，解压到固定目录后添加为本地 marketplace：

```sh
codex plugin marketplace add /绝对路径/解压目录
codex plugin add fl-upgrade-workflow@fl-workflow-local
```

**首次安装后，在 Codex 桌面端手动显示侧边栏入口。** 点击左侧栏的 **更多 → 自定义侧边栏**，勾选 **FL 适配工作台**，再点击 **完成**。以后点击左侧栏的 **FL 适配工作台** 就能直接打开看板。

依赖：Node.js 22+、Python 3.11+、Git。详见 [Codex 插件说明](integrations/codex-plugin/README.md)。

在 Codex 的「工作流」页可查看所有项目未归档的运行和 FlagScale 会话。进入 **新建 Workflow**，选择项目、分支和工作流类型，预览执行计划。可先选好后端和执行方式，再点 **打开配置表单**，在本机网页核对并启动。使用精度对齐前，请同步更新并重启本机看板，确保 FlagScale-Agent 中已安装 `infer-precision-check`。

顶栏的 **刷新** 重新读取数据，**重载** 从本地插件重新加载界面并保留当前选择。升级插件时点击 **检查更新 → 更新到 vX**。工作台会下载、校验并安装正式版，保留本机配置。安装完成后工作台会自动重载并启用新版，无需重启 Codex。从 0.16.9 首次升级时仍需按旧版提示重启一次。详见[插件自更新说明](integrations/codex-plugin/README.md#在工作台内更新插件)。

### 从源码构建

克隆本仓库后，运行配置向导完成私有配置文件（不含机器信息或凭据），再启动看板服务：

```sh
git clone https://github.com/physics31415926/fl-plugin-upgrade-workflow
cd fl-plugin-upgrade-workflow
python -B scripts/configure.py           # 生成 runs/configured/projects.json 和启动命令
python -B scripts/flflow.py serve --projects-config runs/configured/projects.json
```

Codex 和 Harness 插件各自连接这个看板，不会重复拉起。

---

## 配置项（Harness 侧边栏）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `repoPath` | 自动检测 | 指定路径优先，留空时查找本机工作副本 |
| `flagscaleAgentPath` | 自动检测 | 指向 FlagScale-Agent 仓库根目录，供两种执行方式定位 [Workflow 技能文件](integrations/dsh-plugin/README.md#workflow-技能文件) |
| `autoClone` | `true` | 找不到工作副本时是否自动克隆，关闭后仍会检测本地副本 |
| `autoStart` | `true` | 插件激活时是否自动拉起看板进程 |
| `port` | `8766` | 看板回环端口 |
| `pythonPath` | PATH 上的 `python` | 需要 3.11+ |
| `githubTokenEnv` | `GITHUB_TOKEN` | 读取 GitHub token 的环境变量**名**（值存凭据库，不写在这里） |

---

## 面板功能

### 适配进展（后端视图）

- 切换项目（vLLM-Plugin-FL / SGLang-Plugin-FL）和目标分支
- 每个 backend 显示：匹配 PR、CI 状态、验收门禁通过数、已合入状态
- CI 判定范围：**只统计对应 backend 的真实测试 job**，准备和通知步骤不计入，同一提交的多次 workflow 运行独立选取；后续运行完全跳过该 backend 时不覆盖已有结果
- 未自动匹配到 PR 时，列出候选 PR，点「固定」即可（固定按分支分别记录）

### 设备视图

- GPU 机群实时状态，可按厂商筛选
- 设备状态由看板后台 SSH 采集，独立于分支

### Harness 工作流

**接手已有工作**时，先进入「工作流 → Workflow 运行」，点击「只看待处理」，按项目、分支和后端找到原运行。网页和 Harness 上点击处理建议可展开相应检查点或运行信息。Codex 展示只读提示，处理证据或授权请进入本机管理页。需要继续开发时优先打开原会话，避免重复启动。

- **待核验或失败**时，先看核验理由和证据。补全缺项后用新的尝试次数上报。上游步骤重做后，按提示重新验证受影响的后续步骤。
- **待人工确认**时，先核对新增模型、设备和测试范围。确认范围后仍需实际测试。运行中尚未上报的普通步骤不会单独触发待处理提醒。
- **已完成**只描述会话状态。「已通过」只统计明确标记为 `passed` 且没有阻塞检查点的运行。精度报告须分别复核生成行为、固定前缀数值一致性、任务质量和服务功能。详见[检查点核验与恢复](docs/DEPLOYMENT.md#harness-workflow哪些检查点会停下来)。

**开始新工作**时，进入「新建 Workflow」，选定项目、分支和类型。对照「执行计划」核对技能、步骤和人工确认事项。版本升级默认选择 CUDA，单后端适配和精度对齐需要明确选择一个目标后端。精度对齐可在 Harness 或网页中分别填写模型与修订、原生基线、测试用例和验收阈值，提交时会将已填内容追加到目标。下表示例中的方括号可替换为实际要求。

| 工作流 | 目标示例 |
| --- | --- |
| 版本升级 | 升级到 [上游版本]，保留 [现有接口行为]，回归 [用例集]。列出新增模型和测试计划，等我确认范围后再测。 |
| 单后端适配 | 只处理 [后端]。用 [最小输入和复现命令] 复现 [现象]，预期 [结果]。修复后回归 [相关用例]，记录基线与候选提交。 |
| 精度对齐 | 使用 [模型与修订]、同框架同版本的 [原生基线] 和 [候选实现]，共用 [输入与采样设置]。按预先约定的 [指标和阈值] 比较，列出未测项。 |

网页表单会显示技能名和可编辑的完整提示词。切换目标后，若提示草稿需要复核，可选「使用当前模板」，也可「恢复手动草稿」并核对后保留。草稿仅保留在当前项目的表单中。缺少技能时先检查 [FlagScale-Agent 路径](integrations/dsh-plugin/README.md#workflow-技能文件)，再点「重新生成」。

默认执行器是 Harness，也可选择 FlagScale。勾选「模拟运行」只检查表单，不启动会话、探测设备或执行测试。确认后取消勾选再启动。运行详情和 FlagScale 会话中的「我们组装的 Prompt」可查看任务提示词。

### 任务视图

- 查看 Agent 任务：计划、消息、进展、对话记录，可发送后续消息
- 新建任务：选分支、provider（`codex` / `claude` / `flagscale`）、补充远端工作目录
- 任务页的「新建任务」只做准备。需要立即执行时，使用「新建 Workflow」。

### 分支与 CI 管理

- 从现有 dev 分支切出下一版本分支（如 0.5.0-dev → 0.6.0-dev），通过 PR 配好前向同步
- 「开启 CI」提一个把新分支加进 `ci.yml` 的 PR
- 看板仓库有新提交后标题栏提示，一键重启看板进程

### 凭据管理

- Claude API key 和 JumpServer 密码可在面板内填写
- GitHub：已登录 `gh` CLI 时自动识别；或在面板内填 token
- 凭据走 POST 请求体，不落盘、不回显、不写浏览器存储

---

## FlagScale Agent（可选）

### 安装

在运行看板的 Python 环境单独安装上游包：

```sh
python -m pip install "flagscale-agent @ git+https://github.com/flagos-ai/FlagScale-Agent.git"
python -B fl_dashboard/agents/flagscale_worker.py --check   # 验证兼容性，不调用模型 API
```

**也可仅同步技能和知识库**（不安装原生 agent）：

```sh
python scripts/setup_flagscale_agent.py                     # 同步技能，可选 clone
python scripts/setup_flagscale_agent.py --install-schedule  # 注册每日自动更新
```

### 配置

在看板的任务页（`/sessions`）打开 **FlagScale Agent 本机 API 配置**，填写 API key、模型、Base URL 和 API 协议（Anthropic / OpenAI 兼容）。Key 由 Windows DPAPI 加密保存在本机，不回填、不落日志。

填写服务地址和密钥后，点击「默认模型」可自动从 `/v1/models` 探测可用模型列表，也可手动输入模型 ID（服务不提供列表时）。点击「验证并保存」会向模型服务发送一条简短测试消息，验证连通性后保存配置；验证会产生少量模型费用。更换服务地址时必须重新填写密钥。

**仅网页 + 仅大模型 API 部署**（不需要 Harness 或 Codex CLI）：展开面板内的「本地路径」折叠项，分别填写：

| 字段 | 说明 | 留空行为 |
| --- | --- | --- |
| Python 解释器路径 | 安装了 `flagscale-agent` 的 Python 解释器绝对路径 | 优先用运行时配置的 `flagscale_python`，再退回 `sys.executable` |
| FlagScale-Agent 仓库路径 | 含 `flagscale_agent/skills/` 的本地 checkout 根目录，或设置环境变量 `FL_FLAGSCALE_AGENT_PATH` | 自动在兄弟目录、`~/GitHub`、`~/.agents/skills` 下搜索 |

这两个字段为空时不影响标准 Harness/Codex 部署，只在独立 Web 部署中才需要填写。

Windows 下 worker 自动为上游的 Unix `fcntl.flock` 会话锁提供真实文件锁兼容；不改安装包，不禁用并发锁。

### 会话管理

「FlagScale 会话」列出所有项目的会话，可按名称、项目、分支或编号搜索。点击名称打开对话，支持跟进（FlagScale 创建新执行轮次，复用原工作目录和上下文）。

新建 Workflow 时可单独为该会话指定模型；已有会话可在对话输入框下方切换下一轮模型，选「跟随默认模型」恢复使用本机默认值。切换不会启动任务或影响其他会话。

执行结束后可以归档会话：归档保留消息和工作目录，从两端的 Workflow 运行列表隐藏，并允许在同一分支和 backend 新建会话。归档不停止远程进程或清理磁盘。切换「已归档」可只读浏览历史。恢复会话后工作流记录重新显示，不会自动重新执行任务。此外支持随时重命名会话。

---

## 安全边界

- 浏览器不直连看板，只走插件代理的**只读白名单**，含机器身份或凭据位置的接口一律拒绝
- 出站前裁剪字段、脱敏自由文本（路径、主机、IP）；浏览器拿不到任何文件系统路径
- 创建任务和填写凭据只能由人在面板里操作，不进 Agent 工具
- 看板无内置身份认证，依靠回环绑定与 Host/Origin 检查；局域网共享入口只读

完整安全说明和已知限制见 [Harness 插件 README](integrations/dsh-plugin/README.md)。

---

## 本地开发

```sh
git clone https://github.com/physics31415926/fl-plugin-upgrade-workflow
cd fl-plugin-upgrade-workflow
python -m unittest discover -s tests -q         # 运行测试（无 GPU、无付费 API）
```

修改工作流界面时，在仓库根目录执行以下命令。三端的待处理判断和目标提示共用 `web/react/workflow-guide.js`，构建时会同步到两个离线插件。

```sh
npm ci --prefix web
node scripts/sync_dsh_styles.cjs
npm run build --prefix web
node --test tests/*.cjs
```

测试不需要真实 GPU 或模型 API key；FlagScale 生命周期测试需设置环境变量 `FLFLOW_TEST_FLAGSCALE_PYTHON` 指向安装了上游包的 Python 解释器。

代码结构：

| 路径 | 内容 |
| --- | --- |
| `fl_dashboard/` | 看板服务：监控、任务管理、Agent 接入、验收归档 |
| `fl_dashboard/monitoring/branch_monitor.py` | 分支 CI 和 PR 状态采集 |
| `fl_dashboard/agents/` | Codex / Claude / FlagScale Agent 接入 |
| `integrations/dsh-plugin/` | Harness 插件（前端面板） |
| `integrations/codex-plugin/` | Codex 插件（MCP 服务和 MCP Apps 页面） |
| `scripts/` | 配置向导、发布脚本、preset 同步 |
| `tests/` | 覆盖监控、Agent、协议和打包的单元回归测试 |
| `examples/` | 项目、workflow、branch-monitor 配置样例 |

---

## 新增项目或 Workflow

复制 `examples/projects.example.json`，在 `runs/configured/projects.json`（或 `--projects-config` 指定的路径）中增加一个 project 条目，填入仓库路径、目标分支、模型和 backend 列表，重启看板即生效。每个项目独立采集 PR、CI 和验收数据。

---

## 发布新版本（维护者）

```sh
python scripts/release_dsh_plugin.py 0.7.3 --dry-run          # 预览操作
python scripts/release_dsh_plugin.py 0.7.3 --publish --sync   # 提交、打 tag、推送并建 GitHub Release
```

脚本会更新版本号、生成 Harness `.tgz` 和 Codex `.zip`，推送并上传到 Releases。

---

## 未来规划

见 [Issue #40 路线图追踪](https://github.com/physics31415926/fl-plugin-upgrade-workflow/issues/40)：多 workflow 步骤追踪、失败自动重试与人工审核、workflow 运行看板，以及通用适配平台的功能需求。
