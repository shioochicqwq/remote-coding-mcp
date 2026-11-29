import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { SERVICE_VERSION, type ServerConfig } from '../config.js'
import type { McpAuthorization } from '../auth/oauth.js'
import type { WorkspaceFileOperation } from '../runtime/file-worker.js'
import { runWorkspaceFileOperation } from '../runtime/sandbox-runner.js'
import { GitHubClient } from '../github/client.js'
import { type ExecResult, JobManager } from '../runtime/job-manager.js'
import {
  batchEditWorkspaceFile,
  grepWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from '../runtime/local-tools.js'
import { EditError } from '../runtime/pareto-edit.js'
import { WorkspaceManager } from '../workspace/manager.js'

export const SERVER_INSTRUCTIONS = [
  'Reuse a workspace with list_workspaces or create one with open_workspace. Use its workspace_id for local tools.',
  'Use grep to locate code, read to inspect it, batch_edit for exact changes, and write for new files.',
  'Use exec for tests and local Git. Poll job_status with the returned job_id and next_cursor; let an active job finish before editing its workspace.',
  'The sandbox has no general network or GitHub credentials. For dependency installation only, exec accepts network="dependencies" to reach package registries; otherwise preinstall dependencies.',
  'Use push_branch to publish commits from the assigned branch, and github_* for GitHub API operations.',
].join(' ')

function textOk(text: string) {
  return { content: [{ type: 'text' as const, text }] }
}

function textErr(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err)
  const details = err instanceof EditError
    ? `\nerror_code: ${err.code}${err.opIndex === undefined ? '' : `\nedit_number: ${err.opIndex + 1}`}`
    : ''
  return { isError: true, content: [{ type: 'text' as const, text: `Error: ${msg}${details}` }] }
}

function formatExecResult(res: ExecResult): string {
  const { job } = res
  const lines = [
    `job_id: ${job.id}`,
    `workspace_id: ${job.workspaceId}`,
    `status: ${job.status}`,
    `exit_code: ${job.exitCode === null ? 'null' : job.exitCode}`,
    `next_cursor: ${res.nextCursor}`,
    `has_more: ${res.truncated}`,
    `output_capped: ${res.outputCapped}`,
  ]
  if (job.signal) lines.push(`signal: ${job.signal}`)
  lines.push(`bytes: ${res.cursor}-${res.nextCursor} of ${res.totalBytes}`)
  if (res.truncated) {
    lines.push(`continuation: call job_status with job_id="${job.id}" and cursor=${res.nextCursor}`)
  } else if (job.status === 'running') {
    lines.push(`continuation: still running; poll job_status with job_id="${job.id}" and cursor=${res.nextCursor}`)
  }
  lines.push('--- output ---')
  lines.push(res.output || '(no output in this window)')
  return lines.join('\n')
}


// Avoids quadratic TS type instantiation on @modelcontextprotocol/sdk's Zod v3/v4 union generics.
type ToolMeta = {
  title: string
  description: string
  inputSchema?: Record<string, z.ZodTypeAny>
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
}

type ToolHandler = (args: any) => Promise<ReturnType<typeof textOk> | ReturnType<typeof textErr>>

export interface McpAppDeps {
  config: ServerConfig
  workspaces: WorkspaceManager
  jobs: JobManager
  github: GitHubClient
}

export function createMcpServer(deps: McpAppDeps, access: McpAuthorization): McpServer {
  const server = new McpServer(
    { name: 'remote-coding-mcp', version: SERVICE_VERSION },
    { instructions: deps.config.deploymentProfile === 'preview'
      ? 'Read-only deployment preview. Only workspace listing is available; command execution and GitHub operations are disabled.'
      : SERVER_INSTRUCTIONS },
  )
  function addTool(name: string, meta: ToolMeta, handler: ToolHandler): void {
    if (deps.config.deploymentProfile === 'preview' && name !== 'list_workspaces') return
    if (!access.canWrite && !meta.annotations.readOnlyHint) return
    ;(server.registerTool as Function)(name, meta, handler)
  }
  async function fileOperation(workspaceId: string, input: WorkspaceFileOperation): Promise<string> {
    const ws = await deps.workspaces.requireWorkspace(workspaceId, access.principal)
    if (deps.config.deploymentProfile === 'isolated' && deps.config.execBackend === 'sandbox') {
      return deps.workspaces.withWorkspaceLock(ws.id, () => runWorkspaceFileOperation(ws.checkoutDir, input))
    }
    const operation = { ...input, workspaceRoot: ws.checkoutDir }
    switch (operation.kind) {
      case 'read': return readWorkspaceFile(operation)
      case 'grep': return grepWorkspace(operation)
      case 'edit': return batchEditWorkspaceFile(operation)
      case 'write': return writeWorkspaceFile(operation)
    }
  }

  // ── 1. Workspace Management ──────────────────────────────────────────────

  addTool(
    'open_workspace',
    {
      title: 'Open Workspace',
      description:
        'Clone an authorized GitHub repository into a new persistent isolated workspace and check out a dedicated task branch. Returns workspace_id for all subsequent local operations.',
      inputSchema: {
        repository: z.string().min(3).describe('Authorized GitHub repository in owner/repo format.'),
        task: z.string().min(1).describe('Short description of the coding task for this workspace.'),
        base_ref: z.string().optional().describe('Optional base branch, tag, or commit SHA.'),
        branch: z.string().optional().describe('Optional task branch slug. Isolated deployments assign task/<workspace_id>[/<slug>].'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const ws = await deps.workspaces.openWorkspace({
          repository: args.repository,
          task: args.task,
          baseRef: args.base_ref,
          branch: args.branch,
          principal: access.principal,
        })
        return textOk(
          JSON.stringify(
            {
              workspace_id: ws.id,
              repository: ws.repository,
              base_ref: ws.baseRef,
              base_commit: ws.baseCommit,
              branch: ws.branch,
              task: ws.task,
              created_at: new Date(ws.createdAt).toISOString(),
            },
            null,
            2,
          ),
        )
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'list_workspaces',
    {
      title: 'List Workspaces',
      description:
        'List all persistent workspaces with their workspace_id, repository, task branch, base commit, and timestamps so previous tasks can be resumed across sessions.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const list = await deps.workspaces.listWorkspaces(access.principal)
        const summary = list.map((ws) => ({
          workspace_id: ws.id,
          repository: ws.repository,
          branch: ws.branch,
          base_commit: ws.baseCommit.slice(0, 10),
          task: ws.task,
          updated_at: new Date(ws.updatedAt).toISOString(),
        }))
        return textOk(JSON.stringify({ count: summary.length, workspaces: summary }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'workspace_status',
    {
      title: 'Workspace Status',
      description:
        'Return the current Git branch, HEAD commit, ahead/behind count, dirty status, and recent commits for a persistent workspace.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Workspace ID from open_workspace or list_workspaces.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const st = await deps.workspaces.getWorkspaceStatus(args.workspace_id, access.principal)
        return textOk(
          [
            `workspace_id: ${st.workspace.id}`,
            `repository: ${st.workspace.repository}`,
            `task: ${st.workspace.task}`,
            `branch: ${st.currentBranch} (assigned: ${st.workspace.branch})`,
            `head: ${st.headCommit} | base: ${st.workspace.baseCommit.slice(0, 10)} (${st.aheadBehind})`,
            `dirty: ${st.dirty}`,
            '--- git status --porcelain ---',
            st.shortStatus || '(clean)',
            '--- recent commits ---',
            st.recentCommits || '(none)',
          ].join('\n'),
        )
      } catch (err) {
        return textErr(err)
      }
    },
  )

  // ── 2. Reused Pareto Local Toolset ───────────────────────────────────────

  addTool(
    'read',
    {
      title: 'Read File',
      description:
        'Read numbered UTF-8 lines from one file. Resume with next_offset_line and next_offset_byte when returned.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        offset_line: z.number().int().min(1).optional().describe('First line (1-based, default 1).'),
        offset_byte: z.number().int().min(0).optional().describe('Byte offset within the first line (default 0). Use next_offset_byte from read.'),
        limit_lines: z.number().int().min(1).max(2000).optional().describe('Maximum lines to return (default 500).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const text = await fileOperation(args.workspace_id, {
          kind: 'read',
          filePath: args.file_path,
          offsetLine: args.offset_line,
          offsetByte: args.offset_byte,
          limitLines: args.limit_lines ?? deps.config.defaultReadLines,
          maxBytes: deps.config.maxOutputBytes,
        })
        return textOk(text)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'grep',
    {
      title: 'Search Workspace',
      description:
        'Search text with ripgrep. Returns path:line:text. Pass next_offset_matches as offset_matches to continue the same query.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        pattern: z.string().min(1).describe('Ripgrep regex by default.'),
        literal: z.boolean().optional().describe('Match a fixed string instead of a regex.'),
        offset_matches: z.number().int().min(0).optional().describe('Matches to skip (default 0). Use next_offset_matches.'),
        subpath: z.string().optional().describe('Optional relative directory or file path to restrict search.'),
        case_sensitive: z.boolean().optional().describe('Whether matching is case-sensitive (default true).'),
        max_matches: z.number().int().min(1).max(200).optional().describe('Maximum matches to return (default 50).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const text = await fileOperation(args.workspace_id, {
          kind: 'grep',
          pattern: args.pattern,
          subpath: args.subpath,
          caseSensitive: args.case_sensitive,
          maxMatches: args.max_matches,
          offsetMatches: args.offset_matches,
          literal: args.literal,
          maxBytes: deps.config.maxOutputBytes,
        })
        return textOk(text)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'batch_edit',
    {
      title: 'Atomic Batch Edit',
      description:
        'Edit one UTF-8 file (up to 4 MiB) with exact text replacements. Read first and include unique context. If any edit fails, nothing is written.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        edits: z
          .array(
            z.object({
              old_string: z.string().min(1).describe('Exact literal text to replace.'),
              new_string: z.string().describe('Replacement text (may be empty to delete).'),
              replace_all: z.boolean().optional().describe('Replace all matches instead of requiring uniqueness.'),
            }),
          )
          .min(1)
          .max(32)
          .describe('Ordered list of literal replacements applied sequentially in memory.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await fileOperation(args.workspace_id, {
          kind: 'edit',
          filePath: args.file_path,
          edits: args.edits,
        })
        return textOk(res)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'write',
    {
      title: 'Write File',
      description:
        'Create a UTF-8 file. Set overwrite=true to replace the whole file; use batch_edit for targeted edits.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        content: z.string().describe('Full UTF-8 text content to write.'),
        overwrite: z.boolean().optional().describe('Must be true to overwrite an existing file (default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await fileOperation(args.workspace_id, {
          kind: 'write',
          filePath: args.file_path,
          content: args.content,
          overwrite: args.overwrite,
        })
        return textOk(res)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'exec',
    {
      title: 'Execute Command',
      description:
        'Run a shell command in the workspace (optionally in cwd, a relative subdirectory). No network by default. ' +
        'network="dependencies" permits package installs through an allowlisted proxy that can only reach package registries: ' +
        'it never reaches the general internet, GitHub, or arbitrary hosts. If still running, poll job_status with job_id and next_cursor.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        command: z.string().min(1).describe('Shell command to run in the workspace root (e.g., npm test, git diff).'),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('Optional working directory relative to the workspace root. It must already exist inside the workspace; absolute paths, "..", symlink escapes and non-directories are rejected. Defaults to the workspace root.'),
        network: z
          .enum(['off', 'dependencies'])
          .optional()
          .describe('Network mode (default "off"). "dependencies" requires the isolated profile and only allows package-registry hosts (npm/PyPI) through a per-job proxy; it never provides general internet or GitHub access.'),
        timeout_ms: z.number().int().min(1000).max(1800000).optional().describe('Optional execution timeout in milliseconds.'),
        sync_wait_ms: z.number().int().min(50).max(30000).optional().describe('Initial wait in ms (default 3000). Does not stop the job.'),
        max_output_bytes: z.number().int().min(512).max(262144).optional().describe('Limit this output page in bytes, up to the server cap.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await deps.jobs.execCommand({
          workspaceId: args.workspace_id,
          command: args.command,
          cwd: args.cwd,
          network: args.network,
          timeoutMs: args.timeout_ms,
          syncWaitMs: args.sync_wait_ms,
          maxBytes: args.max_output_bytes,
          principal: access.principal,
        })
        return textOk(formatExecResult(res))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'job_status',
    {
      title: 'Job Status & Logs',
      description:
        'Read job state and output from a byte cursor. Set cancel=true only to stop the job.',
      inputSchema: {
        job_id: z.string().min(1).describe('Job ID returned by exec.'),
        cursor: z.number().int().min(0).optional().describe('Byte offset (default 0). Use the previous next_cursor.'),
        max_output_bytes: z.number().int().min(512).max(262144).optional().describe('Limit this output page in bytes, up to the server cap.'),
        cancel: z.boolean().optional().describe('Set true to terminate the running job process group.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = args.cancel
          ? await deps.jobs.cancelJob(args.job_id, access.principal, args.cursor, args.max_output_bytes)
          : await deps.jobs.readJobWindow(args.job_id, args.cursor, args.max_output_bytes, access.principal)
        return textOk(formatExecResult(res))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  // ── 3. Controlled Git Push & GitHub API Control Plane ────────────────────

  addTool(
    'push_branch',
    {
      title: 'Push Task Branch',
      description:
        'Push committed changes from a workspace to its task branch on GitHub using server-managed credentials. Refuses pushing to protected branches (main/master) and never force-pushes.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        branch: z.string().optional().describe('Optional target branch name (defaults to current workspace branch).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await deps.workspaces.pushBranch(args.workspace_id, { branch: args.branch, principal: access.principal })
        return textOk(
          JSON.stringify(
            {
              pushed_branch: res.branch,
              head_commit: res.headCommit,
              output: res.output,
            },
            null,
            2,
          ),
        )
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_list_repos',
    {
      title: 'List Authorized GitHub Repositories',
      description: 'List GitHub repositories accessible to this server that match ALLOWED_REPOS.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Maximum repositories to return (default 30).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const repos = await deps.github.listAuthorizedRepos(args.limit)
        return textOk(JSON.stringify({ count: repos.length, repositories: repos }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_list_issues',
    {
      title: 'List GitHub Issues',
      description: 'List issues in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        state: z.enum(['open', 'closed', 'all']).optional().describe('Issue state filter (default open).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum issues to return (default 20).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const issues = await deps.github.listIssues(args.repository, args.state, args.limit)
        return textOk(JSON.stringify({ count: issues.length, issues }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_get_issue',
    {
      title: 'Get GitHub Issue & Comments',
      description: 'Fetch a specific GitHub issue and its comments from an authorized repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        issue_number: z.number().int().min(1).describe('Issue number.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const issue = await deps.github.getIssue(args.repository, args.issue_number)
        return textOk(JSON.stringify(issue, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_create_issue',
    {
      title: 'Create GitHub Issue',
      description: 'Create a new issue in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        title: z.string().min(1).describe('Issue title.'),
        body: z.string().optional().describe('Optional issue description in Markdown.'),
        labels: z.array(z.string()).optional().describe('Optional labels.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await deps.github.createIssue(args.repository, args.title, args.body, args.labels)
        return textOk(JSON.stringify(res, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_comment_issue',
    {
      title: 'Comment on GitHub Issue or PR',
      description: 'Post a comment on an issue or pull request in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        issue_number: z.number().int().min(1).describe('Issue or PR number.'),
        body: z.string().min(1).describe('Comment body in Markdown.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const res = await deps.github.commentIssue(args.repository, args.issue_number, args.body)
        return textOk(JSON.stringify(res, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_list_prs',
    {
      title: 'List Pull Requests',
      description: 'List pull requests in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        state: z.enum(['open', 'closed', 'all']).optional().describe('PR state filter (default open).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum PRs to return (default 20).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const prs = await deps.github.listPullRequests(args.repository, args.state, args.limit)
        return textOk(JSON.stringify({ count: prs.length, pull_requests: prs }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_create_pr',
    {
      title: 'Create Pull Request',
      description: 'Create a pull request from a pushed task branch in an authorized GitHub repository.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        title: z.string().min(1).describe('Pull request title.'),
        head: z.string().min(1).describe('Source task branch name.'),
        base: z.string().min(1).describe('Target base branch name (e.g., main).'),
        body: z.string().optional().describe('Pull request description.'),
        draft: z.boolean().optional().describe('Whether to open as a draft PR (default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const pr = await deps.github.createPullRequest({
          repo: args.repository,
          title: args.title,
          head: args.head,
          base: args.base,
          body: args.body,
          draft: args.draft,
        })
        return textOk(JSON.stringify(pr, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    'github_ci_status',
    {
      title: 'Inspect GitHub Actions CI Status',
      description:
        'List recent GitHub Actions workflow runs for an authorized repository (optionally filtered by branch), or inspect job/step details for a specific run_id.',
      inputSchema: {
        repository: z.string().min(3).describe('Repository in owner/repo format.'),
        branch: z.string().optional().describe('Optional branch name to filter workflow runs.'),
        run_id: z.string().optional().describe('Optional workflow run ID (as string) to inspect individual job and step results.'),
        limit: z.number().int().min(1).max(30).optional().describe('Max runs to return when run_id is omitted (default 10).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        if (args.run_id) {
          const jobs = await deps.github.getWorkflowRunJobs(args.repository, args.run_id)
          return textOk(JSON.stringify({ run_id: args.run_id, jobs }, null, 2))
        }
        const runs = await deps.github.listWorkflowRuns(args.repository, args.branch, args.limit)
        return textOk(JSON.stringify({ runs }, null, 2))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  return server
}
