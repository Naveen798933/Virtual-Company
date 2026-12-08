/**
 * GitHubAutoPRService
 * Automates branch creation, agent-generated commits, and Pull Request creation
 * against GitHub REST API while enforcing human approval before merging
 * and protecting the main branch.
 */
export class GitHubAutoPRService {
  constructor(options = {}) {
    this.token = options.token || process.env.GITHUB_TOKEN || null;
    this.owner = options.owner || process.env.GITHUB_OWNER || 'Naveen798933';
    this.repo = options.repo || process.env.GITHUB_REPO || 'Virtual-Company';
    this.baseBranch = options.baseBranch || 'main';
    this.storage = options.storage || null;
    this.approvalManager = options.approvalManager || null;
    this.baseUrl = 'https://api.github.com';
    this.maxRetries = options.maxRetries ?? 2;
  }

  _requireToken() {
    if (!this.token) {
      throw new Error('GITHUB_TOKEN is not configured. Set GITHUB_TOKEN in .env before running GitHub Auto-PR operations.');
    }
  }

  _headers() {
    this._requireToken();
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Virtual-Company-AutoPR',
      'Content-Type': 'application/json'
    };
  }

  async _request(method, endpoint, body = null) {
    const url = `${this.baseUrl}${endpoint}`;
    let lastError = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers: this._headers(),
          body: body ? JSON.stringify(body) : undefined
        });

        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }

        if (res.ok) {
          return { status: res.status, data };
        }

        // Retry on rate limit or transient 5xx
        if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
          const delayMs = Math.min(4000, 500 * Math.pow(2, attempt));
          await new Promise(r => setTimeout(r, delayMs));
          continue;
        }

        const msg = data?.message || `GitHub API ${res.status}`;
        throw new Error(`GitHub API Error (${res.status} ${method} ${endpoint}): ${msg}`);
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries && !err.message.startsWith('GitHub API Error (4')) {
          await new Promise(r => setTimeout(r, 500 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  _audit(projectId, eventType, details) {
    if (this.storage && typeof this.storage.logAudit === 'function') {
      try {
        this.storage.logAudit(projectId || 'system', 'GITHUB_AUTO_PR', eventType, JSON.stringify(details));
      } catch (_) {}
    }
  }

  /**
   * Verify token authentication and repository push/pull permissions
   */
  async verifyAccess() {
    const { data: user } = await this._request('GET', '/user');
    const { data: repo } = await this._request('GET', `/repos/${this.owner}/${this.repo}`);
    return {
      authenticatedAs: user.login,
      repository: repo.full_name,
      permissions: repo.permissions || {},
      defaultBranch: repo.default_branch
    };
  }

  /**
   * Create a new branch from baseBranch (never allows targeting main as the feature branch)
   */
  async createBranch(branchName, projectId = null) {
    if (!branchName || branchName === this.baseBranch || branchName === 'main' || branchName === 'master') {
      throw new Error(`Protected branch violation: cannot use "${branchName}" as a feature branch.`);
    }

    const { data: refData } = await this._request('GET', `/repos/${this.owner}/${this.repo}/git/ref/heads/${this.baseBranch}`);
    const baseSha = refData.object.sha;

    const { data: created } = await this._request('POST', `/repos/${this.owner}/${this.repo}/git/refs`, {
      ref: `refs/heads/${branchName}`,
      sha: baseSha
    });

    this._audit(projectId, 'GITHUB_BRANCH_CREATED', { branchName, baseSha });
    return { branchName, sha: created.object.sha, ref: created.ref };
  }

  /**
   * Commit and push an agent-generated file to a feature branch
   */
  async commitFile({ branchName, filePath, content, message, projectId = null }) {
    if (!branchName || branchName === this.baseBranch || branchName === 'main') {
      throw new Error(`Protected branch violation: direct commits to "${branchName}" are blocked.`);
    }

    let existingSha = undefined;
    try {
      const { data: existing } = await this._request('GET', `/repos/${this.owner}/${this.repo}/contents/${filePath}?ref=${encodeURIComponent(branchName)}`);
      existingSha = existing?.sha;
    } catch (_) {
      // File does not exist yet on branch
    }

    const encodedContent = Buffer.from(content, 'utf8').toString('base64');
    const { data } = await this._request('PUT', `/repos/${this.owner}/${this.repo}/contents/${filePath}`, {
      message: message || `feat(agent): update ${filePath}`,
      content: encodedContent,
      branch: branchName,
      ...(existingSha ? { sha: existingSha } : {})
    });

    this._audit(projectId, 'GITHUB_COMMIT_PUSHED', { branchName, filePath, commitSha: data.commit?.sha });
    return { commitSha: data.commit?.sha, path: filePath, branchName };
  }

  /**
   * Create a Pull Request from feature branch into baseBranch
   */
  async createPullRequest({ branchName, title, body, projectId = null }) {
    if (!branchName || branchName === this.baseBranch) {
      throw new Error('Feature branch must differ from base branch.');
    }

    const { data: pr } = await this._request('POST', `/repos/${this.owner}/${this.repo}/pulls`, {
      title: title || `feat(agent): ${branchName}`,
      body: body || 'Automated Pull Request generated by Virtual Company AI Agents.\n\n**Requires human approval before merging.**',
      head: branchName,
      base: this.baseBranch
    });

    this._audit(projectId, 'GITHUB_PR_CREATED', { prNumber: pr.number, url: pr.html_url, branchName });
    return {
      prNumber: pr.number,
      url: pr.html_url,
      state: pr.state,
      head: branchName,
      base: this.baseBranch
    };
  }

  /**
   * Merge Pull Request — strictly requires explicit human approval
   */
  async mergePullRequest({ prNumber, approved = false, approvalId = null, projectId = null }) {
    if (!approved) {
      throw new Error(`Human approval required before merging PR #${prNumber}.`);
    }

    if (this.approvalManager && approvalId) {
      const record = this.storage?.getApproval?.(approvalId);
      if (!record || record.status !== 'APPROVED') {
        throw new Error(`Approval ${approvalId} is not in APPROVED state.`);
      }
    }

    const { data } = await this._request('PUT', `/repos/${this.owner}/${this.repo}/pulls/${prNumber}/merge`, {
      merge_method: 'squash'
    });

    this._audit(projectId, 'GITHUB_PR_MERGED', { prNumber, sha: data.sha, approvalId });
    return { merged: data.merged, sha: data.sha, message: data.message };
  }

  /**
   * Close PR and delete feature branch (used for cleanup)
   */
  async cleanupTestBranch({ prNumber = null, branchName }) {
    if (prNumber) {
      await this._request('PATCH', `/repos/${this.owner}/${this.repo}/pulls/${prNumber}`, { state: 'closed' });
    }
    if (branchName && branchName !== this.baseBranch && branchName !== 'main') {
      await this._request('DELETE', `/repos/${this.owner}/${this.repo}/git/refs/heads/${branchName}`);
    }
  }
}
