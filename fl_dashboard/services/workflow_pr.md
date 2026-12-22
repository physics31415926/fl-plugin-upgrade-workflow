### PR Category
<Core | Vendor | OP | Tools | Others，选一项>

### PR Type
<User Experience | New Features | Bug Fixes | Improvements | Performance | Breaking Change | Deprecations | Test Case | Docs | Others，选一项>

### Description
<升级前后版本或适配目标、原因、影响范围和明确排除项。列出上游、基线和当前 HEAD 的完整提交 SHA。>

### Related Issues
<Related to #编号，确定能关闭才用 Fixes #编号。无关联填 N/A。>

### Changes
- <按子系统说明兼容改动、后端路径、清理项及保留的定制>
- <列出回退路径、调度或图模式限制、CI 矩阵与用例调整>

### Testing
#### Environment
- <硬件型号与卡数、驱动、框架、Python、PyTorch、依赖和镜像版本>
- <FlagGems、FlagTree、FlagCX 各自的 revision 及同一运行中的算子、编译、集合通信启用证据。未覆盖的明确说明>

#### Current HEAD
| 测试范围 | 命令或用例 | 通过 | 失败 | 跳过 | 结果 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- |
| 单测与静态检查 | 待填 | — | — | — | 未执行 | — |
| 功能与分布式 | 待填 | — | — | — | 未执行 | — |
| 离线示例与服务 | 待填 | — | — | — | 未执行 | — |
| 性能基准 | 吞吐、首 token 延迟和基线变化 | — | — | — | 未执行 | — |

#### Model validation
<升级时写明人工确认的新增模型、覆盖范围、确认时间和排除原因。未确认的标记待确认。>
| 模型与修订 | 后端 | TP | 图模式 | 场景 | 并发与请求数 | 校验方法 | 结果 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 待填 | — | — | — | — | — | — | 未执行 | — |

#### CI
<当前 HEAD 的实际测试作业、运行链接和状态。单列缺失的必需作业。>

#### Historical evidence
<旧 SHA 与历史结果，仅供参考。>

#### Limitations and follow-ups
<分开列出未测后端或场景、基础设施阻塞、已知限制及本次范围外的后续事项。>

### Checklist
- [ ] I have run the existing tests and they pass
- [ ] I have added tests for my changes (if applicable)
- [ ] I have updated the documentation (if applicable)
