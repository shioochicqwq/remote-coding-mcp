# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

**让 Gemini App 在你自己的电脑或服务器上编写代码、运行测试、管理 Git 工作区并提交 PR。**

Remote Coding MCP（RCM）是一个自托管的远程编码 MCP 服务。无需在本机运行另一个 AI 模型，也无需购买服务器或域名即可开始体验。通过浏览器或 CLI 配置连接，之后由 Gemini App（或其他兼容 MCP 的客户端）调用你的开发环境。

- **连接**：本地 WebUI、CLI 向导、OAuth 2.1、多种 HTTPS 隧道。
- **执行**：持久化工作区、文件工具、Shell、GitHub 协作，以及 Native / Pi / Codex / DSH 工具层。
- **部署**：Linux 沙箱与长期服务，macOS、Windows、Termux 原生前台连接（实验性）。

> 预构建安装包、版本变更及平台支持见 [GitHub Releases](https://github.com/shioochicqwq/remote-coding-mcp/releases)。下面的源码构建方式同样适用。

## 权限与工作区

每个 OAuth 连接只有两种访问等级：**Development**（默认）或 **Read only**。它们决定 MCP 能否执行写操作，与 Linux 沙箱 / Full Access 的执行环境独立。可在本地 Clients 页面或通过 CLI 管理：

```bash
rcm client list
rcm client access <client-id> read-only
rcm client access <client-id> development
```

降级立即限制现有 token，升级不扩大已签发的只读授权，需要重新授权才能获得写权限。原生 DSH 历史与宿主目录仍由原生会话授权控制。

工作区默认在已注册连接之间共享；需要隔离时设 `WORKSPACE_SHARING=explicit` 并按需授予工作区。MCP 的 `workspace_manage` 提供改名、分组、归档、恢复和 fast-forward 同步，归档不删除文件，`list_workspaces(include_archived=true)` 可以找回。使用 `workspace_status(compare_published=true)` 查询远端分支与本地 HEAD 的差异；如果缺少对象，明确返回未知，而不是把未知当作同步完成。

Agent 可以在有权访问的工作区启动任务；原生会话绑定与工作区任务是不同概念，`agent_list` 的 bindings 可找回已绑定但尚未派发任务的会话。任务日志与控制权仍独立于工作区共享。

## 快速开始

### 1. 安装与构建

准备 Git、Node.js ≥ 20.19（含 npm）、ripgrep，以及选用的隧道程序。推荐首次体验安装 cloudflared；Linux 沙箱模式还需要 bubblewrap（`/usr/bin/bwrap`）。

在普通用户终端中执行（Windows 推荐 Git Bash）：

```bash
git clone https://github.com/shioochicqwq/remote-coding-mcp.git
cd remote-coding-mcp
npm ci --ignore-scripts
npm run build
```

依赖安装参考：[Node.js](https://nodejs.org/en/download)、[ripgrep](https://github.com/BurntSushi/ripgrep#installation)、[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)。Linux 推荐 Debian / Ubuntu；macOS 可使用 Homebrew，Windows 可使用 winget。

### 2. 启动 WebUI（推荐）

```bash
# Linux
node bin/rcm.mjs ui

# macOS / Termux（需要显式允许无沙箱执行）
node bin/rcm.mjs ui --allow-full-access

# Windows 原生（实验性，非管理员终端）
node bin/rcm.mjs ui --experimental-windows --allow-full-access
```

打开终端显示的本地地址，输入五分钟内有效的一次性解锁码。在连接向导中：

1. 检查本机环境，选择临时或固定地址的隧道。
2. 配置 GitHub 凭据、仓库白名单及执行权限。可预先运行 `gh auth login`（需安装 GitHub CLI），或启动 UI 时传入 `--github-token-file FILE`，指向仅当前用户可读的 Token 文件。
3. 确认配置，启动连接，等待 HTTPS 与 OAuth 预检完成。
4. 获取 MCP URL、Client ID 和 Client Secret，在 Gemini App 中添加远程 MCP 服务并完成授权；页面会显示实际握手进度。

WebUI 还提供工作区、运行时、客户端、日志及诊断页面。它与 CLI 共用 Quick Connect 控制器，**管理界面仅监听本机，不随 MCP 隧道公开**。

无桌面环境可使用 `ui --no-open --port 3102`，通过 SSH 本地端口转发访问 `127.0.0.1:3102`。不要把管理端口直接暴露到公网。想先了解界面而不启动真实服务，可运行 `node bin/rcm.mjs ui --fixture`。

### 3. 也可以直接用 CLI

不需要浏览器管理界面时：

```bash
node bin/rcm.mjs quick
```

macOS / Termux 加上 `--full-access`；Windows 还需加 `--experimental-windows`。CLI 会引导隧道选择、仓库授权和凭据配置，最终给出 MCP 接入信息。

指定其他客户端可用 `--client chatgpt`、`claude`、`codex` 或 `cursor`；默认是 Gemini。客户端实际 OAuth 回调地址不同时，使用 `--redirect-uri URI` 覆盖。保持运行终端，按 Ctrl+C 停止 Quick Connect。

## 选择连接方式

| 方式 | 自有域名 | 地址 | 使用场景 |
| --- | --- | --- | --- |
| Automatic / Cloudflare Quick | 不需要 | 临时 | 无账号快速体验 |
| Tunnl.gg / localhost.run | 不需要 | 临时 | SSH 隧道备选 |
| Tunnl.gg Stable / ngrok | 不需要 | 固定 | 已注册账号，日常使用 |
| Tailscale Funnel | 不需要 | 固定 | 已登录设备，CLI 专用 |
| Cloudflare Named | 需要 | 固定 | 已有域名及命名隧道 |
| Custom HTTPS | 自备 HTTPS 入口 | 固定 | 已有反向代理或隧道 |

运行 `node bin/rcm.mjs quick --list-providers` 查看当前平台支持及依赖情况。部分入口需预先授权或准备凭据；WebUI 的 ngrok、Tunnl.gg Stable、Cloudflare Named 分别支持终端选项 `--ngrok-token-file`、`--ssh-key`、`--credentials-file`。具体要求见[部署指南](docs/DEPLOYMENT.md#quick-connect-experimental)。

临时地址适合试用，重启可能需要重新绑定。固定地址适合长期任务；地址、回调、仓库及执行授权等绑定条件不变时保留原有 OAuth 凭据。更改绑定条件需要显式重新授权。稳定地址不等于保证隧道持续在线。

## 长期 Linux 服务部署

需要开机自启动、持久运行及 Linux 沙箱时，使用 systemd 安装方案，而非一直保持 Quick Connect 终端开启。

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

安装器校验发布包 SHA-256，默认安装 GitHub 最新正式 Release。新版源码可按[部署指南](docs/DEPLOYMENT.md#1-automated-install)构建并使用本地发布包。新版 `rcm setup` 提供环境检查、GitHub 授权、运行时选择、HTTPS 配置、OAuth 注册和握手确认的六步向导。

### 平台支持

| 平台 | 安装 / 运行方式 | 隔离 |
| --- | --- | --- |
| Linux x86_64 / arm64 | 一键安装、源码、WebUI / Quick Connect | 默认 bubblewrap 沙箱 |
| Windows WSL2 | Linux 安装方式 | bubblewrap（需支持用户命名空间） |
| macOS | 源码或 CI 便携包；Quick Connect、launchd 用户服务 | 显式 Full Access，无内核沙箱 |
| Windows 原生 | 源码或 CI ZIP；Quick Connect、`rcm serve` | 实验性 Full Access，ACL 校验，非管理员运行 |
| Android Termux | 克隆仓库后运行 `bash scripts/install-termux.sh`；CLI 前台服务 | 实验性 Full Access |
| Docker Compose | `deploy/compose.yaml` 本地开发 | Bearer Token 开发模式 |

macOS / Windows 原生 CI 与便携包构建已通过；实际公网隧道与 Windows 普通用户 OAuth 连接仍需验收。便携包目前是 CI 构建产物，尚非正式桌面发行版。Termux 尚需设备验证。

## 将任务委派给本地 Agent

启用 Linux 沙箱中的 DSH 委派后，可在 ChatGPT / Gemini 的当前聊天通过 `agent_submit` 提交完整开发任务，用 `agent_status` 查看结果，再用 `agent_message` 在同一个 Agent 会话追加修正。需要先了解已有 DSH 对话的背景时，用只读的 `agent_history` 按原生 session ID 读取用户消息与可见助手正文；它不接管会话、不启动 turn，也不改变 cwd/model/权限/历史或忙碌状态。它与 `exec` 及工作区的 `runtime_provider` 是不同的能力。默认关闭，不自动发布或部署；详见[配置、工具及例子](docs/AGENT-DELEGATION.md)。

## 编码工具与运行时

```text
Gemini App / MCP Client
          │  OAuth 2.1 + HTTPS
          ▼
  Remote Coding MCP
          │
  Native / Pi / Codex / DSH
          │
 Persistent Workspaces + GitHub
```

Runtime 决定文件读写、搜索、编辑和命令执行方式，推理仍由 AI 客户端负责。Quick Connect 默认使用 Native；长期服务可以配置其他运行时。

| Runtime | MCP 端点 | 工具层 | 隔离 |
| --- | --- | --- | --- |
| **Native** | `/mcp/native` | 内置工具；原子批量编辑、后台任务、文件与图片读取 | Linux bubblewrap 或显式 Full Access |
| **Pi** | `/mcp/pi` | Pi SDK 工具、路径约束、环境清理 | development / Full Access |
| **Codex** | `/mcp/codex` | codex app-server 命令执行 + RCM 文件工具 | development / Full Access |
| **DSH** | `/mcp/dsh` | 独立 stdio 桥接，复用 DSH Pareto 工具（实验性） | development / Full Access |

支持默认 `/mcp`、专属运行时端点，以及 `open_workspace(runtime_provider="auto")` 的会话级动态挂载。

Native 提供 `open_workspace`、`list_workspaces`、`read`、`grep`、`write`、`batch_edit`、`exec`、`job_status`、`push_branch` 和 GitHub Issue / PR / CI 等工具。工作区可跨会话恢复，授权共享时使用独占写锁。完整能力见[运行时文档](docs/RUNTIMES.md)。

## 安全边界

- 默认 Linux 沙箱将工作区与服务凭据隔离；任务默认断网，可通过 `exec(network="dependencies")` 按次访问允许的包源。Full Access 也支持受控依赖代理，但不构成网络隔离。
- GitHub Token 由控制面管理，仓库访问受白名单约束；服务端 Git Broker 默认拒绝受保护分支推送和强推。OAuth 注册表保存机密哈希，机密文件使用 POSIX 权限或 Windows ACL 保护。
- Full Access **不是沙箱**：远程任务拥有运行账户的文件、凭据及网络访问权限。只授权可信客户端，建议使用专用账户或设备。

## 常用命令

源码构建时将表中的 `rcm` 替换为 `node bin/rcm.mjs`；已安装的 Linux 系统服务管理命令通常需要 sudo，`ui` 和 `quick` 则必须以普通用户运行。

| 命令 | 用途 |
| --- | --- |
| `rcm ui` | 启动本地 WebUI |
| `rcm quick` | CLI 快速连接 |
| `rcm setup` | 配置长期服务 |
| `rcm connect --check` | 只读公网端点和 OAuth 预检 |
| `rcm connect --client gemini` | 注册、查看或轮换已配置服务的 OAuth 接入信息 |
| `rcm status` / `rcm doctor` | 服务状态与诊断 |
| `rcm runtime detect` / `rcm runtime status` | 运行时探测与状态 |

更多配置、工作区维护、更新和卸载命令请运行 `rcm --help`。

## 进阶文档

- [工作区和宿主机磁盘预检、运行时复用及满盘恢复](docs/DISK-PRESSURE.md)

- [部署与升级](docs/DEPLOYMENT.md) · [运行时工具](docs/RUNTIMES.md) · [安全模型](docs/SECURITY.md)
- [架构](docs/ARCHITECTURE.md) · [故障排查](docs/TROUBLESHOOTING.md)
- [Harness 复用决策](docs/REUSE-DECISION.md) · [参与贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [MIT License](LICENSE)

## 致谢

macOS / Windows 原生适配与便携发行的设计参考了 [ssesweb/chatgpt-local-control-mcp](https://github.com/ssesweb/chatgpt-local-control-mcp) 的跨平台进程管理、用户级启动和隧道接入思路。RCM 保持独立实现与自身的 OAuth、权限和执行边界。
