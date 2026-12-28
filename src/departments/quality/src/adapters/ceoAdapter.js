import fs from 'node:fs';
import path from 'node:path';
import { normalizeRelativePath } from '../contracts.js';

/**
 * CEOAdapter
 * Non-invasive integration adapter between Synapse's existing CEO / Orchestrator
 * and the independent AI Quality & Security Department.
 * Does NOT modify any existing CEO, auth, or development modules.
 */
export class CEOAdapter {
  /**
   * @param {import('../departmentCoordinator.js').QualityDepartmentCoordinator} coordinator
   * @param {Object} [options]
   * @param {Function} [options.onVerdict] Optional callback(ceoVerdict) pushed back to CEO agent
   */
  constructor(coordinator, options = {}) {
    if (!coordinator) throw new Error('CEOAdapter requires a QualityDepartmentCoordinator instance');
    this.coordinator = coordinator;
    this.onVerdict = options.onVerdict || null;
  }

  /**
   * Converts a Synapse project directory (e.g., data/workspaces/<projectId>) into
   * a validated assignment payload for the Quality Department without touching the workspace.
   */
  buildAssignmentFromWorkspace({ projectId, projectName, workspaceDir, requirements = [], targetEnvironment = 'staging', issuedBy = 'CEO_AGENT', apiChecks = [], browserChecks = [] }) {
    const absRoot = path.resolve(workspaceDir);
    const artifacts = [];

    const walk = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'tmp' || entry.name === 'logs') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const rel = normalizeRelativePath(path.relative(absRoot, full));
          artifacts.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
        }
      }
    };
    if (fs.existsSync(absRoot)) walk(absRoot);

    return {
      projectId,
      projectName: projectName || projectId,
      issuedBy,
      targetEnvironment,
      artifacts,
      requirements,
      apiChecks,
      browserChecks
    };
  }

  /**
   * Accepts a CEO assignment (direct artifacts or workspaceDir), runs the Quality Department,
   * and returns a structured CEO-ready verdict + bug reports grouped by developer agent.
   */
  async submitAssignment(assignmentOrOptions, runOptions = {}) {
    const assignment = assignmentOrOptions.workspaceDir && !assignmentOrOptions.artifacts
      ? this.buildAssignmentFromWorkspace(assignmentOrOptions)
      : assignmentOrOptions;

    const result = await this.coordinator.evaluateAssignment(assignment, runOptions);

    // Group structured bug reports by responsible developer agent for clean CEO dispatch
    const bugsByDeveloper = {};
    for (const bug of result.report.bugs || []) {
      const owner = bug.responsibleAgent || 'BACKEND';
      if (!bugsByDeveloper[owner]) bugsByDeveloper[owner] = [];
      bugsByDeveloper[owner].push(bug);
    }

    const ceoVerdict = {
      assignmentId: result.report.assignmentId,
      projectId: result.report.projectId,
      decision: result.decision,
      releaseReady: result.releaseReady,
      summaryReason: result.report.summaryReason,
      totalTestsExecuted: result.report.executionEvidence.totalTestsExecuted,
      requirementCoveragePct: result.report.requirementCoverage.coveragePct,
      bugsByDeveloper,
      approvalRequest: result.approvalRequest,
      reportDigestSha256: result.report.reportDigestSha256,
      zipSha256: result.package?.zipSha256 || null
    };

    if (typeof this.onVerdict === 'function') {
      await this.onVerdict(ceoVerdict, result);
    }

    return { ceoVerdict, fullResult: result };
  }
}
