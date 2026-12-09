import { telemetry } from '../observability/telemetry.js';

export class BudgetExceededError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'BudgetExceededError';
    this.details = details;
  }
}

export class BudgetManager {
  /**
   * @param {import('../storage/db.js').StorageEngine} storage
   * @param {Object} options
   */
  constructor(storage, options = {}) {
    this.storage = storage;
    this.costPer1kTokens = options.costPer1kTokens || 0.002; // Standard LLM blended rate ($0.002 per 1k)
    this.usageMeter = options.usageMeter || null;
  }

  /**
   * Compute USD cost from token quantity
   */
  tokensToUsd(tokens) {
    return Number(((tokens / 1000) * this.costPer1kTokens).toFixed(4));
  }

  /**
   * Compute token equivalent from USD
   */
  usdToTokens(usd) {
    return Math.floor((usd / this.costPer1kTokens) * 1000);
  }

  _buildExceededError(project, projectId, taskId, tokens) {
    const remaining = project.budget_tokens - project.spent_tokens;
    return new BudgetExceededError(
      `Budget exceeded for project ${projectId}. Remaining: ${remaining} tokens, requested: ${tokens} tokens.`,
      {
        projectId,
        taskId,
        budgetTokens: project.budget_tokens,
        spentTokens: project.spent_tokens,
        requestedTokens: tokens,
        shortfall: (project.spent_tokens + tokens) - project.budget_tokens
      }
    );
  }

  _buildUsageResult(project, updatedProject, projectId, tokens) {
    const projectedSpent = updatedProject ? updatedProject.spent_tokens : project.spent_tokens + tokens;
    return {
      projectId,
      tokensUsed: tokens,
      totalSpent: projectedSpent,
      remainingTokens: project.budget_tokens - projectedSpent,
      usdSpent: this.tokensToUsd(projectedSpent)
    };
  }

  _buildBudgetSummary(project, projectId) {
    const spent = project.spent_tokens;
    const total = project.budget_tokens;
    const remaining = Math.max(0, total - spent);
    const percentUsed = total > 0 ? Math.min(100, Math.round((spent / total) * 100)) : 100;

    return {
      projectId,
      name: project.name,
      status: project.status,
      budgetTokens: total,
      spentTokens: spent,
      remainingTokens: remaining,
      percentUsed,
      budgetUsd: project.budget_usd,
      spentUsd: this.tokensToUsd(spent),
      isExceeded: spent >= total || project.status === 'BUDGET_EXCEEDED'
    };
  }

  _emitTelemetryAndUsage(project, projectId, taskId, agentRole, tokens, purpose) {
    telemetry.recordLlmGeneration({
      tenantId: project.tenant_id || 'tenant-default',
      model: agentRole,
      totalTokens: tokens
    });

    if (this.usageMeter) {
      this.usageMeter.recordUsage({
        tenantId: project.tenant_id || 'tenant-default',
        projectId,
        eventType: 'LLM_TOKENS',
        quantity: tokens,
        unit: 'TOKENS',
        metadata: { agentRole, taskId, purpose }
      }).catch(() => {});
    } else if (this.storage.recordUsageEvent) {
      try {
        const res = this.storage.recordUsageEvent({
          tenantId: project.tenant_id || 'tenant-default',
          projectId,
          eventType: 'LLM_TOKENS',
          quantity: tokens,
          unit: 'TOKENS',
          metadata: { agentRole, taskId, purpose }
        });
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch (_) {}
    }
  }

  /**
   * Checks if the project has enough remaining tokens for an estimated cost
   */
  canAfford(projectId, estimatedTokens) {
    if (this.storage.isPostgres) {
      return this._canAffordAsync(projectId, estimatedTokens);
    }
    const project = this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }
    return (project.budget_tokens - project.spent_tokens) >= estimatedTokens;
  }

  async _canAffordAsync(projectId, estimatedTokens) {
    const project = await this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }
    return (project.budget_tokens - project.spent_tokens) >= estimatedTokens;
  }

  /**
   * Record token consumption for a project and task.
   * Throws BudgetExceededError if the request breaches the allocated budget.
   */
  recordUsage(projectId, { taskId = null, agentRole = 'SYSTEM', tokens = 0, purpose = 'Agent inference' }) {
    if (tokens < 0) {
      throw new Error('Tokens used must be a positive integer');
    }
    if (this.storage.isPostgres) {
      return this._recordUsageAsync(projectId, { taskId, agentRole, tokens, purpose });
    }

    const project = this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const remaining = project.budget_tokens - project.spent_tokens;
    const deducted = this.storage.deductTokensAtomically(projectId, tokens);

    if (!deducted) {
      this.storage.updateProject(projectId, { status: 'BUDGET_EXCEEDED' });
      this.storage.logAuditEvent(
        projectId,
        agentRole,
        'BUDGET_HALT',
        `Attempted to use ${tokens} tokens with only ${remaining} remaining. Total budget: ${project.budget_tokens}. Hard-stop triggered.`,
        project.tenant_id || 'tenant-default'
      );
      throw this._buildExceededError(project, projectId, taskId, tokens);
    }

    const updatedProject = this.storage.getProject(projectId);
    const projectedSpent = updatedProject.spent_tokens;

    if (taskId) {
      const task = this.storage.getTask(taskId);
      if (task) {
        this.storage.updateTask(taskId, { tokens_used: task.tokens_used + tokens });
      }
    }

    this.storage.logAuditEvent(
      projectId,
      agentRole,
      'TOKEN_USAGE',
      `Consumed ${tokens} tokens for "${purpose}". Progress: ${projectedSpent}/${project.budget_tokens} (${Math.round((projectedSpent / project.budget_tokens) * 100)}%)`,
      project.tenant_id || 'tenant-default'
    );

    this._emitTelemetryAndUsage(project, projectId, taskId, agentRole, tokens, purpose);
    return this._buildUsageResult(project, updatedProject, projectId, tokens);
  }

  async _recordUsageAsync(projectId, { taskId = null, agentRole = 'SYSTEM', tokens = 0, purpose = 'Agent inference' }) {
    const project = await this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const tenantId = project.tenant_id || 'tenant-default';
    const remaining = project.budget_tokens - project.spent_tokens;
    const deducted = await this.storage.deductTokensAtomically(projectId, tokens, tenantId);

    if (!deducted) {
      await this.storage.updateProject(projectId, { status: 'BUDGET_EXCEEDED' }, tenantId);
      await this.storage.logAuditEvent(
        projectId,
        agentRole,
        'BUDGET_HALT',
        `Attempted to use ${tokens} tokens with only ${remaining} remaining. Total budget: ${project.budget_tokens}. Hard-stop triggered.`,
        tenantId
      );
      throw this._buildExceededError(project, projectId, taskId, tokens);
    }

    const updatedProject = await this.storage.getProject(projectId, tenantId);
    const projectedSpent = updatedProject ? updatedProject.spent_tokens : project.spent_tokens + tokens;

    if (taskId) {
      const task = await this.storage.getTask(taskId, tenantId);
      if (task) {
        await this.storage.updateTask(taskId, { tokens_used: task.tokens_used + tokens }, tenantId);
      }
    }

    await this.storage.logAuditEvent(
      projectId,
      agentRole,
      'TOKEN_USAGE',
      `Consumed ${tokens} tokens for "${purpose}". Progress: ${projectedSpent}/${project.budget_tokens} (${Math.round((projectedSpent / project.budget_tokens) * 100)}%)`,
      tenantId
    );

    this._emitTelemetryAndUsage(project, projectId, taskId, agentRole, tokens, purpose);
    return this._buildUsageResult(project, updatedProject, projectId, tokens);
  }

  /**
   * Retrieve budget summary for reporting and dashboard
   */
  getBudgetSummary(projectId) {
    if (this.storage.isPostgres) {
      return this._getBudgetSummaryAsync(projectId);
    }
    const project = this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }
    return this._buildBudgetSummary(project, projectId);
  }

  async _getBudgetSummaryAsync(projectId) {
    const project = await this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }
    return this._buildBudgetSummary(project, projectId);
  }

  /**
   * Safe budget increase (Must be authorized or called via ApprovalManager)
   */
  applyApprovedBudgetIncrease(projectId, additionalTokens, authorizedBy = 'OPERATOR') {
    if (this.storage.isPostgres) {
      return this._applyApprovedBudgetIncreaseAsync(projectId, additionalTokens, authorizedBy);
    }
    const project = this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const newBudgetTokens = project.budget_tokens + additionalTokens;
    const newBudgetUsd = project.budget_usd + this.tokensToUsd(additionalTokens);
    const newStatus = project.status === 'BUDGET_EXCEEDED' ? 'IN_PROGRESS' : project.status;

    this.storage.updateProject(projectId, {
      budget_tokens: newBudgetTokens,
      budget_usd: newBudgetUsd,
      status: newStatus
    });

    this.storage.logAuditEvent(
      projectId,
      'FINANCE',
      'BUDGET_INCREASED',
      `Budget increased by ${additionalTokens} tokens ($${this.tokensToUsd(additionalTokens)}) by ${authorizedBy}. New total: ${newBudgetTokens} tokens.`,
      project.tenant_id || 'tenant-default'
    );

    return this.getBudgetSummary(projectId);
  }

  async _applyApprovedBudgetIncreaseAsync(projectId, additionalTokens, authorizedBy = 'OPERATOR') {
    const project = await this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const tenantId = project.tenant_id || 'tenant-default';
    const newBudgetTokens = project.budget_tokens + additionalTokens;
    const newBudgetUsd = project.budget_usd + this.tokensToUsd(additionalTokens);
    const newStatus = project.status === 'BUDGET_EXCEEDED' ? 'IN_PROGRESS' : project.status;

    await this.storage.updateProject(projectId, {
      budget_tokens: newBudgetTokens,
      budget_usd: newBudgetUsd,
      status: newStatus
    }, tenantId);

    await this.storage.logAuditEvent(
      projectId,
      'FINANCE',
      'BUDGET_INCREASED',
      `Budget increased by ${additionalTokens} tokens ($${this.tokensToUsd(additionalTokens)}) by ${authorizedBy}. New total: ${newBudgetTokens} tokens.`,
      tenantId
    );

    return this._getBudgetSummaryAsync(projectId);
  }
}
