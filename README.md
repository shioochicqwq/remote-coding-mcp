# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

一个自托管的 MCP 服务：给支持 OAuth 的 AI 客户端一个持久、隔离的远程编码工作区，并把结果通过 GitHub 交付。工作区跨会话和重启保留；命令、文件读写和本地 Git 都在 `bubblewrap` 沙箱里执行；clone 和 push 由服务端可信 Git 发布组件完成，GitHub 凭证不会进入沙箱。

- **18 个工具**：工作区生命周期、有界文件读写、带后台作业的 shell 执行，以及一套 GitHub 控制面。
- **客户端**：Gemini 自定义应用 / Connected Apps（首选）、Gemini Enterprise，以及任何支持 OAuth 2.1 机密客户端 + PKCE 的 MCP 客户端。
- **已验证范围**：OAuth discovery、PKCE 换发、刷新与撤销，18 个工具、`TextContent` 输出、静态 schema、匿名 `401`、`GET /mcp` 的 `405`，以及隔离工作区的端到端流程。真实 Gemini 应用的端到端连接不在本版本的自动化测试内——首次接入时请自己先跑一次只读工具调用，再开放写操作。

> **会改代码，也会推送分支。** 批准一个 OAuth 客户端，等于把它能用的那份 GitHub 写权限交给它。

## 快速开始

前置：Linux（启用非特权 user namespace）、`bubblewrap` ≥ 0.12、Node.js ≥ 20.19、Git ≥ 2.40、ripgrep、`curl`/`tar`/`sha256sum`、root 权限，以及一个能做 HTTPS 的域名。还需要一个 GitHub token，来源见下。不需要数据库。

一条命令安装固定版本（校验 SHA256 后解压到 `/opt/remote-coding-mcp`）：

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh \
  | sudo bash -s -- --version 0.2.0
```

安装器接着运行 `rcm setup` 交互向导。如果当前没有可用终端（例如在纯 CI 或没有 `/dev/tty` 的环境），它只完成安装、打印发布路径和需要手动执行的 `rcm setup` 命令后退出。已经配置好的机器可以用非交互形式一次装完：

```bash
curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh \
  | sudo bash -s -- --version 0.2.0 --non-interactive \
      --port 3101 --public-url https://mcp.example.com --repos 'owner/repo' \
      --github-token-file /root/github-token
```

`--github-token-file` 指向一个 `0600`、只含单行 token 的文件；不给时 setup 依次尝试 `<etc>/github-token`、`GITHUB_TOKEN` 和 `gh auth token`。

交互向导会依次询问安装前缀、配置目录、状态目录、回环端口、公网 HTTPS 地址、允许的仓库、GitHub token 文件、是否顺手创建一个 OAuth 客户端，以及是否安装并启动 systemd 单元：

```text
Install prefix [/opt/remote-coding-mcp]: /opt/remote-coding-mcp
Configuration directory [/etc/remote-coding-mcp]: /etc/remote-coding-mcp
State and workspace root [/var/lib/remote-coding-mcp-isolated]: /var/lib/remote-coding-mcp-isolated
Loopback port (>= 1024) [3101]: 3101
Public HTTPS origin: https://mcp.example.com
Allowed repositories (exact owner/repo, comma separated, or *) [*]: owner/repo
GitHub token file (empty: reuse existing token or "gh auth token"):
Create an OAuth client now (name, empty to skip) []: Gemini
Exact client redirect URI: https://gemini.google.com/oauth-redirect
Secret output file (absolute, empty for default): /root/gemini-client.json
Execution isolation: 1 = bubblewrap sandbox (recommended), 2 = full access (no sandbox) [1]: 1
Install and start the systemd service? [Y/n]: y
```

步骤结束后 `rcm` 会被链接到 `/usr/local/bin/rcm`，服务默认已经启动。自检：

```bash
sudo rcm status
sudo rcm doctor
curl -fsS https://mcp.example.com/healthz
```

如果向导里跳过了 systemd 安装，`rcm` 不会被链接、也没有单元可启动：重新运行 `sudo rcm setup` 并选择安装；已安装但停过服务则用 `sudo rcm start`（已运行时是空操作）。

`/healthz` 应返回 `deployment_profile: isolated`、`exec_backend: sandbox`、`isolation: sandbox`。`rcm doctor` 逐项检查运行时版本、沙箱实测、配置、权限、systemd、端口、存储、GitHub 凭证、OAuth 登记目录、OAuth 端点与公网 TLS；任一项 `FAIL` 时退出码非零。

### 域名与 HTTPS

后端只监听回环地址，HTTPS 有两种接法：

- **已有反向代理**：把一个主机名反代到 `127.0.0.1:3101` 并开启 flush，参考 [`deploy/Caddyfile.example`](deploy/Caddyfile.example)。`PUBLIC_BASE_URL` 填这个 HTTPS 地址。
- **没有公网 IP**：用 Cloudflare Tunnel，只需要出站网络：

  ```bash
  cloudflared tunnel login
  cloudflared tunnel create remote-coding-mcp
  cloudflared tunnel route dns remote-coding-mcp mcp.example.com
  ```

  然后把 [`deploy/cloudflared.example.yml`](deploy/cloudflared.example.yml) 的 tunnel id、主机名和 `service: http://127.0.0.1:3101` 改成实际值并安装为服务。TLS 在 Cloudflare 边缘终结，`PUBLIC_BASE_URL` 仍填 `https://mcp.example.com`。

不要在 `/mcp` 或 OAuth 端点前加 Cloudflare Access 或浏览器挑战，MCP 客户端不是浏览器。完整步骤见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 连接 AI 客户端

以 Gemini 自定义应用 / Connected Apps 为例：

1. 在 Gemini 里创建应用，MCP 服务 URL 填 `https://mcp.example.com/mcp`。
2. Gemini 页面会给出精确的回调地址（形如 `https://oauth-redirect.googleusercontent.com/r/<project>`，以页面实际显示为准），复制它。
3. 在服务器上注册客户端，把回调作为位置参数传入：

   ```bash
   sudo rcm client create "Gemini" \
     "https://oauth-redirect.googleusercontent.com/r/<project>" \
     --out /root/gemini-client.json
   ```

   命令只显示一次 client ID 和 client secret，同时写入 `0600` 文件；登记目录只存密钥散列。`sudo rcm client list` 可以随时查看 ID、名称和回调，但不再显示密钥。

4. 把 Client ID 和 Client Secret 填进 Gemini 的「手动 / 高级 OAuth」设置，MCP URL 用第 1 步的地址。
5. 首次连接走 OAuth 授权。批准后先只调用 `list_workspaces` 确认链路，再让模型写文件或推送。

四处信息的对应关系：**MCP URL** 填客户端；**OAuth Client ID / Secret** 填客户端的 OAuth 设置；**回调 URL** 只登记在服务器端，必须与客户端显示的值逐字符一致。回调可以是任意精确的 HTTPS URL，或显式端口的回环 HTTP；旧的动态注册模式（`OAUTH_REDIRECT_URI` + 所有者密码）仍可用于实验，不是推荐形态。

## 工具

**工作区** — `open_workspace`、`list_workspaces`、`workspace_status`

**Runtime** — `read`、`grep`、`write`、`batch_edit`、`exec`、`job_status`

**发布** — `push_branch`

**GitHub API** — `github_list_repos`、`github_list_issues`、`github_get_issue`、`github_create_issue`、`github_comment_issue`、`github_list_prs`、`github_create_pr`、`github_ci_status`

Runtime 工具是日常主力：`grep` 定位、`read` 精读、`batch_edit` 做精确替换、`write` 新建文件、`exec` 跑测试、`job_status` 取回输出。

最小工作流：

```
list_workspaces → open_workspace → grep/read → batch_edit → exec("npm test") → job_status → push_branch → github_create_pr
```

所有响应都是 MCP `TextContent`；schema 静态、扁平，并带显式 `annotations`。

管理员可选启用 [`call_model`](docs/MODELS.md)，让有写权限的 OAuth 客户端从自己的工作区显式调用 DeepSeek V4.1 Flash 或 CPA GPT 6.2 Sol。它不替换当前 harness、不自动上传文件；上游密钥只交给独立的模型 broker。

## Runtime 契约

| 工具 | 续读方式 |
|---|---|
| `read` | `next_offset_line` + `next_offset_byte` → `offset_line` + `offset_byte`。字节偏移位于首个请求行的 UTF-8 字节内。 |
| `grep` | `next_offset_matches` → `offset_matches`，同一查询、工作区未变。`literal=true` 走定长串匹配，否则是 ripgrep 正则。 |
| `batch_edit` | 精确字面替换，单次最多 32 条、单文件 4 MiB。任一失败则零写入，并返回 `error_code` / `edit_number`。 |
| `write` | 默认新建；覆盖必须显式 `overwrite=true`。 |
| `exec` / `job_status` | `sync_wait_ms` 控制首次等待，`max_output_bytes` 限制单页大小。用 `cursor=next_cursor` 续读。`has_more` 表示还有保留输出未读完；`output_capped` 表示超过 2 MiB 日志上限、有字节被丢弃。 |

`exec` 另有两个可选参数：`cwd`（工作区内的相对子目录，必须是已存在的目录，不接受绝对路径、`..` 或符号链接逃逸）和 `network`（默认 `off`；`dependencies` 每次调用单独开启，只放行包登记源，见「安全与限制」）。

## 日常管理

```bash
sudo rcm status                 # 版本、单元状态、监听地址、隔离模式、存储占用
sudo rcm start                  # systemctl start 并等待 /healthz
sudo rcm stop                   # 停止单元
sudo rcm restart                # 重启并等待 /healthz
sudo rcm logs --lines 200       # 最近 N 行 journald 日志（默认 100）
sudo rcm doctor                 # 只读自检；有 FAIL 时退出码非零
sudo rcm update                 # 下载最新发布、校验 SHA256、切换、重启、失败自动回滚
sudo rcm update --version 0.2.0 # 指定版本
sudo rcm uninstall              # 停用并移除单元和发布，保留数据与凭据
sudo rcm uninstall --purge --yes  # 连数据和凭据一起删除
```

客户端与工作区：

```bash
sudo rcm client list
sudo rcm client revoke <client-id>
sudo rcm workspace list
sudo rcm workspace clean --yes
```

`rcm update` 只替换 `<prefix>/releases/<version>` 并切换 `isolated-current`；数据、工作区和 `isolated.env` 里的模式选择不受影响。`rcm workspace clean` 先打印预览，确认后删除 checkout：脏工作树需要 `--force`，checkout 已丢失的记录需要 `--all`，越出 `WORKSPACE_DIR` 的路径一律拒绝。

需要更安全的清理和同步时，用服务端生命周期命令（默认同样只预览，`--yes` 才删除；有运行中作业、未提交改动或未发布提交的工作区会被排除）。它读取进程环境里的 `DATA_DIR`/`WORKSPACE_DIR`，不会自动读 `isolated.env`；以服务用户运行才能保持状态文件归属：

```bash
sudo -u remote-coding-mcp env \
  DATA_DIR=/var/lib/remote-coding-mcp-isolated/control \
  WORKSPACE_DIR=/var/lib/remote-coding-mcp-isolated/workspaces \
  node /opt/remote-coding-mcp/isolated-current/dist/src/index.js workspace clean --yes
```

同一入口还有 `workspace list`、`workspace purge <workspace-id> --yes`、`workspace sync <workspace-id>`、`workspace prune-logs --yes`。

## 安全与限制

- **GitHub 凭证风险**：控制面持有 GitHub token，能推送到 `ALLOWED_REPOS` 允许范围内的任务分支，也能读写 issue / PR。任何被批准的客户端都继承这份权限。请用最小权限的 token，撤销不再使用的客户端。凭证以 systemd credential 注入，不进沙箱、不进 `.git/config`、不进工具输出。
- **网络**：沙箱默认没有网络。`exec` 的 `network: 'dependencies'` 需要每次调用显式开启，只经由受控代理放行默认的 npm/Yarn 与 PyPI 包登记源，不放行 GitHub 或一般互联网，也不启用宿主网络；沙箱的网络命名空间始终是隔离的。目前 npm 已验证，PyPI 主机在允许列表里但 pip 未验证。
- **完全访问模式（危险，非默认）**：`sudo rcm setup --full-access` 会关闭 `bubblewrap`，命令、文件工具和工作区侧 Git 都以服务用户身份、带宿主网络运行；OAuth、按客户端的工作区归属和可信 Git 发布仍然生效，但内核级隔离没有了。它需要显式确认，`rcm doctor` 只会给出 `WARN`，绝不等于通过；恢复隔离用 `sudo rcm setup --sandboxed`。
- **平台**：只支持 Linux。Windows / macOS 宿主上的隔离模式不支持；Docker Compose 是实验性的；旧的 `podman` 后端不作为隔离方案。
- **规模**：Git 对象交换上限 32 MiB / 10 万对象；超大仓库需要预置基线，目前未实现。
- **资源**：最多 2 个并发作业，单作业 30 分钟上限，每个作业保留 2 MiB 日志。

细节见 [`docs/SECURITY.md`](docs/SECURITY.md) 与 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 更多文档

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — 手工安装、systemd、Caddy、Cloudflare Tunnel、存储与权限、升级与回滚、卸载、完全访问模式
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — 安装失败、沙箱、OAuth 回调、端口、TLS、MCP 兼容性、磁盘与依赖问题
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 控制面与执行面、工作区布局、作业生命周期、Git 对象交接、OAuth 主体、限额落点
- [`docs/SECURITY.md`](docs/SECURITY.md) — 安全审查与残余风险
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — 本地开发、`rcm` 开发模式、测试
- [`SECURITY.md`](SECURITY.md) — 漏洞报告方式
- [`LICENSE`](LICENSE) — MIT

开发与测试：

```bash
npm ci
npm run build
npm test                 # 单元 + 集成测试；沙箱与依赖网络实测需 RCM_TEST_BWRAP=1
npm run verify:mcp       # HTTP 与 MCP 协议兼容检查
```
