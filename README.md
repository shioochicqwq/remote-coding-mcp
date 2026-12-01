# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

一个自托管的 MCP（Model Context Protocol）服务（当前版本：`v0.3.0-preview.2`），为支持 OAuth 2.1 的 AI 客户端提供持久化、隔离的远程编码工作区，并通过服务端可信 Git 组件向 GitHub 交付代码。

## 核心特性

- **单 Harness 无前缀端点**：每个 MCP 端点只暴露当前活跃编码运行时（harness）的原生无前缀工具集 + 工作区与 GitHub 控制面工具，避免多套工具混杂和前缀膨胀。
- **4 种可插拔编码运行时**：支持内置 `native`（默认，支持 `bubblewrap` 沙箱）、`pi`（`PersistentPiWorker` 常驻池）、`codex`（`codex app-server` JSON-RPC over stdio）和 `dsh`（`dsh-coding-bridge` MCP-over-stdio 桥接），在 `open_workspace` 时按工作区持久化绑定。
- **动态会话挂载与自动分配**：通过 `/mcp` 发起 `initialize` 会签发绑定到 OAuth 主体的 `Mcp-Session-Id`；调用 `open_workspace(runtime_provider="auto")` 会按当前主体已有的工作区数量选择运行时，并将其动态挂载到当前会话。
- **持久化工作区与凭证隔离**：工作区跨会话和重启保留；`isolated + sandbox` 模式下文件读写、本地 Git 和 shell 命令均在 `bubblewrap` 沙箱内执行；clone 与 push 由控制面可信 `GitBroker` 完成，GitHub Token 不进入沙箱、`.git/config` 或工具输出。
- **可选独立 Model Broker（`call_model`）**：通过 Unix Socket（`MODEL_BROKER_SOCKET`）接入独立进程与独立 UID 管理的模型代理，允许写权限 OAuth 客户端在自有工作区显式调用 `deepseek-v4.1-flash` 或 `gpt-6.2-sol`，上游 API Key 不暴露给 MCP 主进程或工作区。

> **安全提示**：批准一个带写权限的 OAuth 客户端，等同于授予其对 `ALLOWED_REPOS` 范围内任务分支的推送与 GitHub Issue/PR 操作权限。请使用最小权限 Token，并及时撤销不再使用的客户端。

## 快速开始

### 环境要求与平台支持矩阵

| 平台 | 运行模式与服务管理 | 默认 Shell / 执行后端 | 推荐快速启动 |
| --- | --- | --- | --- |
| **Linux**（推荐生产） | `isolated + sandbox`（`bubblewrap` ≥ 0.12）或 `full-access`；`systemd` 托管（`rcm setup`） | `/bin/bash`（或 `PATH` 中 `bash` / `/bin/sh`）；`EXEC_BACKEND=sandbox` | `sudo bash scripts/install.sh` / `sudo rcm setup` |
| **macOS**（实验性） | 仅限本机、可信单用户；用当前登录用户的 `launchd` LaunchAgent 托管，不使用 `sudo` | `/bin/bash`；显式 `--full-access`，不提供执行或凭证隔离 | `brew install git ripgrep node` → 见下方 `launchd` 示例 |
| **Windows 原生**（实验性） | 本机开发模式（bearer 或无认证），提供 `winget` 依赖提示；OAuth、模型代理和服务安装请用 WSL2 | 优先 Git Bash（跳过 WSL shim），回退 `pwsh.exe` / `powershell.exe` | 安装依赖后运行 `node bin/rcm.mjs dev`；需要 Linux 服务部署则使用 WSL2 |
| **Windows（WSL2）** | 在支持所需命名空间和 systemd 的发行版里按 Linux 方式运行 | 与 Linux 相同 | 在 WSL2 发行版内按 Linux 方式安装 |
| **Docker Compose**（开发） | 持久化 `rcm-data` 卷，MCP 要求 bearer 认证；不是 `bubblewrap` 沙箱 | 容器内 `/bin/bash`；宿主端口只发布到 `127.0.0.1:3101` | 配置根目录 `.env` 后运行 `docker compose -f deploy/compose.yaml up -d` |

- **运行时与工具**：Node.js ≥ `20.19.0`（若启用 `@earendil-works/pi-coding-agent` 则需 Node.js ≥ `22.19.0`；`dsh` 桥接推荐 Node 24 且需 `process.execve`）、Git ≥ 2.40、ripgrep（`rg`）
- **公网接入（生产）**：HTTPS 反向代理（如 Caddy）或 Cloudflare Tunnel，以及具备目标仓库权限的 GitHub Token
- **独立 Model Broker**：除 Linux `systemd` socket activation 外，Linux/macOS 可用 `--socket <path>` 或 `MODEL_BROKER_SOCKET` 监听 Unix socket。先建立当前用户拥有的 `0700` 私有目录，socket 权限为 `0600`；若路径已被占用，确认旧进程已退出后再处理残留。建议通过 `--deepseek-key-file` / `--openai-key-file` 提供私有文件，不向工作区传递密钥。Windows 命名管道暂不支持，生产仍推荐 systemd 下的独立凭证身份。

### 方式一：从源码构建与本地运行（开发 / 调试）

```bash
git clone https://github.com/shioochicqwq/remote-coding-mcp.git
cd remote-coding-mcp
npm ci
npm run build
```

`rcm dev` 可生成并自动加载当前目录的 `.env`，默认监听 `127.0.0.1:3101`，以 `DEPLOYMENT_PROFILE=development`、`AUTH_MODE=none`、`EXEC_BACKEND=local` 和 `ALLOWED_REPOS=*` 启动。若未设置 `GITHUB_TOKEN`，它会用 `gh auth token` 复用当前 GitHub 登录身份及其仓库权限。**仅在可信本机和可信目录使用**：本机其他进程可在默认无认证模式下调用写入和命令工具。运行前请检查 `.env`，包括 `GITHUB_API_BASE_URL`；不要让真实令牌发往第三方地址，也不要把开发服务接到公网反代。需要本机认证时，可按下面的 bearer 示例配置。

```bash
node bin/rcm.mjs dev --init   # 生成 .env 模板（按需填入 GITHUB_TOKEN 与 ALLOWED_REPOS）
node bin/rcm.mjs dev          # 启动本地开发服务（默认 127.0.0.1:3101）
```

也可以手动导出环境变量并通过 `npm start` 启动：

```bash
export HOST=127.0.0.1
export PORT=3100
export PUBLIC_BASE_URL=http://127.0.0.1:3100
export DEPLOYMENT_PROFILE=development
export AUTH_MODE=bearer
export MCP_BEARER_TOKEN="replace-with-local-dev-token"
export ALLOWED_REPOS="owner/repo"
export GITHUB_TOKEN="ghp_xxx"
export DATA_DIR="/tmp/rcm-dev/control"
export WORKSPACE_DIR="/tmp/rcm-dev/workspaces"

npm start
```

### 方式二：Linux 生产安装（`rcm` CLI + systemd）

生产环境建议使用 `rcm` 管理安装、OAuth 客户端登记与 systemd 单元（详细步骤见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)）。`scripts/install.sh` 支持自动检测当前发行版并在缺少 `git`/`rg`/`bwrap`/`node` 等依赖时直接输出对应发行版的一键安装命令：

- **安装已发布版本**：`sudo bash scripts/install.sh --version <release-version>`（仅适用于 [GitHub Releases](https://github.com/shioochicqwq/remote-coding-mcp/releases) 中已有对应平台发布包与 `SHA256SUMS` 的版本）。
- **离线 / 源码预构建包安装（`--tarball`）**：仅使用自己从可信源码构建的包，或从可信渠道取得的包和校验文件。`--sha256sums` 可指定校验文件，省略时读取包旁的 `SHA256SUMS`；必须有唯一匹配的 SHA256 条目，校验失败不会解包，也不会替换 `isolated-current`。安装目录必须位于 root 管理、无符号链接的路径下。现有同版本目录不会被复用或覆盖；已有生产部署时，先保留回滚点再安装。

```bash
umask 022
npm run build:release -- --version 0.3.0-preview.2 --with-node
sudo bash scripts/install.sh \
  --tarball release-artifacts/remote-coding-mcp-0.3.0-preview.2-linux-x64.tar.gz \
  --sha256sums release-artifacts/SHA256SUMS
```

非交互安装时，可向 `setup` 传递 `--non-interactive --port 3101 --public-url https://mcp.example.com --repos owner/repo --github-token-file /root/github-token`。

Linux 服务默认只监听回环地址（`127.0.0.1` / `::1`）。可用 `rcm proxy init` 直接生成公网 HTTPS 反代配置或启动命令（参考 [`deploy/Caddyfile.example`](deploy/Caddyfile.example) 与 [`deploy/cloudflared.example.yml`](deploy/cloudflared.example.yml)）：

```bash
rcm proxy init caddy --domain mcp.example.com --out /etc/caddy/Caddyfile
rcm proxy init cloudflared --domain mcp.example.com --out /etc/cloudflared/config.yml
rcm proxy init tailscale
```

> 不要在 `/mcp*` 或 `/oauth/*` 前启用 Cloudflare Access 或浏览器人机挑战。

### 方式三：macOS `launchd` 服务与 Docker Compose

- **macOS 用户态 `launchd` 服务（实验性）**：在当前用户的图形登录会话中运行，不要使用 `sudo`。工作区命令与 LaunchAgent 同账号，可访问该账号能访问的凭证和文件。仅用于可信单用户的本机环境，不要接入公网反代。`update` / `uninstall` 尚不管理 LaunchAgent；卸载前使用 `rcm stop`，再由操作者移除 plist。
  ```bash
  brew install git ripgrep node
  npm ci && npm run build
  node bin/rcm.mjs setup --non-interactive --port 3101 --public-url http://127.0.0.1:3101 --repos owner/repo --full-access --yes
  node bin/rcm.mjs status   # 同时支持 start / stop / restart / logs
  ```
- **Docker Compose（本机开发）**：用 Compose ≥ 2.24。先在仓库根目录创建仅自己可读的 `.env`，设置 `MCP_BEARER_TOKEN`（例如用 `openssl rand -hex 32` 生成随机值）；按需另填 `GITHUB_TOKEN` 与 `ALLOWED_REPOS`。不要用 `rcm dev --init` 代替这一步。Compose 固定使用 bearer；缺少有效 token 时不启动。持有 token 的客户端可在容器内以服务账号执行命令，不能把它当作对工作区或同 UID 凭证的隔离。
  ```bash
  docker compose -f deploy/compose.yaml up -d --build
  curl -fsS http://127.0.0.1:3101/healthz
  ```

### 健康检查（`/healthz`）

```bash
curl -fsS http://127.0.0.1:3101/healthz  # 使用 setup 时配置的端口；源码开发示例用 3100
```

下面是仅启用 Native 的典型 `isolated + sandbox` 响应；实际字段反映当前运行配置：

```json
{
  "ok": true,
  "service": "remote-coding-mcp",
  "version": "0.3.0-preview.2",
  "auth_mode": "oauth21",
  "deployment_profile": "isolated",
  "exec_backend": "sandbox",
  "isolation": "sandbox",
  "runtime_provider": "native",
  "runtime_tool_mode": "compatible",
  "enabled_runtime_providers": ["native"],
  "allow_image_content": false,
  "interrupted_recovered_on_boot": 0
}
```

若启用了 `MODEL_BROKER_SOCKET`（且 `AUTH_MODE=oauth21`、非 `preview`），响应还会包含 `model_broker_models: ["deepseek-v4.1-flash", "gpt-6.2-sol"]`（仅表示配置已开启，不代表上游连通性）。

### 客户端接入示例

#### 1. OAuth 2.1 客户端（推荐，如 Gemini / Claude / Cursor / Codex）

在服务器上登记精确回调地址（支持 `--preset gemini|claude|cursor|codex` 内置常用回调地址，密钥仅打印一次并写入 `0600` 文件，服务端只存散列）：

```bash
sudo rcm client create "Gemini" --preset gemini --out /root/gemini-client.json
# 或显式指定回调地址：
# sudo rcm client create "Gemini" "https://oauth-redirect.googleusercontent.com/r/<project>" --out /root/gemini-client.json

# 按客户端格式一键导出配置片段（json / gemini / claude / cursor / codex）：
sudo rcm client export "Gemini" --format gemini --secret-file /root/gemini-client.json
```

在客户端填写：
- **MCP URL**：`https://mcp.example.com/mcp`（或固定运行时端点如 `/mcp/native`、`/mcp/pi`、`/mcp/codex`、`/mcp/dsh`）
- **OAuth Client ID / Secret**：来自 `/root/gemini-client.json`

授权后建议先调用只读工具 `list_workspaces` 验证链路，再执行写操作或推送。

#### 2. Streamable HTTP 直接调用（Bearer / OAuth Token）

```bash
# 1. initialize 获取 Mcp-Session-Id（仅 /mcp 与 /mcp/v1 签发）
curl -i -sS -X POST http://127.0.0.1:3100/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": { "name": "curl-demo", "version": "1.0.0" }
    }
  }'

# 2. 携带 Mcp-Session-Id 查询当前会话工具目录
curl -sS -X POST http://127.0.0.1:3100/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Mcp-Session-Id: <session-id>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }'
```

> 所有 MCP 端点仅接受 `POST`；`GET` 与 `DELETE` 返回 `405 Method Not Allowed`。匿名请求返回 `401`。

## MCP 端点与工具目录

### HTTP 端点路由

| 端点 | 活跃运行时 | 会话行为 | 暴露的编码工具（均无前缀） |
| --- | --- | --- | --- |
| `/mcp`、`/mcp/v1` | 默认 `RUNTIME_PROVIDER`，可按会话动态切换 | `initialize` 签发 `Mcp-Session-Id`；不带会话头则无状态 | 随当前会话挂载的运行时动态切换 |
| `/mcp/native` | `native` | 始终无状态（忽略动态会话挂载） | `read`、`grep`、`batch_edit`、`write`、`exec`、`job_status` |
| `/mcp/pi` | `pi` | 始终无状态 | Pi 原生工具（`read`、`edit`、`write`、`bash`、`grep`、`find`、`ls`） |
| `/mcp/codex` | `codex` | 始终无状态 | Codex `exec_command`、`write_stdin` + RCM 文件工具（`read`、`grep`、`batch_edit`、`write`） |
| `/mcp/dsh` | `dsh` | 始终无状态 | DSH 桥接工具（已剥离 `sandbox_permissions` / `justification`） |
| `/healthz` | — | 只读健康检查 | 返回版本、配置档案、已启用运行时及恢复计数 |

- 请求未启用的 `/mcp/<provider>` 返回 HTTP `404`（`runtime_provider_unavailable`）。
- 响应头 `X-RCM-Active-Harness` 标明本次请求实际生效的运行时。
- 除编码工具外，非 `preview` 端点提供 **工作区控制面**、**GitHub 控制面** 以及可选的 `call_model`；只读 OAuth 客户端只看到只读工具。`preview` 档案仅暴露只读 `list_workspaces`。

### `Mcp-Session-Id` 动态会话路由与 `runtime_provider="auto"`

1. **签发与归属**：客户端向 `/mcp`（或 `/mcp/v1`）发送 `initialize` 时，服务端生成 `Mcp-Session-Id`（形如 `rcm_sess_<32位hex>`，兼容请求头 `X-RCM-Session-Id`），并与当前认证主体（`principal`）绑定。会话空闲 TTL 为 **12 小时**，单实例上限 **512** 个（LRU 淘汰）。未知、过期或跨主体的会话 ID 返回 HTTP `404`（JSON-RPC `-32001 Session not found`）。
2. **按工作区绑定与自动分配**：调用 `open_workspace` 时可通过 `runtime_provider` 指定 `native`、`pi`、`codex`、`dsh` 或 `auto`（省略时默认取当前端点/会话的运行时；绑定后不可原地变更）：
   - 当 `runtime_provider="auto"` 时，`RuntimePool.selectAutoProvider` 按当前工作区快照选择**工作区数最少**的已启用运行时（OAuth 下按主体统计）。它不看运行中的作业数，也不预留名额；并发创建时可能选中同一个运行时。
3. **动态挂载**：在持有有效 `Mcp-Session-Id` 的会话中执行 `open_workspace` 后，服务端会将新工作区绑定的运行时自动挂载到该会话，并在返回值中给出 `mounted_to_session: true`、`catalog_switched` 和 `mcp_endpoint`（如 `/mcp/pi`）。若 `catalog_switched: true`，客户端刷新一次 `tools/list` 即可获得新运行时的无前缀工具集。
4. **跨运行时保护**：使用与工作区绑定不匹配的运行时端点调用编码工具会返回明确错误，提示切换到 `/mcp/<bound>`。

### 工具清单

| 分类 | 工具 | 说明 |
| --- | --- | --- |
| **工作区管理** | `open_workspace`、`list_workspaces`、`workspace_status` | 克隆授权仓库到持久化工作区并检出独立任务分支（`isolated` 模式强制命名为 `task/<workspace_id>[/<slug>]`）；查询工作区列表与 Git 状态。 |
| **Native 编码工具** | `read`、`grep`、`batch_edit`、`write`、`exec`、`job_status` | 默认 18 工具中的 6 个核心编码工具（契约见下）。 |
| **分支发布** | `push_branch` | 使用服务端托管凭证推送已提交改动；拒绝推送到受保护分支且永不 force-push。 |
| **GitHub 控制面** | `github_list_repos`、`github_list_issues`、`github_get_issue`、`github_create_issue`、`github_comment_issue`、`github_list_prs`、`github_create_pr`、`github_ci_status` | 受 `ALLOWED_REPOS` 约束的仓库、Issue、PR 与 GitHub Actions CI 状态查询/操作。 |
| **模型调用（可选）** | `call_model` | 仅当配置 `MODEL_BROKER_SOCKET`、启用 `oauth21`、非 `preview` 且客户端有 `mcp:write` 权限时注册；需提供调用方自有 `workspace_id`。 |

### Native 工具契约要点

| 工具 | 行为与分页 / 限额 |
| --- | --- |
| `read` | 支持 `encoding="utf8"`（默认，按 `offset_line` / `offset_byte` / `limit_lines` 续读）、`encoding="base64"`（分块读取二进制，默认 64 KiB、上限 256 KiB）与 `encoding="image"`（PNG/JPEG/GIF/WebP 最大 1 MiB，需显式开启 `ALLOW_IMAGE_CONTENT=1`，否则默认保持纯 `TextContent` 兼容）。 |
| `grep` | 基于 ripgrep，`literal=true` 走定长串匹配，支持 `subpath`、`case_sensitive`、`max_matches`（默认 50，上限 200）及 `offset_matches` / `next_offset_matches` 翻页。 |
| `batch_edit` | 对单个 UTF-8 文件（≤ 4 MiB）按顺序在内存中执行 1–32 条精确字面替换；任一条失败则零写入并返回 `error_code` / `edit_number`。 |
| `write` | 创建 UTF-8 文件；覆盖已存在文件必须显式传 `overwrite=true`。 |
| `exec` / `job_status` | `exec` 支持 `cwd`（工作区内相对子目录，拒绝 `..` 与符号链接逃逸）、`network`（默认 `off`；`dependencies` 仅放行包镜像代理）、`sync_wait_ms`（默认 3000，上限 30000）、`timeout_ms`（上限 30 分钟）、`stdin_open`（保持标准输入管道打开）。`job_status` 支持按 `cursor` 续读（单作业日志保留上限 2 MiB，`output_capped` 标记截断）、通过 `stdin`（单次 ≤ 64 KiB）/ `close_stdin` / `wait_ms` 交互，或传 `cancel=true` 终止进程组。 |

## 运行时后端对比

完整兼容矩阵与排障说明见 [`docs/RUNTIMES.md`](docs/RUNTIMES.md)。

| 运行时 | 底层机制 | 暴露编码工具 | 支持的部署模式 | 明确拒绝的组合 | 关键特性与已知限制 |
| --- | --- | --- | --- | --- | --- |
| **`native`**（默认） | 内置 TypeScript 实现 + `bubblewrap` / `JobManager` | `read`、`grep`、`batch_edit`、`write`、`exec`、`job_status` | `development`、`preview`、`isolated`（`sandbox` 与 `full-access`） | — | 零外部依赖；唯一完整支持 `isolated + sandbox`（`bubblewrap`）与依赖代理网络（`network="dependencies"`）的运行时。 |
| **`pi`** | `@earendil-works/pi-coding-agent` 或 `@mariozechner/pi-coding-agent` SDK + **`PersistentPiWorker`** 常驻进程池 | Pi 原生：`read`、`edit`、`write`、`bash`、`grep`、`find`、`ls` | `development`、显式 `full-access` | `isolated + sandbox`、`preview`、`RUNTIME_TOOL_MODE=compatible` | 常驻 Worker 池最多 **4** 个并发进程、空闲 **60 s** 自动回收、清洗环境变量、支持带外 `cancel`/`shutdown` 帧（请求 ≤ 4 MiB、响应 ≤ 2 MiB）；`@earendil-works/pi-coding-agent` 需 Node ≥ 22.19.0。 |
| **`codex`** | `codex app-server`（JSON-RPC over stdio） | Codex `exec_command`、`write_stdin` + RCM `read`、`grep`、`batch_edit`、`write` | `development`、显式 `full-access` | `isolated + sandbox`、`preview`、`RUNTIME_TOOL_MODE=compatible` | 异步命令复用 RCM 工作区写租约、主体归属、并发上限与 2 MiB 持久化日志，控制面 RPC 超时 15 s；因 `codex-cli` 无独立无模型 `apply_patch`，文件工具沿用 RCM 原生实现。 |
| **`dsh`** | `deploy/dsh-coding-bridge/launch`（MCP-over-stdio 桥接 + 独立 `DSH_HOME`） | DSH 注册表工具（如 `read`、`write`、`edit`、`bash` 及 `pareto` `batch_edit`） | `development`（`EXEC_BACKEND=local`）、显式 `full-access` | `sandbox`、`podman`、`preview`、`RUNTIME_TOOL_MODE=compatible` | 自动剥离 `sandbox_permissions` 与 `justification` 提权字段；当前预览桥接仅支持前台命令，不加载模型凭证或桌面工具；详见 [`deploy/dsh-coding-bridge/README.md`](deploy/dsh-coding-bridge/README.md)。 |

> **重要限制**：`pi`、`codex`、`dsh` 三个外部运行时目前均**不支持** `isolated + sandbox`（内核沙箱集成尚未验证，服务端启动时由 `evaluateRuntimeMatrix` 强制拒绝，不会静默降级）。在 `isolated` 档案下使用它们必须显式开启完全访问模式（`EXEC_BACKEND=local` + `ALLOW_UNSANDBOXED_EXEC=1`）。

## 安全模型与配置项

### 部署档案（`DEPLOYMENT_PROFILE`）与执行后端（`EXEC_BACKEND`）约束

服务启动时由 `assertSafeStartup` 与 `evaluateRuntimeMatrix` 执行强校验，不满足条件直接退出：

| `DEPLOYMENT_PROFILE` | 监听与公网地址 | 认证与仓库策略 | 允许的 `EXEC_BACKEND` | 说明 |
| --- | --- | --- | --- | --- |
| `development` | 仅限回环（`PUBLIC_BASE_URL` 须为回环地址） | 允许 `oauth21` / `bearer` / `none` | `local` / `sandbox` / `podman` | 仅供本机开发与测试。 |
| `preview` | 监听回环，`PUBLIC_BASE_URL` 须为规范 HTTPS（或本机回环 HTTP） | 强制 `oauth21`；**禁止**配置 `GITHUB_TOKEN`；禁止 `ALLOW_PROTECTED_BRANCH_PUSH=1` | 禁用（`/healthz` 显示 `disabled`） | 只读部署预览，仅暴露 `list_workspaces` 与 `native`。 |
| `isolated`（`rcm setup` 生产档案） | 监听回环，`PUBLIC_BASE_URL` 须为规范 HTTPS（或本机回环 HTTP） | 强制 `oauth21`（客户端登记目录或 ≥ 32 位管理员密码）；必须配置 `GITHUB_TOKEN` 与非空 `ALLOWED_REPOS`（精确 `owner/repo` 或单条 `*`）；`GITHUB_API_BASE_URL` 必须为 `https://api.github.com`；`WORKSPACE_DIR` 须独立于 `DATA_DIR`；禁止 `ALLOW_PROTECTED_BRANCH_PUSH=1` | `sandbox`（默认推荐，`bubblewrap`）或 `local` + `ALLOW_UNSANDBOXED_EXEC=1`（显式完全访问，无内核沙箱） | 完整控制面隔离：按客户端隔离工作区归属、可信 `GitBroker`（32 MiB / 10 万对象上限）、OAuth 限流（每 IP 每分钟 12 次）。 |

- **受保护分支推送策略**：`push_branch` 默认拒绝推送到 `main`、`master`、`production`、`prod` 且永不 force-push。`ALLOW_PROTECTED_BRANCH_PUSH=1` 仅在 `development` 模式下允许配置，在 `preview` / `isolated` 模式下启动即拒绝。
- **沙箱网络策略**：`isolated + sandbox` 下没有直接外网。`exec` 传入 `network="dependencies"` 时，可经每作业受控代理访问 `DEPENDENCY_ALLOW_HOSTS` 列表中的包镜像域名（默认 `registry.npmjs.org`、`registry.yarnpkg.com`、`pypi.org`、`files.pythonhosted.org`）；拒绝私有、回环或元数据 IP，不允许访问任意公网地址。`full access` 下 shell 使用宿主网络，`network="off"` 不是断网开关。

### 环境变量参考

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `3100` | 服务监听地址与端口（`HOST` 必须为回环地址）。 |
| `PUBLIC_BASE_URL` | `http://<HOST>:<PORT>` | 对外规范源地址（如 `https://mcp.example.com`），用于 OAuth 元数据与 Origin 校验。 |
| `DEPLOYMENT_PROFILE` | `development` | 部署档案：`development` \| `preview` \| `isolated`。 |
| `EXEC_BACKEND` | `local` | 执行后端：`local` \| `sandbox` \| `podman`（`isolated` 模式推荐 `sandbox`）。 |
| `ALLOW_UNSANDBOXED_EXEC` | `false` | 在 `isolated` + `EXEC_BACKEND=local` 下显式开启完全访问模式（`1`/`true`/`yes`）。 |
| `DATA_DIR` | `/var/lib/remote-coding-mcp` | 控制面状态、作业日志与 GitBroker 目录。 |
| `WORKSPACE_DIR` | `<DATA_DIR>/workspaces` | 工作区检出目录（`isolated` 模式下不得与 `DATA_DIR` 相同或为 `/`）。 |
| `ALLOWED_REPOS` | 空 | 逗号分隔的允许仓库列表（如 `owner/repo`、`owner/*` 或 `*`；`isolated` 模式支持精确 `owner/repo` 或单条 `*`）。 |
| `GITHUB_TOKEN` | 空 | GitHub Token（优先读取 systemd `CREDENTIALS_DIRECTORY/github-token`）。 |
| `GITHUB_API_BASE_URL` | `https://api.github.com` | GitHub REST API 地址（`isolated` 模式固定为官方地址）。 |
| `AUTH_MODE` | `oauth21` | 认证模式：`oauth21` \| `bearer` \| `none`（非 `development` 强制 `oauth21`）。 |
| `OAUTH_CLIENT_REGISTRY` | 空 | 手动 OAuth 客户端登记目录路径（推荐生产方式）。 |
| `OAUTH_ADMIN_PASSWORD` / `OAUTH_REDIRECT_URI` | 空 | 传统动态注册模式配置（前者优先读取 `CREDENTIALS_DIRECTORY/oauth-owner-password`）。 |
| `OAUTH_ACCESS_TTL_SEC` / `OAUTH_REFRESH_TTL_SEC` | `3600` / `2592000` | OAuth Access / Refresh Token 有效期（秒）。 |
| `MCP_BEARER_TOKEN` | 空 | `AUTH_MODE=bearer` 时的静态令牌（仅限 `development`）。 |
| `RUNTIME_PROVIDER` | `native` | `/mcp` 默认运行时：`native` \| `pi` \| `codex` \| `dsh`。 |
| `RUNTIME_TOOL_MODE` | `native` 为 `compatible`，其余为 `native` | 工具契约模式：`compatible` \| `native`（外部运行时仅支持 `native`）。 |
| `ENABLED_RUNTIME_PROVIDERS` | `native` + 已配置路径的运行时 | 逗号分隔的额外启用运行时列表。 |
| `RUNTIME_INSTALL_PATH` | 空 | 默认外部运行时的管理员指定绝对安装路径。 |
| `PI_INSTALL_PATH` / `CODEX_INSTALL_PATH` / `DSH_INSTALL_PATH` | 空 | 各运行时独立的绝对安装路径（配置后自动加入已启用列表）。 |
| `RUNTIME_PRESET` | 空 | 可选运行时预设名（如 DSH 的 `pareto`）。 |
| `DSH_CLI_PATH` / `DSH_PARETO_PATH` / `DSH_NODE_PATH` | 空 | 传递给 `dsh-coding-bridge` 启动器的受信任路径参数。 |
| `ALLOW_IMAGE_CONTENT` | `false` | 是否允许 `read(encoding="image")` 及外部运行时返回 MCP `ImageContent` 块。 |
| `DEPENDENCY_ALLOW_HOSTS` | npm/Yarn/PyPI 默认 4 个主机 | 逗号分隔的依赖代理允许域名；显式设为空字符串可完全禁用 `network="dependencies"`。 |
| `MODEL_BROKER_SOCKET` | 空 | Model Broker Unix Socket 绝对路径（≤ 107 字节，留空则禁用 `call_model`）。 |
| `SYNC_WAIT_MS` / `MAX_OUTPUT_BYTES` / `DEFAULT_READ_LINES` | `3000` / `32768` / `500` | 命令同步等待上限、单页输出字节上限、默认读取行数。 |
| `MAX_JOB_TIMEOUT_MS` / `MAX_CONCURRENT_JOBS` | `1800000` / `2` | 单作业超时上限（30 分钟）与并发作业上限。 |
| `ALLOW_PROTECTED_BRANCH_PUSH` | `false` | 是否允许推送受保护分支（仅 `development` 可启用）。 |
| `PODMAN_IMAGE` / `PODMAN_NETWORK` | `docker.io/library/node:22-bookworm` / `slirp4netns` | 实验性 `podman` 后端配置（不作为生产隔离方案）。 |

### Model Broker（`call_model`）配置与限制

完整部署与密钥轮换指南见 [`docs/MODELS.md`](docs/MODELS.md)。

- **部署方式**：使用 [`deploy/remote-coding-mcp-models.socket`](deploy/remote-coding-mcp-models.socket) 与 [`deploy/remote-coding-mcp-models.service`](deploy/remote-coding-mcp-models.service)（独立动态 UID），将上游密钥以 `0600` 单行文件分别存入 `/etc/remote-coding-mcp/model-deepseek-api-key` 与 `/etc/remote-coding-mcp/model-cpa-api-key`（通过 systemd credentials 注入为 `deepseek-api-key` / `cpa-api-key`），并在 MCP 服务环境设置 `MODEL_BROKER_SOCKET=/run/remote-coding-mcp-models.sock`。
- **模型别名**：
  - `deepseek-v4.1-flash` → DeepSeek `deepseek-flash`（Anthropic Messages，关闭 thinking）。
  - `gpt-6.2-sol` → 本机 CLIProxyAPI（`127.0.0.1:8317`）精确模型 `gpt-6.2-sol`（Chat Completions，拒绝上游静默替换模型名）。
- **限制与边界**：仅支持显式纯文本 `prompt`（≤ 16,384 UTF-16 单元），不自动读取或附带工作区文件；`max_output_tokens` 默认 `1024`（上限 `4096`）；MCP 侧对 broker 响应的读取上限为 `128 KiB`、调用超时 `60 s`，不自动重试。并发上限 `4`，broker 侧滚动速率限制 `12 次/分钟`。MCP 工具仅限 `oauth21` + `mcp:write` + 非 `preview` + 调用方自有 `workspace_id`。
- **完全访问模式**：工作区 shell 与 MCP 主服务同 UID，可直接调用受限的本地 socket。直连仍受固定模型列表及 broker 限额约束，但不经过 MCP 的 OAuth 工作区归属校验；独立 UID 持有上游密钥。真正的沙箱不挂载该 socket。

## 日常管理（`rcm` CLI）

```bash
sudo rcm status                          # 版本、systemd 状态、监听地址、隔离模式与磁盘占用
sudo rcm start                           # 停止和重启分别使用 sudo rcm stop / sudo rcm restart
sudo rcm logs --lines 200                # 查看最近 N 行 journald 日志（默认 100）
sudo rcm doctor --json                   # 只读自检（含全部已启用运行时与 model_broker 状态）
sudo rcm update --help                   # 更新已发布版本（失败回滚，并联动重启 model_broker）
rcm dev [--init]                         # 本地开发模式：生成 .env 模板或直接启动本地服务
sudo rcm client create "Gemini" --preset gemini --out /root/gemini.json  # 预设回调创建客户端
sudo rcm client export "Gemini" --format gemini --secret-file /root/gemini.json  # 导出客户端配置
sudo rcm client list                     # 查看客户端；revoke <id> 用于撤销
sudo rcm workspace list                  # 查看工作区；clean 默认预览
sudo rcm runtime status                  # 查看默认与全部已启用运行时的路径、版本与兼容性
sudo rcm runtime enable pi --full-access # 探测并启用额外运行时（支持 --path / DSH 路径 / --restart）
sudo rcm runtime disable pi              # 禁用非默认运行时（支持 --restart）
sudo rcm model setup --deepseek-key-file /root/ds.key --openai-key-file /root/cpa.key  # 配置 model_broker
sudo rcm model status                    # 检查 model_broker socket、systemd、密钥权限与 /healthz
sudo rcm model test deepseek-v4.1-flash  # 向运行中的 model_broker socket 发起轻量探测
rcm proxy init caddy --domain mcp.example.com  # 生成 caddy / cloudflared / tailscale 反代配置
sudo rcm uninstall --help                # 默认保留数据与凭据；仅显式 --purge 才删除
```

如需更细粒度的控制面维护（含 `workspace list`、`workspace clean`、`workspace purge <id> --yes`、`workspace sync <id>`、`workspace prune-logs --yes`），可以服务用户执行：

```bash
sudo -u remote-coding-mcp env \
  DATA_DIR=/var/lib/remote-coding-mcp-isolated/control \
  WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces \
  node /opt/remote-coding-mcp/isolated-current/dist/src/index.js workspace list
```

## 开发与验证

`package.json` 中的全部脚本：

```bash
npm ci                   # 安装依赖
npm run build            # TypeScript 编译到 dist/
npm start                # 启动 dist/src/index.js
npm test                 # 编译并运行全部单元与集成测试（node --test dist/tests/*.test.js）
npm run verify:mcp       # 编译并执行 HTTP 与 MCP 协议兼容性检查
npm run measure:tools    # 统计 MCP 工具 schema 体量并与基线对比
npm run build:release    # 构建带 SHA256 校验的发布包
```

运行需要真实沙箱或外部运行时的测试可通过环境变量按需开启：

```bash
# 启用真实 bubblewrap 沙箱与依赖网络测试
RCM_TEST_BWRAP=1 npm test

# 启用外部运行时实测（按本机实际路径填写）
RCM_TEST_PI_PATH=/path/to/@earendil-works/pi-coding-agent \
RCM_TEST_CODEX_PATH=/path/to/@openai/codex/bin/codex.js \
RCM_TEST_DSH_LAUNCHER="$PWD/deploy/dsh-coding-bridge/launch" \
RCM_TEST_DSH_CLI_PATH=/path/to/@deepseek-ai/dsh/lib/bin.js \
RCM_TEST_DSH_PARETO_PATH=/path/to/dsh-preset-pareto \
npm test
```

## 更多文档

- [`docs/RUNTIMES.md`](docs/RUNTIMES.md) — 多运行时架构、单 Harness 端点、兼容矩阵与 DSH 桥接配置
- [`docs/MODELS.md`](docs/MODELS.md) — `call_model` 与独立 Model Broker 部署、密钥管理与限制
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — 手工安装、systemd、Caddy、Cloudflare Tunnel、升级回滚与完全访问模式
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 控制面与执行面、工作区布局、作业生命周期、Git 对象交接与 OAuth 主体
- [`docs/SECURITY.md`](docs/SECURITY.md) — 安全模型审查与残余风险
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — 沙箱、OAuth 回调、TLS、MCP 兼容与依赖网络排障
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — 本地开发与测试规范
- [`SECURITY.md`](SECURITY.md) — 漏洞报告方式
- [`LICENSE`](LICENSE) — MIT
