# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

**把 Gemini（及兼容 MCP 的 AI 客户端）安全接入你自己的服务器或开发机，在隔离、可审计的持久化工作区中编写代码、运行测试并提交 PR。**

Remote Coding MCP（RCM）是一个自托管的远程编码 MCP 服务。它把代码工作区、GitHub 协作和多套编码执行层统一封装在受控边界内——内置零外部依赖的 **Native** 运行时（默认启用 Linux `bubblewrap` 沙箱），并支持按需接入 **Pi**、**Codex** 或 **DSH** 编码工具层。

```text
Gemini App / MCP Client
          │  OAuth 2.1 + HTTPS
          ▼
  Remote Coding MCP (RCM)
          │
  Native / Pi / Codex / DSH
          │
 Isolated Workspaces + GitHub
```

## 快速体验（无需域名）

安装 Git、ripgrep、Node.js 和 cloudflared 后，以普通用户运行 `rcm quick`（或源码构建后运行 `node bin/rcm.mjs quick`）。首次配置仓库与 GitHub 凭据，选择免注册的临时隧道，或 Tunnl.gg Stable / ngrok / Tailscale Funnel 等固定地址方案；也支持已有 Cloudflare 命名隧道及自定义反代。固定地址重启时保留 OAuth 绑定，临时地址则需重新接入。Linux 默认使用 bubblewrap；Termux/macOS 需显式 `--full-access`，Windows 另需 `--experimental-windows`。桌面连接尚待原生验证；使用 `rcm quick --list-providers` 查看本机支持的入口。实验性前台体验，详见 [部署指南](docs/DEPLOYMENT.md#quick-connect-experimental)。

## 一键安装

在 Linux（`x86_64` / `arm64`，`systemd`）主机上运行一条命令，剩余配置全部交给交互式 CLI：

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

安装脚本会校验发布包的 SHA-256，并启动**包内版本**的交互式向导。当前稳定版 `v0.3.0` 仍使用旧版向导；下列 **6 步流程**适用于包含该功能的后续发布包或从源码构建的 CLI：

1. **环境与依赖检查** — 检测系统依赖（Git、ripgrep、`bubblewrap`、Node.js ≥ `20.19.0`）与本地端口，按需引导安装。
2. **GitHub 认证与仓库授权** — 自动复用本机 `gh` 登录或安全录入 Token，并选择允许操作的 `ALLOWED_REPOS` 白名单。
3. **编码运行时探测与选择** — 探测本机可用的编码 harness（`Native`、`Pi`、`Codex`、`DSH`），并确认隔离策略。
4. **域名与 HTTPS 入口** — 配置 Caddy、Cloudflare Tunnel 或已有反向代理，并自动校验公网 HTTPS 连通性。
5. **Gemini OAuth 凭证与服务启动** — 注册或复用 Gemini OAuth 客户端、写入 `0600` 受保护机密文件并启动 `systemd` 服务。
6. **实时连接确认** — 轮询服务端握手遥测，当你在 Gemini App 中完成添加与授权后立即确认连通（可用 `--no-wait` 跳过）。

> 随时运行 `sudo rcm connect` 查看或轮换接入信息。使用 `--client chatgpt`（或 `claude`、`cursor`、`codex`）选择其他客户端；`rcm connect --check --runtime native` 仅检查公网端点和目标路由，不创建凭据。

## 核心能力与安全模型

- **持久化隔离工作区**：为每项任务克隆授权仓库并创建独立任务分支，支持跨会话恢复、并发安全与可控清理。
- **多运行时编码层（Coding Runtimes）**：Runtime 决定文件读写、搜索、编辑与 Shell 执行层（推理模型仍由你的 Gemini App 决定）。支持 `/mcp` 默认路由、按运行时专属端点以及 `open_workspace(runtime_provider="auto")` 会话级动态挂载：

  | Runtime | 端点 | 定位 | 隔离模式 |
  | --- | --- | --- | --- |
  | **Native** | `/mcp/native` | 内置工具层，零外部依赖，原子批量编辑与异步后台作业 | 默认支持 `isolated + bubblewrap` 沙箱（或显式 `full-access`） |
  | **Pi** | `/mcp/pi` | 复用 Pi SDK 工具层，附带路径约束与环境清理 | 仅 `development` 或显式 `full-access` |
  | **Codex** | `/mcp/codex` | 复用 `codex app-server` 执行命令，由 RCM 补充内置文件工具 | 仅 `development` 或显式 `full-access` |
  | **DSH** | `/mcp/dsh` | 通过独立 stdio 桥接复用 DSH Pareto 编码工具（实验性） | 仅 `development` 或显式 `full-access` |

- **服务端托管 GitHub 凭证**：GitHub Token 仅由受信任控制面通过 `systemd` 凭证持有，永不进入沙箱、工作区 `.git/config` 或工具输出；推送由服务端校验 Git 对象，强制拒绝推送受保护分支（如 `main`/`master`）与强推。
- **显式沙箱授权**：默认 `isolated + bubblewrap` 模式下，Native 工作区默认断网（仅在 `exec(network="dependencies")` 时按次通过白名单代理访问包源）。启用外部运行时（`Pi` / `Codex` / `DSH`）必须显式确认 `full-access`，不会静默降级隔离级别。
- **无敏感信息日志与受保护存储**：OAuth 客户端机密以 `0600` 权限落盘，注册表仅存哈希，运行日志与连接遥测均不记录 Token 或 Secret；访问范围严格受 `ALLOWED_REPOS` 白名单约束。

## 日常 CLI 命令

| 命令 | 用途 |
| --- | --- |
| `sudo rcm setup` | 运行 6 步交互式安装与配置向导（支持 `--non-interactive` 自动化部署） |
| `sudo rcm connect` | 查看、注册或轮换 Gemini OAuth 接入参数，并实时确认连接（支持 `--verify` / `--rotate` / `--runtime`） |
| `sudo rcm config [section]` | 轻量交互式修改单项配置（`github` / `repos` / `endpoint` / `runtime` / `gemini` / `advanced`） |
| `sudo rcm status` | 一览服务状态、公网端点、GitHub、运行时、Gemini 连接与工作区摘要 |
| `sudo rcm doctor [--json]` | 只读健康诊断（运行时、沙箱、权限、GitHub、OAuth 与公网 TLS） |
| `rcm runtime detect\|status\|use\|enable\|disable` | 探测、查看、切换、启用或禁用编码运行时 |

其他维护命令（`rcm logs`、`rcm update`、`rcm uninstall`、`rcm workspace`、`rcm client`、`rcm model`、`rcm proxy`、`rcm dev`）请运行 `rcm --help` 查看。

## 平台支持

| 平台 | 安装方式 | 服务与隔离模式 | 说明 |
| --- | --- | --- | --- |
| **Linux（`x86_64` / `arm64`）** | 官方一键发布包（`install.sh`） | `systemd` + `bubblewrap` 沙箱（默认生产模式） | 推荐 Debian / Ubuntu；也支持 Fedora、Arch、Alpine 依赖引导 |
| **Windows（WSL2）** | WSL2 内运行 Linux 一键发布包 | `systemd` + `bubblewrap`（需开启用户命名空间） | 推荐在 Debian / Ubuntu WSL2 发行版中部署 |
| **macOS** | 源码构建或实验性便携包（CI 验证中） | `launchd` 用户代理 + `--full-access`（实验性） | 默认仅环回；可信单用户可显式开启固定 HTTPS 公网接入（`--allow-public-macos`），无沙箱，待原生 CI 验证 |
| **Docker Compose** | 从源码构建（`deploy/compose.yaml`） | 容器内本地开发模式（Bearer Token 认证） | 面向本地开发验证，不含 `bubblewrap` 隔离 |
| **Android（Termux）** | 从源码安装（`bash scripts/install-termux.sh`） | `rcm serve` 前台运行 + 显式 `--full-access`（实验性） | 无内核沙箱，仅限可信单用户；尚需真机验证 |
| **Windows（原生）** | 源码构建或实验性便携包（CI 验证中） | Git Bash 优先；`rcm serve` 前台运行 | 实验性单用户 OAuth（`--experimental-windows --full-access`）；无沙箱，必须通过 Windows ACL 检查，待真机验证 |

## 进阶文档

复杂场景与底层参考均已归档至 `docs/`：

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — 离线 `--tarball`、非交互自动化部署、Docker、macOS `launchd`、Windows/WSL2、反向代理与升级回滚
- [`docs/RUNTIMES.md`](docs/RUNTIMES.md) — 多运行时架构、各端点工具清单、会话动态挂载与 DSH 桥接配置
- [`docs/SECURITY.md`](docs/SECURITY.md) — 威胁模型、控制面隔离边界与残余风险
- [`docs/MODELS.md`](docs/MODELS.md) — 可选 Model Broker（`call_model`）部署与密钥隔离
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 控制面与执行面架构、工作区生命周期与 Git 对象交接
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — 安装、沙箱、OAuth、TLS 与网络排障
- [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md) — 外部编码 harness 复用评估与决策记录
- [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`LICENSE`](LICENSE)

## 致谢

macOS / Windows 原生适配与便携发行的设计参考了 [ssesweb/chatgpt-local-control-mcp](https://github.com/ssesweb/chatgpt-local-control-mcp) 的跨平台进程管理、用户级启动和隧道接入思路。RCM 保持独立实现与自身的 OAuth、权限和执行边界。
