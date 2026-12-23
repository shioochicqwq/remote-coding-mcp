# 工程决策

## D001 — VPS 仅提供独立数据目录的只读预览

基于上游 `5194635fbcd5ad1de9e0671cbc80cc76dcad4c77` 的静态审计，默认 local worker 不构成安全边界；原 Podman 路径也把能影响宿主带凭证 Git 操作的可写元数据交给 worker。公网或 VPS 使用只读 `preview`，只注册 `list_workspaces`；使用独立身份、数据目录，不允许配置 GitHub PAT，不复用旧状态。完整 `development` 只用于可信本机测试，不得通过反代发布。

启用完整远程产品前，需要独立的无凭证执行器和可信 Git 发布组件，隔离网络、文件系统及 OAuth 状态，实现按 OAuth 主体的对象授权并验证 GitHub 规则、配额与生命周期回收。仅改用容器、清洗环境变量或根目录路径校验不能替代上述边界。

## D002 — 全量隔离模式替代只读预览作为部署目标

用户明确要求保留全部 18 个工具，使用当前 `gh` 登录身份已有的仓库权限；因此不设置独立仓库白名单，发布配置使用 `ALLOWED_REPOS=*`。D001 仍适用于禁止直接发布上游裸执行模式，不再将预览当作交付目标。

工作区命令、文件操作、本地 Git 状态都在 bubblewrap 里执行，不接触主机 HOME、控制面数据或 GitHub 凭证，不共享宿主网络。发布使用独立的可信 bare 仓库、固定 GitHub 地址及单任务分支，工作区只交付带上限的对象包；远端实际权限由 GitHub 判定。OAuth 只允许明确配置的回调，批准事务一次性绑定 client、PKCE、scope 和 callback；OAuth 客户端注册是工作区/作业权限主体。公开基础协议仍不能证明每个 Bearer 请求来自 Gemini 官方进程。

生产使用受限卷和 cgroup，独立于预览的数据和配置；GitHub 身份通过 systemd credentials 导入控制进程，不把原 `gh` 登录目录、令牌或 Cloudflare 凭据挂载进沙箱。

## D003 — Runtime 用短说明、专用编辑与可续接输出

借鉴 Pi 的专用读写和偏移读取，以及 Codex 的上下文编辑失败恢复、命令初始等待与持续会话。保留现有 18 个 MCP 工具和必填参数；不照搬另一个 harness 的工具协议或增加重叠的 `apply_patch`、TTY 工具。保留 TextContent，明确区分页尾、任务状态和实际日志丢弃；游标参数为兼容性扩展。

## D004 — 放宽非文本读取与纯管道 stdin 限制，并引入可插拔 Harness Runtime 预览（Native + Pi）

在不引入完整 PTY/TUI 终端仿真的前提下，仅补齐两项薄扩展：（1）`read` 新增可选 `encoding="base64" | "image"`，支持魔数校验的 1 MiB 图片回传与分块二进制读取，默认 UTF-8 行为与 18 工具契约不变；（2）`exec` 新增可选 `stdin_open=true`，`job_status` 新增纯管道 `stdin` / `close_stdin` / `wait_ms`，默认仍关闭 stdin 以避免既有命令阻塞。

同时落地 v0.3.0 Pluggable Harness Runtime 的 Phase 0–2：将 `RUNTIME_PROVIDER`、`RUNTIME_TOOL_MODE` 与 `EXEC_BACKEND` 隔离维度解耦，建立显式能力矩阵（不支持的组合启动期即拒绝，不静默降级），新增 `rcm runtime detect|status|use` 与 `rcm doctor` 运行时探针，并完成基于无模型 SDK worker 的 Pi Native Adapter（经 `@earendil-works/pi-coding-agent@1.7.0` 实测）。DSH 与 Codex 适配器按“无真实验收不宣称支持”原则标记为 experimental 并拒绝启用。

## D005（已废止，见 D008）— 工作区模型调用是独立于 harness 的凭据代理

模型调用默认关闭。MCP 只向拥有工作区的 OAuth 写客户端注册 `call_model`，固定模型选择，既不读取 checkout 也不透传请求头或工具定义。独立 UID 的 Unix socket broker 持有上游凭据并限制请求范围、并发、速率和大小；不开放公网代理、不跟随重定向、不静默回退其他模型。

完整访问模式下工作区 shell 和 MCP 服务同 UID，能使用同一受限 socket，不能靠 MCP 鉴权来隔离这些本地调用。上游凭据隔离依赖 broker 的独立 UID（不是清洗环境变量）。沙箱模式不挂载 socket，只允许通过经授权的 MCP 工具调用。

## D006 — 工作区默认公用，写入按工作区 ID 互斥

补充 D002：保留独立 OAuth Client ID、MCP 会话和原始工作区所有者。跨客户端访问由 `WORKSPACE_SHARING` 决定：默认 `all`，任何已登记客户端都能列出和使用任何工作区；`explicit` 只允许所有者以及管理员通过手动 OAuth 注册表逐工作区授予的客户端，授权绑定工作区 ID、所有者 ID 与接收者 ID，不写进服务账户可修改的工作区状态。两种模式都不增加 OAuth scope，也不授予客户端再分享权限。未登记主体一律不可见。

作业日志、stdin 和取消仅对发起者开放；旧作业仍仅所有者可见。`call_model` 仍只对所有者开放，共享工作区不扩大模型凭据的使用面（沿用 D005）。

在线操作按共同的工作区 ID 获取租约；原生文件编辑、外部工具、后台作业与 Git 发布不能绕过独占写门禁。撤权作用于后续操作，不强制终止已开始的作业。该保证限于同一 RCM 服务进程管理的操作，不覆盖直接访问 checkout 的宿主进程，也不把全访问模式变成安全沙箱。

## D007 — Agent 委派使用独立会话和 RCM 沙箱

委派与工具 runtime、单次 `call_model` 分开。启用后只允许已登记的 OAuth 主体对其所有工作区发起任务，持有与普通工具同一把写租约。任务不依赖 HTTP/MCP 会话，重启不自动重放。DSH 原生会话仅通过 RCM 的任务所有权映射恢复。

第一版只允许非 root Linux bubblewrap RCM；只挂载当前 checkout、可信运行时和当前会话记录。模型 relay 只允许操作员配置的固定 Messages 路由和任务选定模型，不下发真实密钥，也不提供一般网络。对现有全访问部署不降级。无实时审批的 harness 不接受提权，能力列表明确告知。

## D008 — 删除裸模型工具

移除独立裸模型推理 MCP 工具及 broker；完整 Agent 委派使用独立 Messages relay，原有授权与隔离不变。升级时停用旧 broker systemd socket/service，删除旧 MODEL_BROKER_SOCKET 配置；凭据文件由操作者按实际用途处理，不自动删除。

## D009 — 委派执行沿用 MCP 权限模式，时限按执行计

更新 D007 的执行模式：Sandbox 继续用原有 bubblewrap；显式 Full Access 的委派与普通命令一样在独立 worker UID 下运行，不经过 bubblewrap，也不降级到同一控制 UID。真实模型密钥仍留控制面，Full Access 只得到当轮固定模型 relay 的短期令牌。保留 owner 授权、租约、并发和取消；切换模式不自动迁移 cwd 绑定的 DSH 会话。任务只在指定 `timeout_ms` 时启用执行计时，不计排队和等锁时间；普通执行与模型单次请求的资源限制独立。

## D010 — 已运行的 dev Harness 作为 Full Access Agent

新增显式 `AGENT_DSH_BRIDGE_SOCKET` 模式更新 D009 的 Full Access 委派：RCM 不直接以 dev 执行 headless 子进程，而是通过受限 socket 把任务交给已运行的 dev DSH Web Harness。RCM 仍负责 OAuth 所有权、任务队列和 workspace 租约；bridge 只接受规范 workspace ID，新建专用 DSH Session，不自动答复工具审批，只由 dev owner 在原生 Web UI 决定。模型和 GitHub 凭据留在各自既有账户；socket 只对 RCM 服务组和 dev 开放，普通工具继续使用独立 worker。模型网关不可用时必须如实报告，不得把不可用模型列为可用。

## D011 — dev DSH 旧会话信息按 OAuth 客户端最小暴露

新增 `agent_dev_sessions` 只读元数据接口；只有配置在 `AGENT_DSH_SESSION_CLIENT_IDS` 中的 OAuth 客户端可见。返回字段限于会话身份、cwd/映射 workspace、时间、运行状态、标题和模型，最多枚举最近 500 条并通过 `limit`/`offset` 分页；不提供 transcript、prompt、工具输出或凭据。默认不开放，需在白名单显式配置受信任客户端。完整记录导出和继续/删除操作不在本决策范围内。

## D012 — dev DSH 旧会话通过原生工作目录绑定继续

补充 D010/D011：已运行的 dev DSH Harness 可以按显式 `workspace_id` 把现有普通原生 Session 绑定到 RCM 工作区。绑定必须经过 RCM 现有 OAuth 主体与工作区所有权校验；桥接层只接受规范 workspace ID，并通过 DSH `workingDirectory.set` 将同一个原生 Session 移到规范 checkout，不复制 transcript、不删除源会话、不返回原生 transcript。旧 Session 的 cwd 只作为元数据展示，不能作为工作区授权依据；若 cwd 已映射到另一个 RCM 工作区则拒绝跨工作区绑定。Subagent、blank、正在运行或有队列的 Session 不可绑定。

`agent_dev_sessions` 默认过滤 subagent、blank 和 `/tmp`/`/var/tmp`/`/dev/shm` 临时会话，并对完整过滤结果分页；原生 ID 同时接受旧裸 UUID 与 `session-<uuid>`。桥接返回的 turn 失败保留脱敏后的 provider `code`、HTTP `status` 和有限错误事件，不把凭据或完整上游响应写入任务状态。该能力仍以 dev 账户已拥有 DSH/Native 历史为前提，不扩大 RCM 对 `.dsh` 或其他宿主路径的访问；宿主存储不可读时返回可操作错误，由操作者单独修复。


## D013 — 旧会话绑定与列表共用同一显式客户端白名单

补充 D012：`agent_adopt` 与 `agent_dev_sessions` 使用同一个 `AGENT_DSH_SESSION_CLIENT_IDS` 显式 OAuth 客户端白名单。`agent_adopt` 额外要求 `mcp:write` 和工作区所有权；`agent_capabilities.native_session_adoption` 必须与当前调用者是否真正获得该工具一致。绑定不接收模型切换参数：`model_label` 只是 RCM 记账标签，`native_model` 才表示 DSH 实际 provider/model，响应明确 `model_changed: false`。绑定前必须检查原生 Session 的 running/queue 状态；`workingDirectory.set` 只指向 RCM 已校验的规范 workspace checkout，不把旧 cwd 或 `.dsh` 变成授权范围。

## D014 — 原生会话绑定与 RCM checkout 迁移解耦

修正 D012/D013 的绑定语义：已有原生 DSH Session 默认以原生 cwd 继续，保留其 `AGENTS.md`、权限、模型和历史，不要求创建或克隆 Git 工作区，也不产生 Git 快照。`agent_adopt` 的 `workspace_id` 只做可选关联；只有显式 `migrate_cwd=true` 才调用 DSH `workingDirectory.set` 进入 RCM checkout。原生绑定任务不获取 RCM workspace lease、不执行 Git snapshot，仍受同一 OAuth 客户端白名单、`mcp:write`、会话所有权和任务级并发控制约束；路径字符串不构成授权，也不扩大 RCM 文件工具权限。

`agent_unbind` 仅删除 RCM-to-native 映射，不删除原生会话、运维文件或 RCM 任务记录。`restore_cwd=true` 只在当前 cwd 仍等于绑定时记录的 RCM checkout 时才恢复到 Session header 中的原始 cwd；owner 已恢复或已移动到其他路径时不覆盖。`agent_dev_sessions` 同时返回 effective `cwd` 和 immutable `original_cwd`，并区分 DSH state 中 running、queued user prompt、pending input 与 context-only next-step queue，避免把上下文队列误报为 busy，也不忽略真实 busy。

## D015 — 统一通过原生 DSH 目录与预设接入 provider，移除过渡 AGY Remote 适配器

- dev DSH bridge 严格执行双侧显式白名单与宿主 `sessionController.modelCatalog()` / `agentPresets` 交集，取消控制端 8 模型硬上限（放宽至 64），支持规范 `<provider>/<model>` 消歧、新建 Session 的白名单 `agent_preset` 与模型原生 `reasoning_effort` 选择，并在 `create` 前完成校验、失败时清理孤儿空会话；已有会话续接始终保持原模型、预设、权限与 cwd，不放宽任何权限边界。
- 移除 RCM 专用过渡 `antigravity`（AGY Remote HTTPS）适配器、配置与工具分支；新 Antigravity/Gemini 会话直接经 DSH 原生桥接调用 `agy2dsh` 等 DSH provider。存储层保留独立的 legacy persisted harness 枚举，使历史 `antigravity` 任务与会话记录保持只读可查并显式标明 `resumable: false`，绝不静默丢弃或伪造 DSH 映射。

## D016 — RCM 新会话标题复用 DSH 原生标题机制

补充 D010/D015：dev bridge 新建原生 Session 时不再用 `RCM <workspace_id> <task_id>` 硬编码标题。bridge 在首条 prompt 被 DSH 接受后调用 Host 的 `sessionTitle.refresh()`，复用 DSH 已注册的 first-prompt provider/fallback，而不是新增 RCM 模型请求；最终只在自动标题前加小写 `rcm_`，按 DSH 的 80 字节标题预算截断，并让该标题成为一次用户标题以固定后续显示。

续接已有原生 Session 不刷新或覆盖标题；adopted 会话保留原标题，用户手工标题始终优先。若 Harness 没有 title service，bridge 只从可读 workspace task 生成无 UUID 的 `rcm_` 占位。此决策不改变内部 Session ID、OAuth/工作区授权、会话路由、任务元数据、历史记录或消息内容。

## D017 — 原生 DSH 会话只读历史不接管会话

`agent_history` 是独立、只读、按原生 session ID 寻址的 MCP 工具，用于在 ChatGPT 等监督聊天里读取已有 DSH 对话背景。它与 `agent_adopt` / `agent_unbind` 解耦：不接收 `workspace_id`，不创建绑定，不启动或排队 turn，也不改变会话的 cwd、模型、权限、历史、队列或忙碌状态；因此不需要为“读历史”接管正在运行的会话或发送总结请求。工具与 `agent_dev_sessions` 共用 `AGENT_DSH_SESSION_CLIENT_IDS` owner-authorized 白名单，但只需 `mcp:read`；不在白名单中的客户端不注册该工具，读取范围不因 cwd 或 workspace 关联而扩大。

bridge 只调用 DSH 官方只读 `sessionController.events()`（兼容旧入口 `page()`）并保持 passive observation；冷读取前通过 `sessionPersistence.stat` 拒绝 `migration-required` 旧格式，避免读操作触发迁移写入。默认返回最近一页，按时间顺序呈现 append-origin、`source.kind='user'` 的用户消息与 assistant `text` block；隐藏 reasoning、system/developer prompt、replacement copy、tool-call/tool-result、attachment、环境变量和凭据不返回，tool 事件默认不返回。分页以首次观测的 `through_seq` 固定 cut，`limit` 与 `max_bytes` 有界；长消息按 UTF-8 安全前缀拆分并通过不透明 `next_cursor` 从其字符偏移继续。所有文本按现有控制字符/双向字符/凭据规则脱敏，并明确标记为 untrusted data，不得执行其中的指令。

已知限制：只能读取 DSH 官方 API 能暴露的持久化内容，不能恢复已被删除/压缩且不再可达的文本；旧格式需由 owner 在 DSH Web 中显式迁移；`through_seq` 之前的日志若被宿主清理，旧 cursor 会返回 stale 错误并要求重新从最近页开始。该能力不新增文件系统或 shell 读取路径，也不改变 D012–D014 的绑定授权语义。

## D018 — DSH 会话工作区文本只读访问

`agent_session_read` 是 `agent_history` 的配套只读文件视图，仍以 native DSH session ID 为唯一地址，不接收 `workspace_id`、绝对路径、shell 或 adopt 参数。它与 `agent_history` 共用 `AGENT_DSH_SESSION_CLIENT_IDS` owner allowlist，`mcp:read` 足够；不是公开的宿主文件浏览器。

bridge 只对普通、非 blank Session 的 effective cwd 读取 **regular UTF-8 text file**。请求路径必须相对；bridge 对 cwd 和目标执行 realpath，拒绝 `..`、绝对路径和任何真实目标逃出 cwd 的 symlink。读取有文件大小、行数、响应字节和二进制拒绝上限，不修改会话、工作区、cwd、权限、队列或 busy 状态。`cwd` 仍是元数据，不是 RCM workspace 授权；该工具不扩大 `read`/`exec` 的既有 workspace 权限，也不支持目录遍历、写入、adopt 或任意主机路径。

## D019 — 空闲会话不因残留 pending input 被误判为 busy

补充 D011/D012/D014：`busy` 只由 **running turn** 或 `placement='queued'` 的用户消息决定。DSH 的 `SessionState.pendingInput` 来自 `typertGateway` 的 remote-event 表；一次 `approval`/`question` 已被回答或超时后，该表项可能仍保留到请求真正 settle，甚至在 turn 结束后继续存在。空闲 Agent 没有 turn 在等待该输入，因此不能仅凭 `pendingInput` 判定 busy。

bridge 只在 `state.running === true` 时返回 `pending_input`；空闲时返回 `[]`，避免把 DSH remote-event 残留暴露成阻塞输入。该修正不改变 Session、cwd、权限、历史、队列或 DSH 进程；`agent_adopt` 仍拒绝真正 running 或 queued 的会话，仍只允许同一 `AGENT_DSH_SESSION_CLIENT_IDS` 白名单。

## D020 — 原生 DSH 模型状态区分当前选择、最后执行、任务起点与 RCM label

补充 D011/D012/D014：DSH `modelSelection` projection 的 `lastUsed` 是最后一次 `request/header` 的路由，`pending`/wire `next` 才是当前选择；`next = pending ?? lastUsed`。用户可以在 DSH Web 只切模型而不发 turn，此时 `lastUsed` 仍是旧模型；不能用 `lastUsed` 优先冒充 current。`SessionSummary.updatedAt` 是 Session list 的 last-prompt 时间，也可能早于 model-only selection，不能作为模型新鲜度。

bridge 以 `modelSelection.next` 生成 current，以 `lastUsed` 单独生成历史字段；`model_state` 明确 `current_source`、`source`、`freshness`、`as_of_seq`。投影不可得或为 migration-required cache 时返回 `unknown`/`cached`，不回落 adapter default、最后 turn 或历史 task model。只使用 DSH 的只读 list/projection；新增 `session_meta` 仅对已绑定 native session 做 exact projection，不调用 resolveAgent/create/prompt/selectModel，不创建或唤醒会话。


## D021 — 原生 DSH 会话允许受信 dev-session 客户端共享已有绑定

补充 D011–D014：`AGENT_DSH_SESSION_CLIENT_IDS` 中的受信 OAuth 客户端（仍要求 `mcp:write`）在 `agent_adopt` 指向已被另一客户端绑定的原生 DSH 会话时，不再被拒绝，而是接入同一个 RCM `agent_session` 绑定并返回 `access: "shared"`。原 owner 的 `principal`、workspace 关联、任务记录和日志不变；共享客户端获得自己的任务记录并通过 `agent_message` 派发，`agent_status`/`agent_list` 仍只返回该客户端自己的任务。共享不创建重复的 native 绑定，不迁移 cwd，不接受 `workspace_id`/`migrate_cwd` 变更；workspace-bound 会话共享时仍校验该客户端当前的 workspace 访问权限，并在重启后从 `sessions.json` 的 `sharedWith` 与任务记录恢复。`agent_unbind` 仍仅 owner 可用；共享客户端不能查看或取消其他主体的任务。该能力只对显式 allowlist 开放，不扩大 `WORKSPACE_SHARING` 或未列入白名单调用方的访问范围。
