# 工程事件日志

> 公开版本已把具体主机、域名、IP、备份文件名等基础设施标识替换为占位符；完整记录保留在私有笔记中。项目决策见 `DECISIONS.md`。

## 2026-11-29 — 上游 v0.1.0 审计与本机只读预览

- 固定审计对象：`5194635fbcd5ad1de9e0671cbc80cc76dcad4c77`；未推送或更改上游。
- 因同 UID 任意命令执行和可变 Git 配置与 GitHub PAT 之间缺少隔离，拒绝部署上游全量远程工具；预览方案见 D001。
- 将预览版本安装为启用的 systemd 服务：`0.1.1-preview.1`，`127.0.0.1:3100`。真实启动的服务通过 OAuth discovery、PKCE、MCP 初始化、唯一只读工具调用和令牌撤销测试。反向代理配置及 DNS 未变更。
- 目标主机名（占位为 `mcp.example.com`）的 A/AAAA/CNAME 查询当时无记录；同域 OAuth 不需要额外授权域名。公网 TLS、真实客户端、完整执行器和私有仓库集成均未验收。

## 2026-11-29 — 授权页跨源跳转复查

- Chromium 中验证授权表单：原 CSP 限制使浏览器拒绝 OAuth 跨源 302；仅允许已注册且验证过的回调来源后，隔离测试通过（`submitted: true, reached: true, cspBlock: false`）。加入可运行浏览器回归；`npm test`、`npm run verify:mcp` 再次通过。
- 修正先提交到本地工作树，未发布到当时运行中的版本；DNS 和现有站点未更改。

## 2026-11-29 — 全量隔离版和公网 HTTPS

- 保留 18 个工具，使用宿主现有 GitHub 身份权限、不加仓库白名单。按 D002 隔离工作区、Git 发布和凭据；公网 OAuth 绑定精确回调、一次性用户批准、客户端认证和 PKCE。
- `0.1.1` 全量版安装到专用 768 MiB ext4 卷，服务由 systemd 托管。未将宿主 Git 配置、DNS 令牌或 GitHub 凭证交给沙箱。回归和 Chromium 检查全部通过。
- 初次 TLS-ALPN 签发遇到 DNS 负缓存，按已备份的代理配置与 DNS 记录完成回退。随后用独立 DNS-01 签发证书，只新增一个主机名记录和反向代理区块；原有 IP HTTPS 仍返回 `200`。从公网验收授权、18 工具、真实 GitHub 列仓库及撤销。真实客户端会话未连接。
- 将 DNS-01 续期迁移到独立 root-only 状态目录；实测续期 dry run 通过，启用 systemd timer，既有证书及代理规则不变。

## 2026-11-29 — 0.1.2 手动 OAuth 客户端

- 发布 `0.1.2`；线上不再公布 DCR，不需要管理员密码页。预置一个具名客户端，使用用户从页面复制的精确回调；名称仅显示，普通 HTTPS 回调也可按同样方式注册。新增客户端由 root 本地 CLI 管理，线上服务只读登记文件，登记只存密钥散列。
- 全部回归通过。实际公网对预置凭证验证了无密码授权、PKCE 换发、列出全部 18 个工具、撤销后 401。合成验收令牌已撤销；真实客户端页面最终连接待用户验证。
- 切换保留原状态、版本和环境备份；回退只需恢复环境文件与版本指针并重启，不改代理或 DNS。

## 2026-11-29 — Pi/Codex 风格的 Runtime 契约

- 保留 18 个工具和既有必填参数。全局说明改为提示持久工作区、专用文件工具、后台作业、无外网和发布路径。读取与搜索新增续读字段；精确编辑保留权限、换行与 BOM，并返回失败编辑序号。作业区分分页未读与日志达到硬上限。
- 22 项回归、MCP 协议检查和隔离 Chromium 测试全部通过。只修改源代码，未重启或更新线上版本。

## 2026-11-29 — 公开发布准备

- 全历史扫描未发现令牌或私钥；基础设施标识只出现在未推送的本地提交中。重写该提交并删除主机专用部署记录、主机名文件，其余内容改为通用示例。
- 新增 `LICENSE`、`SECURITY.md`、`CONTRIBUTING.md`、`docs/DEPLOYMENT.md`、`docs/SECURITY.md` 与 CI 工作流；README 改为面向使用者的说明并前置安全模型。

## 2026-11-29 — 0.2.0：安装器、CLI、受控依赖网络、工作区生命周期

- 新增 `rcm` 管理 CLI 与一键安装器：交互/非交互 setup、start/stop/status/logs/doctor/update/uninstall、client 与 workspace 管理；发布产物带 SHA256SUMS/MANIFEST，安装器校验后才解包。
- 受控依赖网络：`exec` 可选 `network: "dependencies"`，经每个作业独立的 unix socket 代理，只放行 npm/PyPI 等登记域名；沙箱仍无宿主网络、无凭证。实测在沙箱内完成真实 `npm install`。
- `exec` 新增 `cwd`；工作区租约区分只读与独占写，读操作可并发；租约超时保持事件循环，修复 Node 22 下测试挂起。
- 工作区生命周期：用量统计、先预览后清理、purge、作业日志裁剪、经可信 Git 的安全快进同步；默认拒绝删除有未提交/未发布内容或运行中作业的工作区。
- 完整访问模式（`ALLOW_UNSANDBOXED_EXEC=1`，CLI `--full-access`）：保留 OAuth、主体隔离与 Git 发布边界，仅去掉 bubblewrap；doctor 固定 WARN，绝不作为默认。
- 文档按路线图重排为中英双语 README、TROUBLESHOOTING、ARCHITECTURE，并更新 DEPLOYMENT/SECURITY/CONTRIBUTING；CI 增加发布包构建与内容校验。
- 验证：60 项自动化测试（含真实沙箱编码往返、真实 npm 依赖安装、Git 发布到本地裸仓库、生命周期与租约）、MCP 协议检查、Chromium 授权回跳检查；CI 在 Node 22 上通过 test/sandbox/package 三个任务。`rcm doctor` 对线上实例 11 项检查 0 失败 1 警告（磁盘余量）。
- 发布 v0.2.0 及三个产物，仓库改为公开。未执行：干净特权主机上的 systemd 全量安装、pip/Python 依赖实测、对真实 GitHub 远端的写入。

## 2026-11-30 — 修复 full access 的 Git 发布

- 宿主 Git worker 曾把二进制 pack 解码为 UTF-8 再转回 Buffer，导致 broker 的 `index-pack --strict` 在连接远端前拒绝有效的 pack。现在 worker 始终返回原始字节，只由文本调用方解码；broker 校验与分支限制不变。
- 回归测试走 OAuth 与 `push_branch` 调用，以本地裸仓库验证任务分支提交、二进制文件内容和未变更的 `main`。

## 2026-11-30 — v0.3.0-preview：二进制/图片回传、纯管道 stdin 与可插拔 Harness Runtime（Phase 0–2）

- 能力 1（二进制/图片回传）：`read` 新增可选 `encoding: "utf8" | "base64" | "image"` 与 `max_bytes`，支持 PNG/JPEG/GIF/WebP 魔数校验（1 MiB 上限，返回 `TextContent` + `ImageContent`）与分块 Base64 二进制读取，并透传至沙箱 `file-worker`。
- 能力 2（纯管道 stdin）：`exec` 新增 `stdin_open`（默认 `false`），`job_status` 新增 `stdin`（单次 64 KiB 上限）、`close_stdin` 与 `wait_ms`，不引入 PTY/TUI 仿真。
- v0.3.0 Phase 0–2：完成 `@earendil-works/pi-coding-agent@1.7.0` 无模型 PoC（确认需 Node >= 22.19、`edit` 数组 schema 及 `structuredContent` 过滤）；新增 `RuntimeProvider` 抽象、显式能力矩阵、`rcm runtime detect|status|use`、`rcm doctor` 运行时探针、`/healthz` 字段以及 Pi Native Adapter 与 `docs/RUNTIMES.md`。DSH/Codex 保持 experimental 探针态并拒绝启用。
- 验证：Node v22.21.1 下 `npm test` 58/58 通过（含真实 Pi 1.7.0 无模型 HTTP MCP 集成测试，8 项 bwrap 宿主机测试按默认 skip），`npm run verify:mcp` PASS（18 tools, `text_content_only: true`）。未实测：真实 Gemini 客户端对接 Pi 原生工具目录、生产 systemd 宿主上的 bwrap 包装 Pi worker、DSH/Codex 实时执行。

## 2026-11-30 — v0.3.0-preview Phase 3–4：Codex App Server 实测与 DSH Stdio Bridge 契约落地

- Phase 4（Codex）：完成 `@openai/codex@0.172.0` 无模型 PoC 与 `src/runtime/codex-provider.ts` 实现，基于真实 `codex app-server` JSON-RPC（`command/exec` / `outputDelta` / `write` / `terminate`）投影 `exec_command` 与 `write_stdin`，并保留 RCM 原生文件工具（确认 `0.172.0` 无独立无模型 `apply_patch`）。断连自动标记运行中作业为 `interrupted`，`isolated + sandbox` 显式拒绝直至完成嵌套沙箱验收。
- Phase 3（DSH）：审计 `deepseek-ai/deepseek-harness@841f76d3` 的 `packages/experimental/cua-mcp`，实现 `src/runtime/dsh-provider.ts`（独立 `DSH_HOME` 的 MCP stdio 桥接客户端、剔除并拒绝 `sandbox_permissions`/`justification` 提权字段、透传 `DSH_PRESET`），在能力矩阵中限定为 `development` experimental，待宿主机安装 `dsh` 与 `dsh-preset-pareto` 后做真机验收。
- 验证：Node v22.21.1 下 `npm test` 60/60 通过（含真实 Pi 1.7.0、真实 Codex 0.172.0 无模型 HTTP MCP 集成测试，以及 DSH fake stdio bridge 契约测试），`npm run verify:mcp` PASS。

## 2026-11-30 — v0.3.0-preview.1：合入 0.2.3、工作区绑定 Harness 与适配器加固

- 合入 `origin/main`（`1b24e54`，保留 0.2.1–0.2.3 客户端注册表路径、OAuth 立即撤销与 full-access Git pack 原始字节修复），解决 `PROJECT.md` 冲突并统一版本至 `0.3.0-preview.1`。
- 将 Harness 从全局替换重构为**工作区绑定**（`WorkspaceRecord.runtimeProvider`）：`open_workspace` 新增可选 `runtime_provider` 并在克隆前校验；`list_workspaces`/`workspace_status` 返回实际绑定；始终保留全部 18 个原有 MCP 工具，已启用的外部 provider 原生工具以固定前缀（`pi_*`、`codex_*`、`dsh_*`）暴露。
- 加固三套适配器：Pi 明确拒绝 `isolated + sandbox`（不把宿主执行报成 sandbox）；Codex 异步作业接入 RCM 写租约、并发限额、`StateStore` 持久化与 2 MiB 磁盘日志、`job_id` 直达路由、确认进程退出后才标 `cancelled` 并释放租约、15 s 控制 RPC 超时；DSH 就绪探针要求完成 `initialize` + `tools/list` 并按工作区复用持久 stdio 桥接。
- 图片契约默认关闭 `ImageContent`（`ALLOW_IMAGE_CONTENT=1` 可选开启），保留文本与分段 base64 兼容路径；扩展 `tests/verify-mcp-compat.ts` 覆盖真实 `read`/`base64`/`image` 与 `exec`/`job_status` 管道 stdin。
- 验证：Node v22.21.1 下 `npm test` 59/59 通过（含 Native + Pi 1.7.0 + Codex 0.172.0 同连接跨工作区端到端测试、写租约与重启绑定保持测试，以及 DSH 持久假桥接契约测试），`npm run verify:mcp` PASS。宿主机未预装 `pi`/`codex`/`dsh` 二进制，真机 DSH + Pareto 与真实 Gemini 客户端仍列为待验证。

## 2026-11-30 — v0.3.0-preview.1 修订：按 Harness 独立暴露无前缀工具目录

- 撤回上一轮“始终保留 18 个原有工具”和“外部工具加 `pi_*`/`codex_*`/`dsh_*` 前缀混挂”两条，改为按 MCP 端点隔离单 harness 工具目录：`/mcp`（及 `/mcp/v1`）服务默认 `RUNTIME_PROVIDER`，`/mcp/<provider>`（`native|pi|codex|dsh`）只暴露该 harness 对应的无前缀原生工具 + 工作区/GitHub 控制工具，未启用的 provider 返回 `404 runtime_provider_unavailable`。
- 保留工作区级 `runtime_provider` 绑定（`open_workspace` 缺省时取当前端点的 active provider，克隆前校验，持久化不随默认值变更，跨 harness 调用明确提示切换到 `/mcp/<bound>`）以及上一轮全部适配器加固与 `0.2.3` 修复。
- 支持子代理场景下的**自动分配与按会话动态挂载**：`open_workspace` 支持 `runtime_provider="auto"`（按主体当前工作区负载最少原则自动分配已启用的 harness）；`/mcp` 在 `initialize` 时签发 `Mcp-Session-Id`（兼容无状态客户端），开工作区后自动把对应 harness 挂载到当前会话并仅暴露该 harness 的无前缀工具目录，同时支持直接连接 `/mcp/<provider>`。

## 2026-11-30 — v0.3.0-preview.1：会话归属与真实 DSH coding bridge

- 动态会话 ID 在 MCP 初始化时由服务端签发并绑定 OAuth 主体；未知、过期或不属于当前主体的 ID 不能读取或改写挂载。无会话请求与固定 harness 端点保持无状态。
- 新增独立 DSH stdio 启动器和无模型 profile，在新的私有 `DSH_HOME` 加载 DSH `0.2.3-alpha.2` 与真实 Pareto 批量编辑。只投影 `read`、`write`、`edit`、`batch_edit` 和前台 `bash`。允许显式 full access，不宣称 sandbox 支持；不复用 Web profile、凭据或用户级扩展。
- 优化 Pi 适配器为**按工作区常驻 `pi-worker` JSON-line 进程**（工作区首次调用加载并缓存 Pi SDK 工具实例，后续调用复用同一常驻子进程并在 `shutdown()` 时统一清理），消除每次 `tools/call` 重复冷启动子进程与重载 SDK 的开销。

## 2026-11-30 — v0.3.0-preview.2：Pi worker 回收与可选模型 broker

- 经 PR #3 审查给常驻 Pi 池加入 4 worker 上限、60 秒空闲回收、有界 IPC 帧和终止闸门；取消信号进入 Pi SDK，正常取消等待工具清理后才释放工作区锁，关闭不再接受新请求。
- 增加可选的通用 `call_model`，对工作区所有者的 OAuth 写会话开放。只向独立 UID 的 Unix socket broker 转发显式提示词及其模型/输出上限；固定操作员配置的模型绑定、拒绝响应模型不符、限制并发和速率，密钥不进入 RCM 服务或工具执行环境。
- 既有 full access 下同 UID shell 可直接使用同样受限的 broker socket，不能把 MCP 归属检查当作其沙箱。该旧能力已废止，见 D008。

## 2026-12-01 — CLI 安装体验与离线包校验

- PR #5 新增开发、客户端与运维 CLI。`rcm dev` 复用当前 `gh` 登录身份的行为保留；README 说明默认权限、`.env` 和本机信任边界。
- 离线安装要求可信校验文件中的唯一匹配 SHA256，先校验私有归档副本再解包；拒绝链接、特殊文件与同版本替换，验证包内 Node 后才原子切换 `isolated-current`。

## 2026-12-01 — 原生跨平台预览与容器开发模式

- PR #6 扩展 Shell 探测、macOS 用户级 LaunchAgent、Windows 本机开发和 Docker Compose；原生 macOS/Windows 标记为实验性，Windows OAuth 和模型代理仍需 WSL2。Compose 固定开发档案，并强制带足够长度的 bearer token 才接受非回环绑定；已存在的 Linux `prlimit` Git 资源限制不变。
- 处理模型代理经当前发布软链启动的回归，独立 socket 限于私有目录，保留 systemd 独立凭证模式。未修改线上服务或配置。

## 2026-12-01 — v0.3.0-preview.3：发布 CLI 与跨平台改动

- 版本号升到 `0.3.0-preview.3`，纳入 PR #4–#6 的文档、CLI 体验、离线安装校验、macOS/Windows 预览与模型代理入口修复。
- 生产切换保留上一版本目录与配置备份，主服务与模型代理分别验证健康后再确认；失败按版本指针和配置回滚。

## 2026-12-01 — PR #9 Gemini 向导合并前加固

- 安装向导不以管理员身份执行外部 harness 来探测就绪；放弃候选后撤销其关闭沙箱的选择，沙箱恢复先检查现有启用项，拒绝写入不兼容配置。
- `rcm connect --rotate` 先写出私有凭据，再原子替换同 Client ID 的登记。工作区主体不变；凭据代次使旧授权码、访问令牌和刷新令牌立即失效。
- HTTPS 向导先收集计划，确认后才修改；Caddy 校验或重载失败时恢复受管配置，拒绝将失败的自动配置写成新的 OAuth issuer。此轮未部署或发布。

## 2026-12-01 — v0.3.0-preview.4：Gemini 向导合并前加固

- 合并 PR #9（Gemini-first 安装与接入体验）并在合入前修掉审查发现的问题：向导不再以管理员身份执行外部 harness 探测；放弃候选即撤销其关闭沙箱的选择；恢复沙箱前拒绝不兼容的既有运行时配置；`gh` 探测不再下发父进程凭据。
- `rcm connect --rotate` 改为保留 Client ID 的原地轮换，先落盘私有凭据再原子替换登记，凭据代次使旧授权码与令牌立即失效，既有工作区归属不变。
- 公网接入改为先收集后应用：校验或重载失败会回滚受管片段，且不提交失败的 OAuth issuer；管理员下以服务账户校验 Caddy，重载只经 systemd。
- 版本号升到 `0.3.0-preview.4`，供部署时以自报版本确认切换。

## 2026-12-01 — v0.3.0-preview.4 上线

- 版本号递增到 `0.3.0-preview.4` 并经 PR 合入；发布包从合并后的提交构建、校验 SHA256 后预置到新目录，再原子切换版本指针并重启主服务与模型代理。旧的 `0.3.0-preview.3` 目录、隔离环境备份和切换脚本都保留，失败可回滚。
- 上线后核对：服务自报新版本（回环与公网一致），鉴权仍为 OAuth、匿名请求为 401，四个 harness 目录与既有工作区、Gemini 客户端登记均未变化，隔离环境文件内容未变。
- 模型代理本身正常（socket、独立身份与密钥加载均可验证），上游账户额度或限流冷却时代理按设计只回传脱敏的 `model_unavailable`。
- 发布脚本的 npm 兼容性问题在本轮一并修复：新版 npm 拒绝项目内的 `--ignore-scripts`，打包改为使用隔离的 npm 配置，任何 npm 版本下都不会执行依赖生命周期脚本。

## 2026-12-02 — v0.3.0：正式版发布准备

- 统一版本号至 `0.3.0`（`package.json`、`package-lock.json`、`src/config.ts`、运行时适配器客户端信息、容器与桥接清单及安装/部署文档示例），保留既有 `0.3.0-preview.*` 历史部署记录不变。
- 本次正式版汇集 0.3.0 周期内的全部稳定改动：可插拔 Harness 运行时与按会话自动挂载、二进制/图片回传与纯管道 stdin、Gemini-first 安装与接入向导、`rcm connect --rotate` 原地轮换、隔离 npm 配置的发布打包脚本（PR #11–#12）以及安装清理退出静默修复（PR #14）。

## 2026-12-02 — PR #16 六步向导合并前回归修复

- 首次 GitHub 登录使用真实终端，管理员经独立 PTY 切回原登录账号并仅传递允许的环境变量；重定向 stdout 时降级为编号菜单，原有仓库授权默认保留，不因有限的 GitHub 查询结果被移除。
- 运行时清单的取消勾选会移除使运行时隐式启用的路径，自动及手动路径均检查服务身份可访问性；不以管理员身份启动外部 harness。
- HTTPS 向导保留已有 origin（含非默认端口）；在更换运行中服务的 origin 前备份配置，重启和健康检查必须通过，失败回滚后重新验健康。保留交互终端显示 Gemini 接入凭证及既有 Caddy 确认行为。本轮不发布、不部署。

## 2026-12-02 — v0.5.0：Termux 实验支持与全访问受控依赖

- 纳入 PR #18 的 Termux/Android 源码安装路径、前台 `rcm serve`、平台探测与文档，以及 PR #21 的 full-access 依赖代理。
- 版本升到 `0.5.0` 供部署时以自报版本确认切换。主机级临时设置（GitHub token 权限、`DEPENDENCY_ALLOW_HOSTS`）只写入 `/etc/remote-coding-mcp/isolated.env` 与凭证文件，不进仓库。

## 2026-12-02 — 全访问后端的受控依赖安装

- `exec(network="dependencies")` 不再要求 bubblewrap 后端：完整访问模式复用同一代理、白名单、限额与套接字清理，改由宿主进程绑定回环 TCP 桥并把 `HTTP(S)_PROXY`/`npm_config_*` 注入作业环境。
- 完整访问仍保留宿主网络，因此该模式在本地后端是"防护性"而非强制边界；工具说明、架构与部署文档均明确写出这一点。新增两项回归：代理环境注入与白名单拒绝、空白名单与不支持后端时失败即拒绝。

## 2026-12-02 — v0.4.0：跨客户端共享工作区

- 新增 `WORKSPACE_SHARING`：默认 `all`，任何已登记 OAuth 客户端都能列出和使用所有工作区；`explicit` 保留原先按工作区的管理员授权。共享不改变所有权、OAuth scope，也不允许客户端再分享。
- 同一工作区的文件工具、外部 harness、后台作业与 Git 发布统一走一把独占写租约；新增作业记录发起客户端，日志、stdin 与取消只对该客户端开放，旧记录仅所有者可见。`call_model` 仍只对所有者开放。
- 支持通过生命周期工具按需归并历史工作区并回收卷空间，保持未推送分支与其余客户端工作区不受影响。
- 版本号升到 `0.4.0`，供部署时以自报版本确认切换。

## 2026-12-02 — 独立 OAuth 客户端共享工作区

- 新增管理员命令 `rcm workspace share|unshare`，逐个授权同一 checkout，未授权的工作区保持不可见，不改变所有者和 OAuth scope。
- 原生文件工具在完整访问模式下也进入与运行时作业和 Git 发布共用的工作区锁；作业日志和控制仍按发起客户端隔离。MCP 工具目录未增加；未部署、未修改生产共享权限。


## 2026-12-02 — PR #26 接入与桌面合并前审计

- #26 已包含 #19、#20、#23 的原始提交；合并保留提交历史，不重复落地旧方案。
- Windows PowerShell ACL 调用使用系统模块路径与精简环境，显式区分管理员拒绝与探测失败；请求路径改用异步校验，仍然失败即拒绝。
- Quick Connect 先确认公开地址确实指向本次服务，再发放或轮换凭证；隧道连接确认前只开放发现和匿名挑战。此轮不发布、不部署。
- macOS 原生测试使用当前用户 home 下的临时配置，而不是被 CLI 判定为系统目录的 `/var/folders`，不放宽权限策略。

## 2026-12-02 — PR #27 本地 WebUI 合并前审计

- 本地 UI 使用内存会话头和 CSRF，浏览器只访问固定回环 origin，不使用跨端口 cookie；一次性解锁码仅在私有交互终端交接。
- 真实界面只读，不运行主动诊断、不读取真实 OAuth 明文、不转发宿主日志，也不启动隧道；fixture 可模拟流程，取消不提交状态。浏览器只提供固定 CLI 帮助入口，不拼接写入命令。
- 合并 #26 的 CLI 入口，桌面归档包含 WebUI 静态资源并检查解包结果；不发布、不部署。

## 2026-12-03 — WebUI 接入真实 Quick Connect 生命周期

- CLI 与本地 UI 共用类型化会话控制器、profile 租约、隧道探活与清理。UI 可启动、取消、停止自己创建的会话，状态区分公网探活与实时 OAuth/MCP 握手。
- 保留回环同源会话与 CSRF；只允许对活动会话中的客户端显式显示凭证。启动使用宿主侧凭证，full access 需要终端开关与浏览器确认；稳定凭证随原始策略绑定。修复关闭服务时可能漏掉尚未启动的作业。
- 设备级 Tailscale Funnel 留在 CLI；外部代理由操作者管理，不改已有服务配置。不发版、不部署。

## 2026-12-03 — 本地 DSH Agent 任务委派

- 独立于 `call_model` 和工作区工具 runtime：OAuth 客户端可对自己的工作区提交、查询、取消完整 DSH 回合，复用原生会话追加修正。工作区保持独占写租约。
- DSH 使用 RCM 的 Linux bubblewrap 边界；仅通过固定 Messages 请求 relay 调用模型，不挂载宿主模型密钥、GitHub 凭据或其他工作区。关闭默认开关，无全访问回退。
- 新增持久任务状态、请求去重、分页事件与前后 Git 观察；区分 RCM 观察到的进程退出和 DSH 自述。通过本机真实 DSH + 模型网关完成两轮 MCP 回归；未部署。

## 2026-12-03 — 独立普通作业身份与 Agent 委派共存

- Linux 的 `local` 后端可把 Native 命令和外部工具运行时移入单独 Unix 身份，保留普通作业网络和工作区路径。启动先验证私有控制目录、身份及工作区映射；委派仍强制 bubblewrap，工作区写租约不变。
- 在共存模式，控制侧原生文件操作和 checkout Git 通过 bubblewrap，并使用已打开的 checkout 描述符固定挂载目标。模型密钥、OAuth、任务与原生会话不进入普通作业的挂载视图。

## 2026-12-05 — 移除裸模型推理

移除独立模型调用与 broker、CLI、服务模板；保留完整 DSH Agent 委派及其独立 relay。

## 2026-12-05 — Agent 任务计时与执行模式一致性

- 委派任务默认不计时；显式时限只从实际执行开始计，独立于普通作业时限。保留并发、独占租约和手动取消。
- Sandbox 委派维持 bubblewrap；Full Access 委派复用普通隔离 worker 身份、路径与网络，不套额外沙箱。旧 worker 必须升级；模型上游凭据仍由控制侧保管，模式切换后旧会话须恢复原模式才能接续。

## 2026-12-05 — dev DSH Web 委派桥接

- 增加 `AGENT_DSH_BRIDGE_SOCKET` Full Access 路径：RCM 只负责队列、租约和任务状态，已运行的 dev DSH Web 创建原生 Session 并执行；工具审批留在 DSH owner UI。
- 通过 `/run/rcm-dev-agent/bridge.sock` 的受限 systemd socket proxy 和 dev-owned 内部 socket 交接，不向 RCM 下发 Web token、模型 key 或 GitHub 凭据；普通 `exec` 仍走独立 worker。
- 增加 idmapped workspace view、插件协议回归和本地固定模型测试；模型网关当前配额与 DeepSeek 402 仍限制真实模型验收。

## 2026-12-05 — 授权客户端可查看 dev DSH 旧会话元数据

- 新增 `agent_dev_sessions` 只读工具，按 `AGENT_DSH_SESSION_CLIENT_IDS` OAuth 客户端白名单注册；未在白名单中的客户端不注册该工具。
- 工具仅返回原生 session ID、cwd、映射 workspace、更新时间、运行/在线/blank/origin/format 状态、标题和最后模型；不返回 prompt、transcript、工具输出或凭据。
- 追加 `agent_dev_sessions` 的 `offset` 分页，单次查询支持超过 100 条会话（分页上限 500）。

## 2026-12-05 — dev DSH 旧会话原生绑定与可操作错误

- 基于 `origin/main` `38efb60` 实现 `agent_adopt`：白名单内的 OAuth 客户端可把 `agent_dev_sessions` 列出的原生 DSH 会话显式绑定到其拥有的 RCM 工作区，并由 bridge 使用 DSH `workingDirectory.set` 继续同一个原生 Session；不复制/删除历史，不从旧 cwd 推断授权。
- `agent_dev_sessions` 改为按完整过滤集合分页，默认过滤 subagent/blank/temp；兼容旧裸 UUID 与 `session-<uuid>`。新增 RCM-to-native 绑定持久化，重启后仍可 `agent_message` 续接。
- bridge 的 turn 失败现在保留脱敏后的 provider `code`（如 `QUOTA`）、HTTP `status`（如 `402`）与有界 `error` 事件，而非通用错误。
- `0.5.5-agent.1` 对应的未合并 managed import 实验路线与当前 `main` 的 native bridge 不兼容；本改动以分支构建与回归验证为主。


## 2026-12-05 — PR #37 授权与模型语义复查

- 将 `agent_adopt` 与 `agent_dev_sessions` 统一到同一 `AGENT_DSH_SESSION_CLIENT_IDS` 白名单；绑定额外要求 `mcp:write` 和工作区所有权，`agent_capabilities.native_session_adoption` 与实际工具注册一致。
- 绑定不再接受模型切换参数；返回 `model_label`、从 DSH 读取的 `native_model` 和 `model_changed: false`，避免把 RCM 标签误认为实际模型切换。
- 增加 running/queue 绑定前检查，以及未授权写客户端、只读白名单客户端、白名单写客户端回归；确认 `workingDirectory.set` 只使用已校验的目标 workspace。
- HTTPS transaction 的既有失败在未改动的 `main` 基线上单独复核，不修改无关代码。

## 2026-12-06 — 原生 DSH 会话 cwd 保留与 busy 判定修复

- 问题根因：DSH 的 Session header 保留不可变的原始 cwd，而 `workspace-root/change` 会改变 effective cwd；旧 `agent_dev_sessions` 仅返回 header cwd，掩盖了被隐式迁移到 RCM checkout 的目录漂移。
- `agent_adopt` 改为默认原生 cwd 绑定，不要求 Git workspace；`workspace_id + migrate_cwd=true` 才显式迁移。原生绑定任务不持有 workspace lease、不生成 Git snapshot，但继续受 allowlist、`mcp:write`、会话所有权和并发限制。
- 新增 `agent_unbind`：只解除 RCM 映射，可选安全恢复 header cwd；若用户已恢复或移动到其他路径则不覆盖，不删除原生历史、运维文件或任务记录。
- `agent_dev_sessions` 返回 effective cwd / original cwd / mode，并对 live Session 读取 DSH state；`busy` 只由 running、`placement='queued'` 用户消息或 pending approval/question 触发，context-only next-step 队列不再误判。

## 2026-12-06 — PR #38 发布与原生解绑恢复验证

- PR #38 合并到 `main`（提交 `deadb03b9b6e420e53830f1dd3d886a1aacc76cd`），构建并验证 `0.5.7-agent.1`；升级与回滚流程保留旧版本与配置备份。
- 在白名单 OAuth 写客户端上验证 `agent_unbind(restore_cwd=true)`：仅在当前 effective cwd 仍等于绑定时记录的 checkout 时恢复为 header `original_cwd`，并确认 `cwd == original_cwd`、`cwd_changed=false`，历史任务记录、模型和权限预设均保持不变。

## 2026-12-08 — 公共仓库定位审计与 DSH provider 兼容修复

- 审计结论：DSH session dispatch、`modelCatalog`/`selectModel`、native adoption/unbind、OAuth allowlist、workspace ownership 和独立 worker 边界是通用能力；此前偏向特定宿主的硬编码默认模型、`cordis.yml`/systemd 示例中的具体用户/UID/路径/模型映射以及测试夹具路径已改为通用占位符。
- 薄修复：bridge 不再自带模型默认值，`AGENT_DSH_BRIDGE_MODELS`/`AGENT_DSH_BRIDGE_DEFAULT_MODEL` 必须显式配置；新建 Session 的 provider 从 DSH 实时 model catalog 解析，显式 provider 仅用于同名模型消歧。DSH 安装 `agy2dsh` 等插件后可按普通 DSH provider 调用，不需要 RCM 专用协议或额外的 ACP/工具/压缩器实现。
- 修复 bridge 状态恢复：无 workspace 的 native binding 在 bridge 重启后保留，不再因旧加载条件要求 `workspaceId` 而丢失；原 cwd、original cwd 和 binding 一并恢复。
- 公共模板改为占位符，重命名 host-specific drop-in，补充 DSH provider、状态恢复和回滚说明；未放宽权限，未修改 sudoers。

## 2026-12-08 — DSH alpha.3 审计加固与移除过渡 AGY Remote 适配器

- bridge 与控制端模型/预设授权加固：`plugin.mjs` 严格执行 `config.models` / `config.presets` 白名单并与宿主实时 `sessionController.modelCatalog()` / `agentPresets` 求交集，暴露只读 `catalog` RPC；放宽控制端 `AGENT_DSH_BRIDGE_MODELS` 上限至 64，支持规范 `<provider>/<model>` 消歧、新建 Session 的 `agent_preset` 与模型原生 `reasoning_effort` 选择，并在 `create` 前预检及失败时回收孤儿空会话。续接旧会话保持原模型/预设/权限/cwd。
- 移除过渡性 `src/delegation/agy-remote.ts`、`AGENT_AGY_REMOTE_*` 配置、运行时适配器注册与专属工具/文档/测试；分离 `LEGACY_PERSISTED_AGENT_HARNESS_IDS`，保持既有 `antigravity` 历史任务/会话只读可查且明确标为不可续跑，不对外宣告支持。
- 清理公开文档与测试夹具中的宿主专有标识，原始运维记录保留在私有目录。

## 0.5.15-agent.1 — public source reconciliation

- Imported the verified deployed application source from manifest commit
  `1e8318712dbad6c8bc3854b6ee6c47c7e48d012b`, which is eight commits ahead of
  public main at `80b9e8a`.
- Includes native DSH title reuse, passive history and session file reads,
  corrected idle/busy state, live model projection, and shared native bindings.
- Kept the existing public release workflow; private deployment records and
  source ancestry were not published. See `docs/releases/0.5.15-agent.1.md`.
