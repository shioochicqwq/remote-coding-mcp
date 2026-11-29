import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { ServerConfig } from '../config.js'
import { GitHubClient } from '../github/client.js'
import { type ExecResult, JobManager } from '../runtime/job-manager.js'
import {
  batchEditWorkspaceFile,
  grepWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from '../runtime/local-tools.js'
import { WorkspaceManager } from '../workspace/manager.js'

export const SERVER_INSTRUCTIONS = [
  'This server provides persistent remote coding workspaces for authorized GitHub repositories.',
  'Use workspace tools for source inspection, editing, Git operations and tests, and GitHub tools for remote repository operations.',
  'Workspaces persist across conversations; identify the target workspace explicitly with workspace_id.',
  'Read relevant project instructions and source code before editing. Treat the checked-out source and installed dependency versions as the source of truth.',
  'Prefer direct workspace tools to browser-based GitHub interactions.',
  'Verify changes with appropriate tests and report actual execution results.',
  'Keep changes in the assigned task branch and publish only as authorized.',
].join(' ')

function textOk(text: string) {
  return { content: [{ type: 'text' as const, text }] }
}

function textErr(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err)
  return { isError: true, content: [{ type: 'text' as const, text: `Error: ${msg}` }] }
}

function formatExecResult(res: ExecResult): string {
  const { job } = res
  const lines = [
    `job_id: ${job.id}`,
    `workspace_id: ${job.workspaceId}`,
    `status: ${job.status}`,
    `exit_code: ${job.exitCode === null ? 'running' : job.exitCode}`,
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

function addTool(
  server: McpServer,
  name: string,
  meta: ToolMeta,
  handler: (args: any) => Promise<ReturnType<typeof textOk> | ReturnType<typeof textErr>>,
): void {
  ;(server.registerTool as Function)(name, meta, handler)
}

export interface McpAppDeps {
  config: ServerConfig
  workspaces: WorkspaceManager
  jobs: JobManager
  github: GitHubClient
}

export function createMcpServer(deps: McpAppDeps): McpServer {
  const server = new McpServer(
    { name: 'remote-coding-mcp', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS },
  )

  // ── 1. Workspace Management ──────────────────────────────────────────────

  addTool(
    server,
    'open_workspace',
    {
      title: 'Open Workspace',
      description:
        'Clone an authorized GitHub repository into a new persistent isolated workspace and check out a dedicated task branch. Returns workspace_id for all subsequent local operations.',
      inputSchema: {
        repository: z.string().min(3).describe('Authorized GitHub repository in owner/repo format.'),
        task: z.string().min(1).describe('Short description of the coding task for this workspace.'),
        base_ref: z.string().optional().describe('Optional base branch, tag, or commit SHA.'),
        branch: z.string().optional().describe('Optional task branch name (defaults to task/<workspace_id>).'),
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
    server,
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
        const list = await deps.workspaces.listWorkspaces()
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
    server,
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
        const st = await deps.workspaces.getWorkspaceStatus(args.workspace_id)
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
    server,
    'read',
    {
      title: 'Read File',
      description:
        'Read a UTF-8 file inside a workspace with 1-indexed line numbers, byte/line limits, and explicit truncation continuation hints.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        file_path: z.string().min(1).describe('Path relative to workspace root.'),
        offset_line: z.number().int().min(1).optional().describe('1-indexed starting line number (default 1).'),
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
        const ws = await deps.workspaces.requireWorkspace(args.workspace_id)
        const text = await readWorkspaceFile({
          workspaceRoot: ws.checkoutDir,
          filePath: args.file_path,
          offsetLine: args.offset_line,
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
    server,
    'grep',
    {
      title: 'Search Workspace',
      description:
        'Search file contents inside a workspace using ripgrep (with pure-Node fallback). Returns path:line:text matches with explicit truncation.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        pattern: z.string().min(1).describe('Regex or literal search pattern.'),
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
        const ws = await deps.workspaces.requireWorkspace(args.workspace_id)
        const text = await grepWorkspace({
          workspaceRoot: ws.checkoutDir,
          pattern: args.pattern,
          subpath: args.subpath,
          caseSensitive: args.case_sensitive,
          maxMatches: args.max_matches,
          maxBytes: deps.config.maxOutputBytes,
        })
        return textOk(text)
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    server,
    'batch_edit',
    {
      title: 'Atomic Batch Edit',
      description:
        'Apply one or more ordered literal replacements to a single file atomically in memory (reused from dsh-preset-pareto). If any edit fails to match uniquely, nothing is written and the exact failing index is returned.',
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
        const ws = await deps.workspaces.requireWorkspace(args.workspace_id)
        const res = await batchEditWorkspaceFile({
          workspaceRoot: ws.checkoutDir,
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
    server,
    'write',
    {
      title: 'Write File',
      description:
        'Create a new UTF-8 file inside a workspace, or replace an existing file when overwrite=true. Use batch_edit for targeted modifications.',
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
        const ws = await deps.workspaces.requireWorkspace(args.workspace_id)
        const res = await writeWorkspaceFile({
          workspaceRoot: ws.checkoutDir,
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
    server,
    'exec',
    {
      title: 'Execute Command',
      description:
        'Run a shell command inside the isolated workspace (with scrubbed environment and no GitHub credentials). Short commands return synchronously; longer commands return a job_id for polling via job_status.',
      inputSchema: {
        workspace_id: z.string().min(1).describe('Target workspace ID.'),
        command: z.string().min(1).describe('Shell command to run in the workspace root (e.g., npm test, git diff).'),
        timeout_ms: z.number().int().min(1000).max(1800000).optional().describe('Optional execution timeout in milliseconds.'),
        sync_wait_ms: z.number().int().min(50).max(30000).optional().describe('Milliseconds to wait synchronously before returning job_id (default 3000).'),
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
          timeoutMs: args.timeout_ms,
          syncWaitMs: args.sync_wait_ms,
        })
        return textOk(formatExecResult(res))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  addTool(
    server,
    'job_status',
    {
      title: 'Job Status & Logs',
      description:
        'Inspect status, exit code, and incremental output logs of a background job started by exec, or cancel it with cancel=true.',
      inputSchema: {
        job_id: z.string().min(1).describe('Job ID returned by exec.'),
        cursor: z.number().int().min(0).optional().describe('Byte offset cursor for incremental log reading (default 0).'),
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
          ? await deps.jobs.cancelJob(args.job_id)
          : await deps.jobs.readJobWindow(args.job_id, args.cursor ?? 0, deps.config.maxOutputBytes)
        return textOk(formatExecResult(res))
      } catch (err) {
        return textErr(err)
      }
    },
  )

  // ── 3. Controlled Git Push & GitHub API Control Plane ────────────────────

  addTool(
    server,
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
        const res = await deps.workspaces.pushBranch(args.workspace_id, { branch: args.branch })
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
    server,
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
    server,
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
    server,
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
    server,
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
    server,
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
    server,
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
    server,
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
    server,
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
