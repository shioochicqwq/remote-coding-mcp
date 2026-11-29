import { isRepoAllowed, type ServerConfig } from '../config.js'

export class GitHubClient {
  constructor(private readonly config: ServerConfig) {}

  private assertRepoAllowed(repo: string): void {
    if (!isRepoAllowed(repo, this.config.allowedRepos)) {
      throw new Error(
        `Repository "${repo}" is outside ALLOWED_REPOS (${this.config.allowedRepos.join(', ') || 'none'}).`,
      )
    }
  }

  private async request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    if (!this.config.githubToken) {
      throw new Error('GITHUB_TOKEN is not configured on the MCP server.')
    }
    const url = `${this.config.githubApiBaseUrl}${apiPath}`
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.config.githubToken}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'remote-coding-mcp/0.1.0',
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`GitHub API ${method} ${apiPath} failed (HTTP ${res.status}): ${text.slice(0, 500)}`)
    }
    return (text ? JSON.parse(text) : {}) as T
  }

  async listAuthorizedRepos(limit = 30): Promise<
    Array<{ full_name: string; private: boolean; default_branch: string; description: string | null; html_url: string }>
  > {
    const perPage = Math.min(100, Math.max(1, limit))
    const all = await this.request<
      Array<{ full_name: string; private: boolean; default_branch: string; description: string | null; html_url: string }>
    >('GET', `/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=${perPage}`)
    return all
      .filter((r) => isRepoAllowed(r.full_name, this.config.allowedRepos))
      .map((r) => ({
        full_name: r.full_name,
        private: r.private,
        default_branch: r.default_branch,
        description: r.description,
        html_url: r.html_url,
      }))
  }

  async listIssues(repo: string, state: 'open' | 'closed' | 'all' = 'open', limit = 20): Promise<unknown[]> {
    this.assertRepoAllowed(repo)
    const items = await this.request<Array<Record<string, unknown>>>(
      'GET',
      `/repos/${repo}/issues?state=${state}&per_page=${Math.min(50, Math.max(1, limit))}`,
    )
    return items
      .filter((i) => !('pull_request' in i))
      .map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        user: (i.user as { login?: string } | undefined)?.login,
        updated_at: i.updated_at,
        html_url: i.html_url,
      }))
  }

  async getIssue(repo: string, issueNumber: number): Promise<unknown> {
    this.assertRepoAllowed(repo)
    const [issue, comments] = await Promise.all([
      this.request<Record<string, unknown>>('GET', `/repos/${repo}/issues/${issueNumber}`),
      this.request<Array<Record<string, unknown>>>('GET', `/repos/${repo}/issues/${issueNumber}/comments?per_page=30`),
    ])
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      body: issue.body,
      html_url: issue.html_url,
      comments: comments.map((c) => ({
        id: c.id,
        user: (c.user as { login?: string } | undefined)?.login,
        created_at: c.created_at,
        body: c.body,
      })),
    }
  }

  async createIssue(repo: string, title: string, body?: string, labels?: string[]): Promise<unknown> {
    this.assertRepoAllowed(repo)
    const res = await this.request<Record<string, unknown>>('POST', `/repos/${repo}/issues`, {
      title,
      body,
      labels,
    })
    return { number: res.number, title: res.title, state: res.state, html_url: res.html_url }
  }

  async commentIssue(repo: string, issueNumber: number, body: string): Promise<unknown> {
    this.assertRepoAllowed(repo)
    const res = await this.request<Record<string, unknown>>(
      'POST',
      `/repos/${repo}/issues/${issueNumber}/comments`,
      { body },
    )
    return { id: res.id, html_url: res.html_url }
  }

  async listPullRequests(repo: string, state: 'open' | 'closed' | 'all' = 'open', limit = 20): Promise<unknown[]> {
    this.assertRepoAllowed(repo)
    const prs = await this.request<Array<Record<string, unknown>>>(
      'GET',
      `/repos/${repo}/pulls?state=${state}&per_page=${Math.min(50, Math.max(1, limit))}`,
    )
    return prs.map((p) => ({
      number: p.number,
      title: p.title,
      state: p.state,
      head: (p.head as { ref?: string } | undefined)?.ref,
      base: (p.base as { ref?: string } | undefined)?.ref,
      html_url: p.html_url,
    }))
  }

  async createPullRequest(input: {
    repo: string
    title: string
    head: string
    base: string
    body?: string
    draft?: boolean
  }): Promise<unknown> {
    this.assertRepoAllowed(input.repo)
    const res = await this.request<Record<string, unknown>>('POST', `/repos/${input.repo}/pulls`, {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body ?? '',
      draft: input.draft ?? false,
    })
    return {
      number: res.number,
      title: res.title,
      state: res.state,
      html_url: res.html_url,
    }
  }

  async listWorkflowRuns(repo: string, branch?: string, limit = 10): Promise<unknown> {
    this.assertRepoAllowed(repo)
    const qs = new URLSearchParams({ per_page: String(Math.min(30, Math.max(1, limit))) })
    if (branch) qs.set('branch', branch)
    const data = await this.request<{ workflow_runs?: Array<Record<string, unknown>> }>(
      'GET',
      `/repos/${repo}/actions/runs?${qs.toString()}`,
    )
    return (data.workflow_runs ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      conclusion: r.conclusion,
      head_branch: r.head_branch,
      head_sha: String(r.head_sha ?? '').slice(0, 10),
      created_at: r.created_at,
      html_url: r.html_url,
    }))
  }

  async getWorkflowRunJobs(repo: string, runId: string): Promise<unknown> {
    this.assertRepoAllowed(repo)
    const data = await this.request<{ jobs?: Array<Record<string, unknown>> }>(
      'GET',
      `/repos/${repo}/actions/runs/${encodeURIComponent(runId)}/jobs?per_page=50`,
    )
    return (data.jobs ?? []).map((j) => ({
      id: j.id,
      name: j.name,
      status: j.status,
      conclusion: j.conclusion,
      html_url: j.html_url,
      steps: ((j.steps as Array<Record<string, unknown>> | undefined) ?? []).map((s) => ({
        name: s.name,
        status: s.status,
        conclusion: s.conclusion,
      })),
    }))
  }
}
