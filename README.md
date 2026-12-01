# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

**让 Gemini 在你的电脑或服务器上编写代码。**

Remote Coding MCP（RCM）是一个自托管的远程编码 MCP 服务，为 Gemini App（或其他支持 MCP 的 AI 客户端）提供持久化工作区、代码读写、命令执行与 GitHub 协作能力。你可以直接使用内置的 **Native** 运行时（支持 Linux `bubblewrap` 沙箱），也可以按需复用 **Pi**、**Codex** 或 **DSH** 的编码工具层。

```text
Gemini App (or other MCP client)
                │
                ▼
        Remote Coding MCP
                │
     Native / Pi / Codex / DSH
                │
       Workspace + GitHub
```

## 快速开始

在 Linux 主机（Debian/Ubuntu 推荐，x86-64 / arm64）上运行一键安装脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

脚本默认安装 [GitHub Releases](https://github.com/shioochicqwq/remote-coding-mcp/releases) 上的最新正式版，不会从 `main` 构建服务。下面的向导和 `rcm connect` 需要包含这些功能的发布包；若尚未发布，请按[部署文档](docs/DEPLOYMENT.md)从源码构建并离线安装。

安装脚本会检查依赖（Git、ripgrep、Node.js ≥ `20.19.0`、`bubblewrap`），校验发布包 SHA-256 后启动包内的 `rcm setup`。新版交互向导依次完成：

1. 环境与沙箱检测
2. GitHub 凭证与授权仓库（`ALLOWED_REPOS`）配置
3. 编码运行时（默认 `native`）与隔离模式选择
4. 公网 HTTPS 入口（Caddy / Cloudflare Tunnel / 已有反代）配置与连通性检查
5. 注册 Gemini OAuth 客户端并启动 `systemd` 服务

如果在向导中跳过了接入步骤，之后随时可以执行以下命令注册或复用 Gemini 客户端并查看接入参数（加 `--verify` 可同时检测公网端点）：

```bash
sudo rcm connect
```

### 在 Gemini App 中添加 MCP 服务器

执行 `sudo rcm connect` 后，终端会输出所需的连接信息，并将机密写入受保护的 `0600` 文件（默认位于 `/etc/remote-coding-mcp/client-secrets/`）：

1. 打开 Gemini App 的自定义 MCP / Connected Apps 配置界面，选择添加自定义 MCP 服务器。
2. 填入 **MCP URL**（如 `https://mcp.example.com/mcp`，或指定某个已启用运行时的专属端点如 `/mcp/native`）。
3. 在 OAuth 配置中填入服务端生成的 **Client ID** 与 **Client Secret**（从上述 `0600` 文件读取）。
   - 请使用 Gemini 页面显示的精确回调地址。首次登记用 `sudo rcm connect --redirect-uri '<页面显示的回调地址>'`；更改已登记的地址用 `sudo rcm connect --rotate --redirect-uri '<页面显示的回调地址>'`。轮换后需要重新授权，但 Client ID 与已有工作区归属不变。
4. 保存并完成浏览器 OAuth 授权确认。

### 发给 Gemini 的第一条消息

连接成功后，可以先发一条只读检查请求验证链路：

> 请检查 `owner/repo` 的仓库结构，打开一个工作区并运行测试套件，告诉我当前测试结果。

确认正常后，可以继续让它修复问题并提交 PR：

> 请定位刚才失败的测试原因，修改代码并重新运行测试；确认全部通过后提交修改、推送分支，并向 `main` 创建一个 Pull Request。

> 其他部署方式（macOS `launchd`、Windows / WSL2、Docker Compose、本地离线 `--tarball` 安装、`--no-setup` 分步安装、以及 `--non-interactive` 无人值守部署）请参见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 使用示例

在 Gemini App 中直接用自然语言提出需求即可，无需手写 MCP JSON。以下 4 个核心场景覆盖日常开发流程：

1. **阅读仓库结构**
   > 帮我打开 `owner/repo`，梳理 `src/` 目录的模块划分，并找出配置加载和鉴权入口的代码位置。
2. **修改代码并运行测试**
   > 在当前工作区修复配置校验忽略空字符串的问题，补充单元测试并运行 `npm test` 验证。
3. **继续已有持久化工作区**
   > 列出我之前创建的持久化工作区，回到上次处理认证重构的那个工作区，查看当前 `git status` 和最近提交，然后继续完成剩余改动。
4. **提交修改并创建 PR**
   > 检查工作区的 `git diff`，把改动提交到任务分支并推送到 GitHub，向 `main` 创建一个标题清晰、包含测试结果的 Pull Request。

> 所有代码读写与命令执行都发生在部署 RCM 的那台主机上，并受 `ALLOWED_REPOS` 仓库授权范围、任务分支策略以及当前隔离边界约束。

## 编码运行时

RCM 的 **Coding Runtime** 是指**代码工具与执行层**（文件读写、搜索、编辑与 Shell 执行方式），**不是 AI 模型选择**。无论使用哪种 Runtime，推理仍由你在 Gemini App 中使用的模型驱动；如果希望在工作区内额外调用外部模型生成文本，可单独按需启用可选的 Model Broker（[`call_model`](docs/MODELS.md)）。

### 概览对比

| Runtime | 端点 | 定位与工具来源 | 默认状态 | 隔离模式支持 |
| --- | --- | --- | --- | --- |
| **Native** | `/mcp/native` | RCM 内置工具层，零外部 harness 依赖，支持原子批量编辑与异步后台作业 | 默认内置 | `development`、`preview`、`isolated`（`bubblewrap` 沙箱或显式 `full-access`） |
| **Pi** | `/mcp/pi` | 直接复用 Pi SDK（`@earendil-works/pi-coding-agent` / `@mariozechner/pi-coding-agent`）工具层 | 可选启用 | 仅 `development` 或显式 `full-access`（拒绝 `isolated + sandbox`） |
| **Codex** | `/mcp/codex` | 复用 `codex app-server` 执行 Shell 作业，并由 RCM 补充内置文件工具 | 可选启用 | 仅 `development` 或显式 `full-access`（拒绝 `isolated + sandbox`） |
| **DSH** | `/mcp/dsh` | 通过独立 stdio 桥接复用 DSH Pareto 编码工具（已剥离提权与后台字段） | 实验性可选 | 仅 `development`（local）或显式 `full-access`（拒绝 `sandbox` / `podman`） |

> 连接到 `/mcp`（或 `/mcp/v1`）时，默认使用 `RUNTIME_PROVIDER` 指定的运行时；如果客户端在 `open_workspace` 时传入 `runtime_provider="auto"`，服务端会按负载自动分配已启用的运行时，并在当前会话内动态挂载该运行时的无前缀工具集。

### 共享控制面工具（所有 Runtime 共有）

以下 **12 个**工作区与 GitHub 控制面工具均由 **RCM 服务端**统一提供，在全部 4 种 Runtime 下保持一致：

- **工作区管理（3）**：`open_workspace`（克隆授权仓库并创建持久化任务分支）、`list_workspaces`（列出可恢复的持久化工作区）、`workspace_status`（查看分支、HEAD、ahead/behind、工作区脏状态与近期提交）
- **受控发布与 GitHub API（9）**：`push_branch`（使用服务端托管凭证推送任务分支，拒绝推送受保护分支与强推）、`github_list_repos`、`github_list_issues`、`github_get_issue`、`github_create_issue`、`github_comment_issue`、`github_list_prs`、`github_create_pr`、`github_ci_status`
- **可选扩展（1，默认关闭）**：`call_model`（仅在管理员配置 Model Broker 且为具备写权限的 OAuth 2.1 客户端时暴露，详见 [`docs/MODELS.md`](docs/MODELS.md)）

### 各 Runtime 暴露的编码工具清单

每个端点只暴露**单一当前 Runtime 的无前缀工具集**（外加上述 12 个共享工具）：

- **Native（`/mcp/native`，6 个编码工具，全部由 RCM 内置提供）**
  - `read`：按行号读取 UTF-8 文件、分块 `base64` 或图片（需 `ALLOW_IMAGE_CONTENT=1`），支持分页游标
  - `grep`：基于 `ripgrep` 的正则或字面量搜索，支持结果分页
  - `batch_edit`：单文件原子批量字面量替换（单次最多 32 处、文件上限 4 MiB，任一失败全量回滚）
  - `write`：创建 UTF-8 文件（覆盖已有文件需显式传 `overwrite=true`）
  - `exec`：在工作区（或相对 `cwd`）内执行 Shell 命令；默认断网，在 `isolated + sandbox` 下可按次启用 `network="dependencies"` 访问受控包源代理，支持 `stdin_open`
  - `job_status`：按字节游标轮询后台作业输出、向 `stdin_open` 作业写入/关闭 stdin，或取消运行中的作业
- **Pi（`/mcp/pi`，7 个编码工具，全部由 Pi SDK 提供并由 RCM 做路径约束与环境清理）**
  - `read`、`edit`、`write`、`bash`、`grep`、`find`、`ls`
  - 不暴露 RCM 的 `batch_edit`、`exec`、`job_status`。
  - 前置条件：`@earendil-works/pi-coding-agent` 需 Node.js ≥ `22.19.0`，且需管理员配置绝对路径 `PI_INSTALL_PATH`；仅支持 `RUNTIME_TOOL_MODE=native`。
- **Codex（`/mcp/codex`，2 个由 Codex harness 提供 + 4 个由 RCM 补充）**
  - **Codex harness 提供（2）**：`exec_command`（通过 `codex app-server` 执行命令，持有工作区写租约并记录 2 MiB 有界日志）、`write_stdin`（按游标轮询输出、写入/关闭 stdin 或终止作业）
  - **RCM 补充提供（4）**：`read`、`grep`、`batch_edit`、`write`（因 `codex-cli` 无独立无模型 `apply_patch`，文件工具由 RCM 原生实现补充）
  - 不暴露 RCM 的 `exec`、`job_status`。
  - 前置条件：需管理员配置绝对路径 `CODEX_INSTALL_PATH`；仅支持 `RUNTIME_TOOL_MODE=native`。
- **DSH（`/mcp/dsh`，5 个编码工具，全部由 DSH 桥接提供）**
  - `read`、`write`、`edit`、`batch_edit`（Pareto 批量编辑）、`bash`（仅前台命令，已剥离 `sandbox_permissions`、`justification`、`run_in_background`）
  - 不暴露 RCM 内置编码工具。
  - 前置条件：需部署已审计的 `@deepseek-ai/dsh`、`dsh-preset-pareto` 与 `deploy/dsh-coding-bridge/launch`（`DSH_INSTALL_PATH` / `DSH_CLI_PATH` / `DSH_PARETO_PATH`），且需支持 `process.execve` 的 Linux Node（推荐 Node 24）；仅支持 `RUNTIME_TOOL_MODE=native`。

### 运行时管理命令

```bash
rcm runtime detect                          # 只读探测本机已安装的 harness（不读取任何模型凭证）
rcm runtime status                          # 查看默认与全部已启用运行时、路径与隔离兼容性
sudo rcm runtime enable pi --full-access    # 探测并启用外部运行时（外部运行时需显式 full-access）
sudo rcm runtime use pi                     # 切换默认运行时（随后执行 sudo rcm restart 生效）
sudo rcm runtime disable pi --restart       # 禁用非默认运行时并重启服务
```

更多多运行时架构、会话动态挂载与 DSH 桥接配置细节，请参阅 [`docs/RUNTIMES.md`](docs/RUNTIMES.md)。

## 常用命令

日常管理优先使用高层任务命令：

| 命令 | 说明 |
| --- | --- |
| `sudo rcm setup` | 5 步交互式安装与配置向导（或使用 `--non-interactive` 配合参数） |
| `sudo rcm connect` | 注册或复用 Gemini OAuth 客户端并显示接入详情（支持 `--runtime`、`--rotate`、`--verify`） |
| `sudo rcm status` | 简洁总览服务状态、端点、GitHub、运行时、Gemini 接入与工作区 |
| `sudo rcm doctor [--json]` | 只读诊断（检查运行时、沙箱、配置、权限、GitHub、OAuth 与公网 TLS），发现 `FAIL` 返回非零 |
| `sudo rcm config [section]` | 轻量交互式单项配置编辑器（`github` / `repos` / `endpoint` / `runtime` / `gemini` / `advanced`） |
| `rcm runtime detect\|status\|use\|enable\|disable` | 探测、查看、切换、启用或禁用编码运行时 |
| `sudo rcm logs [--lines N]` | 查看最近 N 条服务日志 |
| `sudo rcm update [--version V]` | 校验 SHA-256 后升级已发布版本，失败自动回滚 |
| `sudo rcm uninstall [--purge]` | 卸载服务与发布版本（默认保留数据与凭证，加 `--purge` 一并清理） |

底层与进阶命令（如 `rcm client`、`rcm workspace`、`rcm model`、`rcm proxy`、`rcm dev`、`rcm start|stop|restart`、`rcm version`）请运行 `rcm --help` 或查阅 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 安全说明

- **仓库授权范围**：仅允许操作 `ALLOWED_REPOS` 白名单内的仓库；所有已批准的 OAuth 客户端共享该写权限边界，建议为服务端配置最小权限的 Fine-grained Token 并及时撤销不再使用的客户端。
- **GitBroker 凭证托管**：GitHub Token 仅由受信任的服务端控制面通过 `systemd` 凭证持有，克隆、提交对象校验与单分支推送均由服务端完成；凭证永不进入沙箱、工作区 `.git/config` 或工具返回内容，并拒绝推送受保护分支（如 `main`/`master`）与强推。
- **Linux `bubblewrap` 沙箱与外部 Runtime 边界**：默认 `isolated + sandbox` 模式下，Native 运行时的文件与命令均在无网络 `bubblewrap` 沙箱中执行（仅在 `exec(network="dependencies")` 时按次通过白名单代理访问包源）。启用 Pi / Codex / DSH 等外部 Runtime 时，当前必须显式切换为 `full-access`（`EXEC_BACKEND=local` + `ALLOW_UNSANDBOXED_EXEC=1`），此时无内核级沙箱隔离，仅适用于可信单操作者主机。

完整的威胁模型、控制面隔离设计与残余风险，请参阅 [`docs/SECURITY.md`](docs/SECURITY.md)。

## 更多文档

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — 多平台部署（Linux / macOS / Windows / Docker）、离线与非交互安装、反代配置、升级回滚与工作区维护
- [`docs/RUNTIMES.md`](docs/RUNTIMES.md) — 多运行时架构、端点工具差异、会话动态挂载与 DSH 桥接配置
- [`docs/SECURITY.md`](docs/SECURITY.md) — 安全模型、隔离边界与残余风险审查
- [`docs/MODELS.md`](docs/MODELS.md) — 可选 Model Broker（`call_model`）部署、密钥隔离与限额
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 控制面与执行面架构、工作区布局、作业生命周期与 Git 对象交接
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — 安装失败、`bubblewrap` 沙箱、OAuth、TLS、端口与依赖网络排障
- [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md) — 外部编码 harness 复用评估与决策记录
- [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`LICENSE`](LICENSE)
