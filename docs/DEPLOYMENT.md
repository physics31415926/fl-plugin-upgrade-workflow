# 部署与局域网访问

本机控制台提供双仓库监控与 agent 任务管理；局域网入口提供免登录的只读进度页面。首次部署先运行配置向导和本机页面，再按需增加 LAN 入口。

局域网页面的「工作流」入口（`/workflow?project=vllm` 或 `/workflow?project=sglang`）只展示所选项目的运行摘要：工作流类型、执行器、后端、状态和开始时间。它需要现有的 loopback 控制服务和分享服务的 `--control-url`。没有运行记录时列表为空；服务不可达时显示错误。该入口不分享会话内容、机器信息或控制权限。更新本机 Harness 插件不会更新常驻分享进程；部署新版后请用原配置重启分享服务。

以下多行命令使用 PowerShell 续行符。Linux / macOS 使用 `python3`，将参数写成一行或用 `\` 续行；Windows 常驻步骤仅适用于 Windows。

## Harness Workflow：哪些检查点会停下来？

| 步骤 | 如何放行 |
| --- | --- |
| 环境准备、版本基线、回归或定向验收、PR 与 CI | 控制器核对探针、Git、执行器或指定 backend 的 CI 记录。证据匹配就继续，不需要人工签字。 |
| 差异分析、兼容适配、复现定位、后端适配 | 可由项目配置的独立 AI 审核器按本步标准检查证据。通过后不再要求人工确认；缺少独立证据时优先补证，模型判断不替代实际复现或测试。 |
| 精度对齐（`precision_check`） | 环境准备沿用环境探针。第 2 至 7 步逐步上报脱敏证据编号，`record_only` 表示仅记录，可继续收集证据。第 8 步由操作员核对基线、输入、预设阈值、四项结论和证据时效。普通回归或服务启动成功不能替代精度证据。 |
| 范围确认、新版本支持模型测试前的授权 | 范围由人决定，不能由 AI 代批。模型测试获准后，仍按实际测试结果核验，不需要为通过的结果再签一次。 |

**黄色不等于等人审批。** 先展开节点看原因：缺配置就补一次项目配置，缺证据就用新的尝试提交正确引用。只有范围授权、自动审核无法判断或存在争议时，才需要操作员介入。页面轮询不会调用模型、重审历史或改写运行状态。核验结果带 `config_missing: true`（页面显示「缺项目配置，未阻塞」）时，表示只是项目还没有部署这项自动核验所需的配置：该步仍为黄色，但**不会挡住下一步**，在下一步前把缺项告诉操作员即可。

在本机 Workflow 时间轴上点任一节点，查看本步的结果、证据来源和核验理由。新的 Harness 检查点上报时控制器自动核验，不需要设置人工审核口令。绿色表示已核验通过；红色表示对应证据明确失败；黄色表示已上报但证据不足，或只缺项目配置。Agent 的摘要、“全部通过”、其他 backend 或历史版本的绿灯，都不能单独放行。缺项目配置（`config_missing`）的黄色步骤不计入阻塞门禁，直到管理员补齐配置；其余黄色仍需补证或人工判断。自动核验不执行测试、不提交 PR，也不代替新增模型测试前的人工范围授权。

**步骤恢复。** 自动核验判定失败（红色）或证据不足（黄色）后，可在本机 Workflow 时间轴展开该运行，点「从第 N 步恢复」（或对本机控制服务提交 `POST /api/workflow-control?project=<项目ID>`，请求体为 `{"op":"retry_step","run_id":"<运行ID>"}`）。只有 Harness 执行器在运行空闲（非运行中、没有待处理请求）且当前门禁停在这一步时才显示该入口。控制器把恢复请求排队，等原 Harness 会话空闲后再投递：要求它在原会话只重做当前这一步，先用 `report_step` 报告该步，再以新的 `attempt` 调用 `report_checkpoint` 提交新结果，并附上上次的核验原因。已上报等待人工审核（`reported`）或等待范围确认（`waiting_approval`）的步骤不提供恢复；FlagScale 执行器也没有该入口。恢复只是要求重新提交，仍要经过同样的自动核验，不会自动放行任何检查点。

`report_checkpoint.evidence` 是查找可信证据的**引用**，不是结论：环境准备用 `env <probe_id> <40位提交SHA>`，版本基线用 `git <40位基线SHA>`，本机严格执行器用 `flflow <执行器run_id> <40位提交SHA>`，GitHub Actions 用 `ci <Actions run ID> <40位提交SHA>`。环境探针不需要加载模型，也不能用提前执行后续回归代替。CI 还需在项目 monitor 配置的 `checkpoint_ci` 按 backend 登记必需 workflow ID 和确切 job 名；下例为占位值，需替换为项目真实配置，不能照抄当作通过标准：

```json
{"checkpoint_ci":{"cuda":{"workflow_id":12345,"required_jobs":["test-cuda / build","test-cuda / regression"]}}}
```

**证据来源配置。** 只核验读取已有结果，不自动调度 CI 或选择 GPU。对 `ci` / `flflow`，不能仅凭“在相近时间执行过同一提交”认领另一条运行。由可信调度器在私有 `checkpoint_bindings_file` 中写入 `{ "<Harness run_id>": { "5:1": "flflow <执行器run_id> <提交SHA>" } }`（`5:1` 为步骤:尝试）；也可在 monitor 的 `checkpoint_bindings` 静态配置相同结构。绑定文件使用绝对路径，放在仓库和 Agent 工作区之外。只允许受信调度器写入，控制器只读；没有独立写入权限边界时，不应将文件作为可信来源。

对于环境准备，由管理员在 monitor 中配置 `checkpoint_environment_file`（同样是绝对路径、仅可信探针可写）。每个 backend 的 `checkpoint_environment`（`device_type`、精确 `device_model`、`packages` 及非发布引用的 `target_ref`）是可选收紧项：未配置时直接按探针实测的设备与目标版本 `target_vllm_ref` 核验引擎版本；配置了才额外比对声明的设备型号和软件包版本。探针在**指定设备和解释器环境**中运行，使用当前 worktree 的实际分支、提交、设备和版本信息生成回执；配置期望值或填写包名不等于探测成功。只保存最新快照，因此较早结果被替换时须重新采集。`python -I scripts/checkpoint_env_probe.py --help` 可查看调用方式。探针本身和配置也必须由可信账户维护；不要在 Agent 控制的代码副本中运行可信写入程序。

历史报告不会在页面轮询时被重写或自动放行。要对一条运行中各步最后一次上报做只读复核，运行以下命令（`--state-dir` 指向包含 `workflow-receipts.json` 的目录）。输出预览不会更改节点颜色、授权或任务状态。

```text
python -B scripts/preview_checkpoints.py --projects <项目配置文件> --state-dir <私有状态目录> --project <项目ID> --run <工作流运行ID>
```

**一次配置独立 AI 审核。** 以下是项目 monitor 的示例片段，仅对「后端适配」设置审核标准。将模型名、允许读取的仓库相对路径及标准替换成项目的实际值。服务必须已在该地址运行；配置不会安装模型，也不会启动服务。不要将 API key 写入项目文件。

```json
{
  "checkpoint_ai_review": {
    "enabled": true,
    "reviewer_id": "local-review",
    "endpoint": "http://127.0.0.1:8000/v1/chat/completions",
    "model": "your-local-review-model",
    "paths": ["vllm_fl/*.py"],
    "criteria": {"backend_adapt:4": ["核对改动只影响目标 backend，其他 backend 保留原行为"]}
  }
}
```

工作 Agent 上报 `review <40位基线SHA> <40位候选SHA>`；可信调度器须预先按同一运行、步骤和尝试绑定该引用（格式同上文 `checkpoint_bindings`）。仅有 Agent 自评或一个未经绑定的 diff 不够。优先使用本机审核端点；不要为了放行而扩大源码发送范围或用模型意见覆盖失败的 CI。

`endpoint`、`model` 和 `api_key_env` 可以省略：未写出的字段使用工作台「模型设置」里已配置的 OpenAI 兼容模型及保存的 API key（FlagScale 模型设置优先，其次 Agent 设置），显式写出的字段优先；凭据不会出现在接口响应或核验理由中。工作台也没有可用的模型配置时，该步按 `config_missing` 处理，不会调用模型。

`criteria` 的键为 `version_upgrade:3`（差异分析）、`version_upgrade:4`（兼容适配）、`backend_adapt:3`（复现定位）、`backend_adapt:4`（后端适配）。复现定位还需 `checkpoint_reproduction_file`：由可信执行器在仓库外写入 JSON，包含 `schema_version: 1`、`project_id`、`run_id`、`branch`、`backend`、`step`、`attempt`、`base`、`head`、`reproduced: true`、`started_at`、`finished_at` 和简短脱敏的实测 `observations`。时间须落在本次尝试内。缺失或不匹配时不调用模型。若使用远程审核，须经项目明确授权，在同一配置中设置 `allow_remote_source: true` 并使用受信 HTTPS 服务；`api_key_env` 只能填写凭据环境变量名。

人工核验默认关闭。要启用，请由操作员选择独立高熵口令（至少 16 个字符），在可信终端生成其 UTF-8 字节的 SHA-256 小写十六进制摘要，仅在**启动本机控制看板的进程环境**设置 `FL_CHECKPOINT_REVIEW_KEY_SHA256`，然后重启看板。不要把原始口令写入项目、命令行、Agent 对话或任务环境。示例：

```powershell
$env:FL_CHECKPOINT_REVIEW_KEY_SHA256 = python -c "import getpass,hashlib; print(hashlib.sha256(getpass.getpass('Checkpoint review key: ').encode()).hexdigest())"
```

从该终端按原配置启动看板；已运行的服务不会读取后来设置的环境变量。也可以在维护窗口停止原控制进程，在**可信本机交互终端**用下列命令代替原来的 `serve` 启动命令，保留所有原 `serve` 参数。脚本两次隐藏输入口令，只将摘要交给新进程，不保存口令、不更改机器范围的环境变量，也不会批准任何检查点。不要并行启动第二个控制器。

```text
python -I scripts/configure_checkpoint_review.py --projects-config <原项目配置> <其他原serve参数>
```

在私有网页展开相应步骤，核对独立证据后提交结果。单纯放行不表示会话已恢复；如选择继续，仍以工作台显示的派发及会话状态为准。局域网分享页没有审核入口。

## 首次配置

准备 Python 3.11+、Git、工作台源码，以及要监控的 vLLM-Plugin-FL / SGLang-Plugin-FL 本地 Git checkout。看板使用 Python 标准库，不需要安装 vLLM、SGLang 或 GPU 运行包；Linux 常驻时可选用 tmux，Windows 使用下文的计划任务。

插件 checkout 必须有目标分支的远端引用及要验收的提交。配置向导只读取本地 Git 信息，不执行 clone、fetch、GPU 命令或 agent 任务。缺少分支时，先自行检查 remote 并 fetch，例如：

```powershell
git -C 'C:\work\vllm-plugin-FL' remote
git -C 'C:\work\vllm-plugin-FL' fetch upstream
git -C 'C:\work\sglang-plugin-FL' fetch upstream
```

将示例路径和 `upstream` 换成自己 checkout 的实际值。可选安装并以部署用户登录 `gh`，提高 GitHub PR / CI 查询配额；没有 `gh` 时仍可查询公开 API。创建 agent 任务时，另准备对应的 Codex / Claude CLI 或 FlagScale Agent Python 环境、认证和 SSH 环境。只读 LAN 不需要 agent CLI 或 API key。

在工作台目录打开终端，运行向导：

```powershell
python -B scripts/configure.py
```

依次选择项目、插件路径、remote、目标分支、私有输出目录和本机端口。默认选择两个项目，输出到 `runs/configured/`，端口为 `8766`。生成内容包括 `projects.json`、所选项目的 `branch-monitor*.json` 和 `launch.json`；两边会话与验收目录独立，生成文件由 Git 忽略。

只监控一个项目也可以，例如：

```powershell
python -B scripts/configure.py --projects sglang
```

批量或重复部署时使用非交互参数；以下路径和分支仅为示例：

```powershell
python -B scripts/configure.py --non-interactive --projects vllm sglang `
  --vllm-repo 'C:\work\vllm-plugin-FL' --vllm-remote upstream --vllm-branch '0.4.0-dev' `
  --sglang-repo 'C:\work\sglang-plugin-FL' --sglang-remote upstream --sglang-branch 'dev/0.5.18' `
  --output-dir runs/configured --port 8766
```

生成的配置只保留模型、模式和 backend 等通用默认值，不带入示例里的历史 PR、Gate 通过记录或会话服务连接。模型和模式可用 `--vllm-models` / `--sglang-models`、`--vllm-modes` / `--sglang-modes` 覆盖，或在生成的监控 JSON 中修改。

配置向导默认拒绝覆盖已有文件。已有配置可直接继续使用；需要另一套配置时选择不同的 `--output-dir`。只有确认要替换生成文件并自行备份后才使用 `--overwrite`，它不会保留手工修改。重新配置不会重启正在运行的服务；旧 owner、会话目录和已有私有配置应由维护者单独管理。

源码可通过 Git 或发布归档迁移。机器档案、SSH 私钥、个人 Codex 登录目录及 DPAPI 密文不随源码迁移；在新机器上以部署用户重新配置。已有验收文件由维护者单独导入对应证据目录，未导入的记录会显示缺失。

## 启动本机页面

先检查生成配置，再启动前台服务：

```powershell
python -B scripts/start_dashboard.py --check-only
python -B scripts/start_dashboard.py
```

默认读取 `runs/configured/launch.json`，打开 [本机看板](http://127.0.0.1:8766/)。启动器使用配置中的 Python 和 projects 文件；完整控制台只监听 `127.0.0.1`。终端保持运行，`Ctrl+C` 结束这次前台服务。

使用其他输出目录或临时端口时：

```powershell
python -B scripts/start_dashboard.py --config runs/configured-alt/launch.json --port 8876 --check-only
python -B scripts/start_dashboard.py --config runs/configured-alt/launch.json --port 8876
```

`--port` 只覆盖本次启动参数，不修改配置文件。需要长期使用新端口时更新对应 `launch.json`。

双仓库首页分别显示两个项目；详情为 `/monitor?project=vllm` 和 `/monitor?project=sglang`。各项目的缓存、采集时间和错误状态独立。任务控制默认只通过本机入口使用；启用完整权限分享后，也可由获授权的访问者使用。首次完成 Agent 登录或 API 配置及 SSH 非交互连接后，在任务页选择设备和 Agent 即可创建；补充说明可选，远端目录自动分配。自定义连接和验收参数放在高级设置中。

## 局域网免登录阅读

准备主机的固定 RFC1918 IPv4 地址，以及包含该地址的 HTTPS PEM 证书和未加密 PEM 私钥。以下用 `192.168.10.20` 示意，替换为这台主机真实的内网地址；该地址应固定或设置 DHCP 保留。

先检查，再在另一个终端启动独立的只读服务：

```powershell
python -B scripts/start_dashboard.py --lan --lan-ip 192.168.10.20 --lan-port 8767 `
  --tls-cert runs/tls/dashboard-cert.pem --tls-key runs/tls/dashboard-key.pem `
  --refresh-interval 300 --check-only

python -B scripts/start_dashboard.py --lan --lan-ip 192.168.10.20 --lan-port 8767 `
  --tls-cert runs/tls/dashboard-cert.pem --tls-key runs/tls/dashboard-key.pem `
  --refresh-interval 300
```

另一个配置目录可增加 `--config <launch.json>`。LAN 模式使用同一 projects 配置，直接提供 HTTPS 与免登录查看、资源手动刷新路由，不创建任务执行器。启动器自动将设备页连接到 launch 配置中的本机控制端口，供访客读取缓存和手动触发采集；本机控制服务需同时运行，页面可以关闭，无需启用管理分享。它仅接受具体的 `10.x.x.x`、`172.16.x.x–172.31.x.x` 或 `192.168.x.x` 地址，拒绝 `0.0.0.0`、主机名、loopback 和公网地址。

访问者打开 `https://192.168.10.20:8767/`。本机完整控制台继续使用 `http://127.0.0.1:8766/`。普通 LAN 访问不读取登录密码环境变量，新建、跟进、审批、停止任务与机器管理请求均返回 `405`，私有配置和原始日志接口不开放。专用授权链接见下文。启动器不会自动生成或信任证书、修改防火墙、注册计划任务。

### 证书准备

优先使用内部 CA 签发的证书，Subject Alternative Name（SAN）应包含访问者使用的内网 IP 或域名，并让访问者设备信任该 CA。服务读取 PEM 证书链和未加密 PEM 私钥，不直接读取 PFX 或 Windows 证书库。

若已安装 OpenSSL，可手动生成临时自签名证书。以下命令在工作台目录执行，仅用于新建证书；文件已存在时停止，避免覆盖现有私钥：

```powershell
$lanIp = '192.168.10.20'
$tlsDirectory = Join-Path (Get-Location).ProviderPath 'runs\tls'
$certPath = Join-Path $tlsDirectory 'dashboard-cert.pem'
$keyPath = Join-Path $tlsDirectory 'dashboard-key.pem'
if ((Test-Path -LiteralPath $certPath) -or (Test-Path -LiteralPath $keyPath)) {
    throw 'Certificate or key already exists; reuse it or choose a new directory.'
}
New-Item -ItemType Directory -Path $tlsDirectory -Force | Out-Null
$deploymentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
icacls $tlsDirectory /inheritance:r /grant:r "${deploymentUser}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F'
if ($LASTEXITCODE -ne 0) { throw 'Unable to restrict the TLS directory permissions.' }
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 365 `
  -subj '/CN=FL dashboard' -addext "subjectAltName=IP:$lanIp" `
  -addext 'extendedKeyUsage=serverAuth' -addext 'basicConstraints=critical,CA:FALSE' `
  -keyout $keyPath -out $certPath
if ($LASTEXITCODE -ne 0) { throw 'Certificate generation failed; inspect the output before retrying.' }
openssl x509 -in $certPath -noout -fingerprint -sha256
```

OpenSSL 仅用于这个可选步骤，不是看板依赖；参数见 [OpenSSL req 文档](https://docs.openssl.org/3.0/man1/openssl-req/)。核对证书 SHA-256 指纹后，将公开证书交给访问者，并按团队要求加入其设备的信任库。未经信任时浏览器会显示证书警告。不要分发私钥或使用测试代码中的 `explicit_dummy` 证书。

证书及私钥放在忽略的本地运行目录，私钥目录仅授权部署用户和 SYSTEM。证书到期或内网 IP 变化后重新签发，并由维护者重启该 LAN 服务。

### Windows 防火墙

只有开放入站端口需要管理员 PowerShell。将 IP、端口和允许网段改为实际值后，单独执行：

```powershell
$ruleName = 'FLFlow-LAN-HTTPS-8767'
if (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue) {
    throw 'Firewall rule already exists; inspect it before changing it.'
}
New-NetFirewallRule -Name $ruleName -DisplayName 'FL dashboard LAN HTTPS' `
  -Direction Inbound -Action Allow -Protocol TCP -LocalAddress 192.168.10.20 `
  -LocalPort 8767 -Profile Private,Domain -RemoteAddress LocalSubnet
```

可将 `LocalSubnet` 换成团队使用的明确 CIDR，例如 `192.168.10.0/24`。不要为本机控制台的 `8766` 开放入站规则。规则仅适用于 Private / Domain 网络；路由、无线客户端隔离和企业策略也会影响访问。

常驻主机需保持开机并关闭休眠。从另一台设备验证 HTTPS 首页及 `/healthz`，再交付入口地址；主机监听成功不代表其他设备已能访问。

## 完整权限分享链接

普通 LAN 地址仍免登录只读。启用此功能后，在本机首页或任务页点击「访问分享」，填写可选备注、选择 1 小时 / 24 小时 / 7 天 / 永久有效（可撤销）并创建链接，默认 24 小时。链接仅创建时显示，复制给协作者即可，无需另设密码；列表中可随时撤销。分享管理只在本机开放。

持有链接者可查看完整任务和日志、创建与启动任务、跟进、审批、中断、删除或恢复任务，以及修改设备和 Agent 配置。操作使用部署主机已有的 SSH 与 API 配置，设置接口不会返回已保存的原始 API key。链接相当于管理凭证，转发后其他持有者也能使用。到期或撤销后，后续请求立即失去权限；已经启动的任务继续运行，可由本机中断。访问者点击「退出授权」恢复只读。

沿用前面的项目配置和受信任 HTTPS 证书，分别为本机服务和 LAN 服务增加分享选项（替换示例内网地址）：

```powershell
# 本机控制服务
python -B dashboard.py start --enable-access-sharing --share-public-url https://192.168.10.20:8767

# 另一个终端：LAN 服务
python -B dashboard.py start --lan --lan-ip 192.168.10.20 --lan-port 8767 `
  --tls-cert runs/tls/dashboard-cert.pem --tls-key runs/tls/dashboard-key.pem `
  --enable-access-sharing
```

两个服务默认共用 `runs/access-sharing/grants.json`，只保存授权摘要及有效期（永久链接保存明确的永久标志），不保存原始链接。自定义目录时给两条命令传入相同的 `--access-shares-file <absolute-path>`。启动配置的本机端口必须和实际控制服务一致；LAN 启动器据此连接 loopback 服务。分享目前要求直接 HTTPS 和根路径，不支持 `--base-path` 或外部控制服务。

使用既有 Windows 计划任务时，本机 launch JSON 的 `arguments` 末尾追加 `"--access-shares-file", "<absolute grants.json>", "--share-public-url", "https://192.168.10.20:8767"`。LAN deployment JSON 增加三个字段：

```json
{
  "access_shares_file": "<same absolute grants.json>",
  "control_url": "http://127.0.0.1:8766",
  "public_url": "https://192.168.10.20:8767"
}
```

底层 CLI 使用相同参数；LAN 的公开地址参数名为 `--public-url`，还需 `--control-url`。只开放设备查看与手动刷新时，`scripts/share_server.py` 可单独传入 `--control-url http://127.0.0.1:8766`，不需要分享存档或公开分享地址。完整权限请求在验证有效授权后转发给现有本机服务，LAN 不另建任务执行器。本机服务停止时管理请求会报暂不可用，普通只读监控仍可使用。

授权令牌位于链接的 `#` 片段，进入页面后立即从地址栏移除，再换取仅 HTTPS 可用的 HttpOnly 会话 Cookie；每次请求重新检查期限与撤销状态。永久链接不会自动到期，撤销立即生效；浏览器会话 Cookie 最长保留 24 小时，之后可重新打开原链接恢复授权。已有定时链接的有效期不会改变。不要将完整分享链接写入源码、日志或公开文档。

## Windows 登录后常驻

### 使用生成的本机配置

先完成前台验证并结束这次新部署的前台服务。手动后台启动与下面的计划任务选择一种；手动启动可运行：

```powershell
powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass `
  -File .\scripts\start_local_dashboard.ps1 -ConfigPath .\runs\configured\launch.json
```

启动器以隐藏窗口等待 Python，stdout / stderr 分别写入配置的日志；正常 stderr 不会使 Windows PowerShell 5.1 异常退出。默认生成日志为 `runs/configured/runs/local/dashboard.log`、同名 `.stderr` 和 `.launcher.log`。每次启动会重建 stdout / stderr 文件，需要保留时先归档。

需要登录后自动启动时，在工作台目录以部署用户执行以下代码。任务名称要与其他部署区分；示例检测到同名任务时拒绝覆盖，也不会停止现有 owner：

```powershell
$dashboardRoot = (Get-Location).ProviderPath
$launchPath = (Resolve-Path -LiteralPath '.\runs\configured\launch.json').ProviderPath
$launcherPath = (Resolve-Path -LiteralPath '.\scripts\start_local_dashboard.ps1').ProviderPath
$deploymentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskName = 'FLFlow-Configured-Local-8766'
python -B scripts/start_dashboard.py --config $launchPath --check-only
if ($LASTEXITCODE -ne 0) { throw 'Configuration or port check failed; do not register another owner.' }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    throw 'Task already exists; choose a distinct name or review it before updating.'
}
$powerShellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$actionArguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -ConfigPath "{1}"' -f $launcherPath, $launchPath
$action = New-ScheduledTaskAction -Execute $powerShellPath -Argument $actionArguments -WorkingDirectory $dashboardRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $deploymentUser
$principal = New-ScheduledTaskPrincipal -UserId $deploymentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $taskName
Get-ScheduledTaskInfo -TaskName $taskName
```

任务使用当前登录用户、最低权限，运行时限为零，异常退出最多重试三次、间隔一分钟，并忽略重复启动。该方式需要用户保持登录；不表示登录前就可访问。参数参见 Microsoft 的 [任务运行身份](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtaskprincipal) 和 [任务设置](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset) 文档。

日志可按生成配置读取：

```powershell
$launchSettings = Get-Content -LiteralPath .\runs\configured\launch.json -Raw -Encoding UTF8 | ConvertFrom-Json
Get-Content -LiteralPath $launchSettings.log_file -Tail 30
Get-Content -LiteralPath ($launchSettings.log_file + '.stderr') -Tail 30
if (Test-Path -LiteralPath ($launchSettings.log_file + '.launcher.log')) {
    Get-Content -LiteralPath ($launchSettings.log_file + '.launcher.log') -Tail 30
}
```

计划任务环境的 PATH 可能与终端不同。配置向导可通过 `--codex-executable` 记录 CLI 完整路径；安装路径变化时同步更新忽略的监控配置。使用同一部署用户保留 Codex 登录和 DPAPI 配置。

更新计划任务 Action 只影响下次启动；维护运行中的旧 owner 时，不通过重启加载启动器变更，以免中断任务。每个会话目录只由一个 owner 管理。

### LAN 服务常驻

LAN 可继续使用 `start_lan_dashboard.ps1`，手动准备忽略的 `runs/lan/deployment.json`。目录及日志父目录需提前创建；路径填写这台机器上的绝对路径，`projects_config` 指向生成的 projects 文件：

```json
{
  "python": "<absolute Python executable>",
  "host": "192.168.10.20",
  "port": 8767,
  "anonymous_lan": true,
  "projects_config": "<absolute runs/configured/projects.json>",
  "tls_cert": "<absolute PEM certificate>",
  "tls_key": "<absolute PEM private key>",
  "refresh_interval": 300,
  "log_file": "<absolute local LAN log>"
}
```

`anonymous_lan: true` 无需密码文件。先验证：

```powershell
powershell.exe -NoProfile -File .\scripts\start_lan_dashboard.ps1 -ConfigPath .\runs\lan\deployment.json
```

注册 LAN 任务时复用上面的计划任务代码，将 `$launchPath` 改为这个 deployment 文件、`$launcherPath` 改为 `start_lan_dashboard.ps1`，并将 `$taskName` 改为独立名称，例如 `FLFlow-Configured-LAN-8767`。其中 `--check-only` 检查改用上文 LAN 快捷启动命令及对应的 `launch.json`、地址和证书参数；deployment JSON 不传给 `start_dashboard.py`。先结束这次新部署的前台 LAN 服务，避免端口冲突；本机控制台继续独立运行。输出和错误分别写入 `log_file` 及同名 `.stderr`，启动异常记录在 `runs/lan/launcher-errors.log`。

需要登录认证时，省略 `anonymous_lan` 或设为 `false`，增加 `username` 与 `password_file`。使用 `ConvertFrom-SecureString` 保存由安全提示提供的 SecureString；DPAPI 密码文件只能由创建它的 Windows 用户解密，不能直接迁移到另一台机器。启动器只在进程环境中短暂提供密码。

## 高级部署

### 沿用已有配置

已有 `projects.json` 可直接启动本机控制台：

```powershell
python -B scripts/flflow.py serve --projects-config projects.json --host 127.0.0.1 --port 8766
```

要接入快捷启动器，可手动准备兼容的 launch JSON，再通过 `--config` 指定。Windows 的 `start_local_dashboard.ps1` 同样读取此格式：

```json
{
  "python": "<absolute Python executable>",
  "arguments": ["-u", "-B", "<absolute scripts/flflow.py>", "serve", "--projects-config", "<absolute projects.json>", "--host", "127.0.0.1", "--port", "8766"],
  "working_directory": "<repository directory>",
  "log_file": "<repository directory>/runs/local/dashboard.log"
}
```

`python` 指向真实 Python 可执行文件；Windows 启动器要求 `.exe`，不接受 shell shim。`arguments` 是 argv 数组，不是 shell 命令。旧 Windows 启动器还支持单独的 `program` 字段指定 `flflow.py`，此时 `arguments` 从 `serve` 开始。私有启动配置放在 `runs/` 下，并仅由本机维护者编辑。

双仓库可参照 `examples/projects.example.json` 配置各自的监控文件。普通只读访问不连接配置中的 `sessions_api_url`，不提供会话控制；原生任务和已落盘 agent 任务只投影脱敏状态。

### 只读服务与 Linux 常驻

`share_server.py` 提供独立只读入口，不创建 Codex 执行器，不开放机器配置、会话控制、原始验收文件或本地日志。可先以前台运行单项目配置：

```sh
python3 -B scripts/share_server.py --monitor-config branch-monitor.json --host 127.0.0.1 --port 8765
```

Linux 上确认配置后可在 tmux 中常驻：

```sh
tmux new-session -d -s flflow-dashboard 'exec python3 -B scripts/share_server.py --monitor-config branch-monitor.json --host 127.0.0.1 --port 8765'
tmux capture-pane -t flflow-dashboard -p
```

双仓库改用 `--projects-config projects.json`。服务默认定期采集，`--refresh-interval` 指定秒数；页面“读取最新状态”通过同源 JSON 请求触发采集，30 秒内重复请求合并，后台和手动采集串行执行。

已知 backend 的新适配 PR 使用 `codex/backend-<backend>-…` 分支名即可被自动发现；`corex` 另接受 `codex/backend-iluvatar-…`。发现只读取准确目标 base 分支的打开 PR，多个候选报告歧义。自定义 `backend_pr_discovery` 覆盖该 backend 的默认命名规则；手动有效关联和已验证合入结果优先。GitHub 查询失败会显示发现错误并保留已有配置。

### 已有开发平台或 HTTPS 反向代理

将平台端口代理连接到共享服务，配置 HTTPS 和团队访问权限。只有确认网关负责访问认证时才使用 `--trusted-ingress`；该参数不会创建认证。平台通过容器网络访问时，绑定容器可达的地址。

平台使用路径前缀时指定 `--base-path /your-prefix/`，通过带末尾 `/` 的入口访问。页面 API 使用相对 URL，网关应只转发看板服务端口。

独立反向代理可接入团队登录系统，也可设置 HTTP Basic 登录，密码通过 `FLFLOW_SHARE_PASSWORD` 环境变量注入，用户名通过 `--username` 设置。Basic 登录必须由 HTTPS 入口保护，密码不写入命令、源码、URL 或 PR。服务监听 loopback，由 Nginx 等代理转发到 `http://127.0.0.1:8765`。

### 需要密码的 LAN 直接 HTTPS

保留密码保护时，直接运行共享服务：

```sh
python -B scripts/share_server.py --projects-config projects.json --host 0.0.0.0 --port 8767 --tls-cert runs/tls/dashboard-cert.pem --tls-key runs/tls/dashboard-key.pem
```

部署环境先设置 `FLFLOW_SHARE_PASSWORD`，访问者使用默认用户名 `viewer` 或 `--username` 指定的用户名登录。`0.0.0.0` 表示所有 IPv4 接口，仍需限定防火墙允许的网段；免登录模式必须绑定具体 RFC1918 地址。

`--tls-cert` 和 `--tls-key` 必须成对提供，证书加载发生在采集缓存和后台线程启动之前；缺失、不可读或 PEM 无效会明确报错。直连 HTTPS 要求 TLS 1.2 或以上，原有 loopback HTTP 与反向代理部署兼容。

### 临时 SSH 访问

有开发机 SSH 权限的维护者可自行转发只读服务端口：

```sh
ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 <development-host>
```

然后访问 `http://127.0.0.1:8765/`。各访问者需要自己的 SSH 隧道。

## 验证与维护

- 检查共享入口的 `/healthz` 和 `/api/capabilities`，确认 `read_only: true`。
- 从访问者网络检查首页、CI / Gate 数据以及带前缀的 API。
- 未授权访问不能读取任务、机器、日志或原始证据；仅 `/api/branch-refresh` 接受符合认证和同源检查的 JSON POST。启用分享时，另验证链接登录、到期、撤销和退出后恢复只读。
- Windows 查看配置的 stdout、`.stderr` 和启动器日志；Linux 查看 tmux 输出。
- 采集失败显示最后采集时间和错误，不把未知状态当作通过。

Codex / Claude / FlagScale Agent 的创建、启动、跟进和配置通过本机完整控制台或有效的完整权限分享使用。Claude 与 FlagScale 的 API key 分别使用当前 Windows 用户的 DPAPI 加密保存在忽略目录；服务或计划任务使用同一 Windows 用户。LAN 不初始化 agent 设置或执行器；未授权的 `/api/agent-settings`、`/api/agent-providers` 及私有原件接口均不开放。

原生子会话和已落盘任务的共享状态仅包含安全的 backend、分支、状态、阶段和时间。历史实验记录在 LAN 页面指向 GitHub PR，本机入口可读取经哈希验证的 UTF-8 存档。更多配置见 [高级配置与验收参考](REFERENCE.md)。
