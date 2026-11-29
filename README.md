# Remote Coding MCP

[中文](README.md) | [English](README.en.md)

一个自托管的 [Model Context Protocol](https://modelcontextprotocol.io) 服务，让 AI 客户端——Gemini 自定义应用 / Connected Apps、Gemini Enterprise，或任何支持 OAuth 的 MCP 客户端——获得**持久化的远程编码工作区**，代码托管在 GitHub。

你只和模型对话；模型通过这个服务读代码、改代码、跑测试、发布分支。工作区跨会话、跨服务重启保留。

- **18 个工具**：工作区生命周期、有界文件读写、带后台作业的 shell 执行，以及一套 GitHub 控制面。
- **执行隔离**：命令、文件操作、工作区 Git 都跑在 `bubblewrap` 沙箱里——独立网络命名空间、拿不到 GitHub 凭据、只挂载当前工作区。
- **凭证与执行分离**：clone 和 push 由可信 Git 发布组件完成，不信任工作区可写的 Git 元数据；只能快进推送服务分配的任务分支。
- **自带 OAuth 客户端**：管理员在服务器上创建 client ID/secret；生产配置不暴露公开注册端点。

> **这个服务能改代码、推分支。** 批准一个 OAuth 客户端，等价于把配置凭据对应的 GitHub 权限交给它。暴露公网前请先读[安全模型](#安全模型)。

## 安全模型

| 边界 | 行为 |
|---|---|
| 传输 | 后端只监听回环地址；HTTPS 由反向代理或 Cloudflare Tunnel 终结，证书按主机名签发。 |
| 认证 | OAuth 2.1 授权码 + PKCE（`S256`），机密客户端（`client_secret_basic` 或 `client_secret_post`）。旧模式需一次性所有者批准；生产模式使用预置客户端登记表。 |
| 授权主体 | OAuth 客户端登记即主体。工作区和作业只对创建它们的客户端可见。 |
| 执行 | `bubblewrap` 用户/PID/IPC/UTS/cgroup 命名空间、无网络、只读系统运行时、有大小上限的 `/tmp` 与 `/dev/shm`、`no-new-privileges`、丢弃全部 capability、限制文件描述符和 core。 |
| Git | 工作区只导出有大小上限的对象包；可信发布端用它自己的干净 Git 配置导入并校验，再把捕获的提交推到且仅推到一个分配分支。禁止强推、保护分支、tag 和子模块。 |
| 机密 | GitHub 凭据以 systemd credential 注入，只在控制面与发布端的单次凭据传输子进程中使用，永不进入沙箱或 `.git/config`。OAuth 客户端密钥只保存 SHA-256 散列。 |
| 影响范围 | 拥有 `mcp:write` 的获批客户端可在工作区内执行任意命令、修改文件、向分配分支推送，受下方限额约束；它不能从沙箱访问宿主机网络，也读不到控制面状态。 |

Google/Gemini 的回调白名单和 PKCE 证明的是 OAuth 流程的性质，不是持有 Bearer token 的进程身份。请保管好 token，并及时撤销不再使用的客户端。

## 工具

**工作区** — `open_workspace`、`list_workspaces`、`workspace_status`

**Runtime** — `read`、`grep`、`write`、`batch_edit`、`exec`、`job_status`

**发布** — `push_branch`

**GitHub API** — `github_list_repos`、`github_list_issues`、`github_get_issue`、`github_create_issue`、`github_comment_issue`、`github_list_prs`、`github_create_pr`、`github_ci_status`

所有响应都是 MCP `TextContent`；schema 静态、扁平，并带显式 `annotations`。`read` / `grep` 返回可续读游标；`exec` / `job_status` 把作业状态和分页输出分开。

## 环境要求

- Linux，启用非特权 user namespace，`bubblewrap` ≥0.12。
- Node.js ≥20.19、Git ≥2.40、ripgrep。
- 专用非特权服务用户，以及一块独立上限的工作区文件系统。
- 反向代理或 Cloudflare Tunnel 提供 HTTPS。不需要外部数据库。

## 本地开发

```bash
npm ci
npm run build
npm test                 # 22 项测试；沙箱实测需 RCM_TEST_BWRAP=1
npm run verify:mcp       # HTTP 与 MCP 协议兼容检查
```

```bash
cp .env.example .env
set -a && source .env && set +a
npm start                # http://127.0.0.1:3100/mcp
```

`DEPLOYMENT_PROFILE=development` 不启用沙箱，只用于可信本机，**绝不要挂在代理后面**。

## OAuth 客户端

生产使用一个「服务可读、不可写」的客户端登记目录：

```bash
node dist/src/index.js oauth-client create /etc/remote-coding-mcp/clients \
  "Gemini" "https://oauth-redirect.googleusercontent.com/r/<your-project>" \
  /root/credential-out/gemini.json

node dist/src/index.js oauth-client list /etc/remote-coding-mcp/clients
node dist/src/index.js oauth-client revoke /etc/remote-coding-mcp/clients <client-id>
```

命令只把密钥写一次到私有文件（权限 `0600`），登记表只存散列。把 ID 和密钥填进客户端的「手动 / 高级 OAuth」设置。任何支持机密授权码 + PKCE 的客户端都能用；回调可以是任何你能控制的精确 HTTPS URL。

设置 `OAUTH_CLIENT_REGISTRY` 后，OAuth 元数据不再公布 `registration_endpoint`，`/oauth/register` 返回 404，也不再显示授权表单。旧的动态注册模式（`OAUTH_REDIRECT_URI` + 所有者密码）仍保留用于实验，不是推荐的生产形态。

## 部署

完整步骤见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。要点：

1. 构建 root 拥有的版本化发布目录和已验证的 Node 运行时。
2. 创建服务用户、有上限的数据卷和客户端登记目录。
3. 用 root-only 环境文件和 systemd credential 安装 `deploy/remote-coding-mcp-isolated.service`。
4. 发布一个主机名的 HTTPS 入口（`deploy/Caddyfile.example`），或使用无公网 IP 的 Cloudflare Tunnel（`deploy/cloudflared.example.yml`）。
5. 验证 discovery、匿名 `401`、OAuth 批准和一次真实工具调用。

工作区卷或沙箱启动器不可用时，服务单元会拒绝启动。

### 没有公网 IP：Cloudflare Tunnel

只需要出站网络，不需要端口映射、公网地址或证书：

```bash
cloudflared tunnel login
cloudflared tunnel create remote-coding-mcp
cloudflared tunnel route dns remote-coding-mcp mcp.example.com
```

然后把 `deploy/cloudflared.example.yml` 里的 tunnel id、主机名和 `service: http://127.0.0.1:3101` 改成实际值，安装为服务。TLS 在 Cloudflare 边缘终结；`PUBLIC_BASE_URL` 仍填 `https://mcp.example.com`。

- 后端保持回环监听；Cloudflare 会把客户端地址写进 `CF-Connecting-IP`，本服务在回环对端时识别它。
- **不要在 `/mcp` 或 OAuth 端点前启用 Cloudflare Access**，MCP 客户端不是浏览器。
- 代理请求有 100 秒上限，长任务请用 `exec` + `job_status`，不要在单次调用里阻塞。
- 改用 Tunnel 后不再需要证书续期 timer。

## Runtime 契约

复制游标，不要猜偏移。

| 工具 | 续读方式 |
|---|---|
| `read` | `next_offset_line` + `next_offset_byte` → `offset_line` + `offset_byte`。字节偏移位于首个请求行的 UTF-8 字节内。 |
| `grep` | `next_offset_matches` → `offset_matches`，同一查询、工作区未变。`literal=true` 走定长串匹配，否则是 ripgrep 正则。 |
| `batch_edit` | 精确字面替换，单次最多 32 条、单文件 4 MiB。任一失败则零写入，并返回 `error_code` / `edit_number`。 |
| `write` | 默认新建；覆盖必须显式 `overwrite=true`。 |
| `exec` / `job_status` | `sync_wait_ms` 控制首次等待，`max_output_bytes` 限制单页大小。用 `cursor=next_cursor` 续读。`has_more` 表示还有保留输出未读完；`output_capped` 表示超过 2 MiB 日志上限、有字节被丢弃。 |

## 限制与非目标

- 沙箱**没有网络**。依赖要在镜像或发布阶段预装，不要在工具调用里安装。
- Git 对象交换上限 32 MiB / 10 万对象；超大仓库需要预置基线，目前未实现。
- `exec` 每次都是全新进程，shell 状态不跨调用保留。
- `push_branch` 只发布已提交内容，只能推到 `task/<workspace_id>[/<slug>]` 分配分支，且必须是快进。
- 最多 2 个并发作业，单作业 30 分钟上限，每个作业保留 2 MiB 日志。
- 旧 `podman` 后端不作为本服务的隔离方案。
- 不支持 Windows/macOS 宿主上的隔离模式。

## 验证状态

在 Linux + Node 24.22.3 + bubblewrap 0.12 上验证：22 项自动化测试（含真实沙箱编码往返、本地 Git 发布端）、HTTP/MCP 兼容检查，以及 Chromium 下授权表单跨源跳转检查。CI 在 `ubuntu-24.04` 上跑两套：常规测试和启用 `RCM_TEST_BWRAP=1` 的沙箱测试。

未覆盖：真实的公网部署、真实 Gemini/自定义应用对 Google 生产流程的连接、对真实 GitHub 远端的写入，以及超大仓库。

设计与残留风险见 [`docs/SECURITY.md`](docs/SECURITY.md)；复用的既有实现见 [`docs/REUSE-DECISION.md`](docs/REUSE-DECISION.md)。

## 安全报告

请通过 GitHub Security Advisories 私下报告漏洞，不要开公开 issue。见 [`SECURITY.md`](SECURITY.md)。

## 许可

MIT，见 [`LICENSE`](LICENSE)。
