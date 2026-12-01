# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

Remote Coding MCP（`v0.3.0-preview.3`）是一个自托管的 MCP（Model Context Protocol）服务，为支持 OAuth 2.1 的 AI 助手提供持久化 Git 工作区、代码读写与命令执行能力，并通过服务端托管凭证向 GitHub 推送分支和创建 PR。

支持 **Native**（内置，支持 `bubblewrap` 沙箱）、**Pi**、**Codex**、**DSH** 等多种编码运行时，可运行于 **Linux**（推荐生产）、**macOS**、**Windows**（原生开发或 WSL2）以及 **Docker**。

## 快速开始

> 运行前需准备 Git、ripgrep（`rg`）与 Node.js（≥ `20.19.0`；若启用 `@earendil-works/pi-coding-agent` 需 ≥ `22.19.0`）。

### 1. Linux 生产一键安装（推荐）

通过 `scripts/install.sh` 自动安装并启动 `systemd` 服务（缺少 `git`/`rg`/`node` 等依赖时会自动输出对应发行版的安装命令）：

```bash
# 在线安装最新已发布版本
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
```

安装预览版或离线包时，可先从源码构建发布包并用 `--tarball` 安装：

```bash
npm ci && npm run build
npm run build:release -- --version 0.3.0-preview.3 --with-node
sudo bash scripts/install.sh \
  --tarball release-artifacts/remote-coding-mcp-0.3.0-preview.3-linux-x64.tar.gz \
  --sha256sums release-artifacts/SHA256SUMS
```

非交互安装可附加 `--non-interactive --port 3101 --public-url https://mcp.example.com --repos owner/repo --github-token-file /root/github-token`。

### 2. macOS 安装与后台运行（实验性）

在当前登录用户下使用用户态 `launchd` 管理（不要加 `sudo`，仅限可信本机环境）：

```bash
brew install git ripgrep node
git clone https://github.com/shioochicqwq/remote-coding-mcp.git && cd remote-coding-mcp
npm ci && npm run build
node bin/rcm.mjs setup --non-interactive --port 3101 --public-url http://127.0.0.1:3101 --repos owner/repo --full-access --yes
```

之后可通过 `node bin/rcm.mjs start`、`stop`、`restart`、`logs` 与 `status` 管理后台服务。

### 3. Windows 运行（实验性）

- **原生开发运行**：优先使用 Git Bash（缺失依赖时会给出 `winget` 安装提示），然后执行 `node bin/rcm.mjs dev --init` 与 `node bin/rcm.mjs dev`。
- **生产 / 完整隔离运行**：建议使用 **WSL2**，在 Linux 发行版内按上方 Linux 方式安装。

### 4. Docker Compose 一键运行（本机开发）

在仓库根目录创建 `.env` 并设置 `MCP_BEARER_TOKEN`（如 `openssl rand -hex 32`）及按需配置 `GITHUB_TOKEN`、`ALLOWED_REPOS`，然后启动：

```bash
docker compose -f deploy/compose.yaml up -d --build
curl -fsS http://127.0.0.1:3101/healthz
```

### 5. 本地开发调试

```bash
git clone https://github.com/shioochicqwq/remote-coding-mcp.git && cd remote-coding-mcp
npm ci && npm run build
node bin/rcm.mjs dev --init   # 生成 .env 模板（按需填入 GITHUB_TOKEN 与 ALLOWED_REPOS）
node bin/rcm.mjs dev          # 启动本地开发服务（默认 127.0.0.1:3101）
```

## 暴露公网与接入客户端

### 配置公网 HTTPS 反代

Linux 服务默认仅监听回环地址，可用 `rcm proxy init` 生成反代配置或启动命令：

```bash
rcm proxy init caddy --domain mcp.example.com --out /etc/caddy/Caddyfile
rcm proxy init cloudflared --domain mcp.example.com --out /etc/cloudflared/config.yml
rcm proxy init tailscale
```

> 请勿在 `/mcp*` 与 `/oauth/*` 路径前启用 Cloudflare Access 或浏览器人机/登录拦截。

### 创建并导出客户端配置

在服务端登记 OAuth 2.1 客户端并导出对应客户端的配置片段：

```bash
sudo rcm client create "Gemini" --preset gemini --out /root/gemini-client.json
sudo rcm client export "Gemini" --format gemini --secret-file /root/gemini-client.json
```

- `--preset` 支持 `gemini`、`claude`、`cursor`、`codex`、`chatgpt`（也可直接传入自定义回调 URI）。
- `--format` 支持 `json`、`gemini`、`claude`、`codex`、`cursor`。
- 客户端连接的 MCP URL 支持 `/mcp`（自动分配或按需切换运行时）以及 `/mcp/native`、`/mcp/pi`、`/mcp/codex`、`/mcp/dsh` 专属端点。

## 常用日常操作（`rcm` 速查）

| 命令 | 用途 |
| --- | --- |
| `rcm status` / `rcm logs` / `rcm doctor` | 查看服务状态、最近日志（`--lines N`）与只读健康检查（`--json`） |
| `rcm start` / `stop` / `restart` | 启动、停止或重启后台服务 |
| `rcm client list` / `revoke <id>` | 查看已登记客户端或撤销客户端授权 |
| `rcm runtime enable\|disable\|status` | 启用、禁用或查看编码运行时状态 |
| `rcm model setup\|status\|test` | 配置、检查或探测可选的 Model Broker（`call_model`） |
| `rcm workspace list\|clean` | 查看持久化工作区或清理过期工作区 |
| `rcm update` / `rcm uninstall` | 升级已发布版本（支持失败回滚）或卸载服务（默认保留数据） |

## 更多文档

需要了解内部架构、环境变量、安全边界或排障细节，请查阅：

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — 手工安装、systemd、反代配置与升级回滚
- [`docs/RUNTIMES.md`](docs/RUNTIMES.md) — 多运行时架构、端点差异与 DSH 桥接说明
- [`docs/MODELS.md`](docs/MODELS.md) — Model Broker（`call_model`）部署、密钥与限额
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 控制面、工作区布局、GitBroker 与会话机制
- [`docs/SECURITY.md`](docs/SECURITY.md) — 安全模型、隔离边界与残余风险
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — 沙箱、OAuth、TLS 与网络排障
- [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md) · [`LICENSE`](LICENSE)
