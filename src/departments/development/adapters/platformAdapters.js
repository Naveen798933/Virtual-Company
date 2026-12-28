// Optional bridges to existing platform services. Nothing here edits those modules.
import { DepartmentError } from '../core/errors.js';

export function platformHooks({ eventBus, budgetManager, checkpoint = async()=>{}, estimatedTokensPerCall = 32768 } = {}) {
  return {
    onEvent: e => eventBus?.publish('DEV_DEPARTMENT', { projectId: e.projectId, tenantId: e.tenantId, agentRole: e.agent?.toUpperCase(), phase: e.event, message: e.message, fromRole:e.fromRole,toRole:e.toRole,runId: e.runId }),
    beforeCall: async ({ run }) => {
      await checkpoint();
      if (budgetManager && !(await budgetManager.canAfford(run.projectId, estimatedTokensPerCall))) throw new DepartmentError('BUDGET_EXHAUSTED', 'Project token budget exhausted');
    },
    afterCall: async ({ run, task, response }) => {
      if (response.tokensUsed) await budgetManager?.recordUsage(run.projectId, { agentRole: task.agent.toUpperCase(), tokens: response.tokensUsed, purpose: 'Development department: ' + task.mode });
    }
  };
}

/** Writes artifacts into the existing sandbox workspace so the existing QA can test them. */
export function writeToSandbox(sandbox, projectId, files) {
  for (const [path, content] of Object.entries(files)) sandbox.writeFileSafely(projectId, path, content);
  return Object.keys(files);
}
