import { ExecutionStatus, ReleaseDecision, validateAssignment } from './contracts.js';
import { FreeTierGuard } from './core/freeTierGuard.js';
import { IsolatedSandbox } from './core/isolatedSandbox.js';
import { HumanApprovalGate } from './core/approvalGate.js';
import { BrowserVerifier } from './core/browserVerifier.js';
import { BoundedRepairLoop } from './core/repairLoop.js';
import { buildEvidenceReport } from './core/reportBuilder.js';
import { CodeReviewerAgent } from './agents/codeReviewerAgent.js';
import { SecurityAuditorAgent } from './agents/securityAuditorAgent.js';
import { QAAutomationAgent } from './agents/qaAutomationAgent.js';
import { DevOpsEngineerAgent } from './agents/devopsEngineerAgent.js';

/**
 * QualityDepartmentCoordinator
 * Orchestrates the 4 independent AI Quality & Security agents in sequence:
 *   1. Intake & Contract Validation (from CEO agent)
 *   2. Code Reviewer Agent (syntax in Docker sandbox, missing deps, broken APIs, quality)
 *   3. Security Auditor Agent (XSS, auth flaws, exposed secrets, injections, path traversal)
 *   4. QA & Test Automation Agent (isolated unit tests, loopback API integration, Chrome mobile/desktop)
 *   5. Bounded Automatic Repair & Retest Loop (optional developerRepairFn, capped iterations)
 *   6. Evidence-Based Requirement Coverage & Honest Report (never marks 0 tests as passing)
 *   7. DevOps Engineer Agent (hardened Dockerfile, SHA-256 manifest, secret-scrubbed ZIP, human approval request)
 */
export class QualityDepartmentCoordinator {
  constructor(options = {}) {
    this.freeTierGuard = options.freeTierGuard || new FreeTierGuard(options.freeTierOptions);
    this.sandbox = options.sandbox || new IsolatedSandbox({
      freeTierGuard: this.freeTierGuard,
      ...(options.sandboxOptions || {})
    });
    this.approvalGate = options.approvalGate || new HumanApprovalGate(options.approvalOptions);
    this.browserVerifier = options.browserVerifier || new BrowserVerifier({
      freeTierGuard: this.freeTierGuard,
      ...(options.browserOptions || {})
    });
    this.repairLoop = new BoundedRepairLoop({ maxIterations: options.maxRepairIterations ?? 3 });
    this.eventAdapter = options.eventAdapter || null;

    this.codeReviewer = options.codeReviewer || new CodeReviewerAgent({
      sandbox: this.sandbox,
      freeTierGuard: this.freeTierGuard,
      llmAdapter: options.llmAdapter || null
    });
    this.securityAuditor = options.securityAuditor || new SecurityAuditorAgent({
      freeTierGuard: this.freeTierGuard
    });
    this.qaAgent = options.qaAgent || new QAAutomationAgent({
      sandbox: this.sandbox,
      browserVerifier: this.browserVerifier,
      freeTierGuard: this.freeTierGuard
    });
    this.devopsAgent = options.devopsAgent || new DevOpsEngineerAgent({
      approvalGate: this.approvalGate,
      freeTierGuard: this.freeTierGuard
    });
  }

  _emit(eventType, payload) {
    if (this.eventAdapter && typeof this.eventAdapter.emit === 'function') {
      try { this.eventAdapter.emit(eventType, payload); } catch (_) {}
    }
  }

  /**
   * Executes the full Quality, Security & Release Preparation pipeline for a CEO assignment.
   */
  async evaluateAssignment(rawAssignment, options = {}) {
    const baseAssignment = validateAssignment(rawAssignment);
    this._emit('QUALITY_ASSIGNMENT_RECEIVED', {
      projectId: baseAssignment.projectId,
      assignmentId: baseAssignment.assignmentId,
      artifactCount: baseAssignment.artifacts.length,
      requirementCount: baseAssignment.requirements.length
    });

    const repairFn = options.developerRepairFn || null;
    let lastReview = null;
    let lastSecurity = null;
    let lastQA = null;

    const loopResult = await this.repairLoop.run({
      initialArtifacts: baseAssignment.artifacts,
      verifyFn: async (currentArtifacts, attempt) => {
        const iterationAssignment = validateAssignment({
          ...baseAssignment,
          artifacts: currentArtifacts.map(a => ({ path: a.path, content: a.content }))
        });

        this._emit('QUALITY_VERIFICATION_STARTED', {
          projectId: baseAssignment.projectId,
          assignmentId: baseAssignment.assignmentId,
          attempt
        });

        // 1. Code Review
        const review = await this.codeReviewer.review(iterationAssignment);
        lastReview = review;
        this._emit('QUALITY_AGENT_COMPLETED', { projectId: baseAssignment.projectId, agent: review.agent, status: review.status, attempt });

        if (review.status === ExecutionStatus.QUOTA_EXHAUSTED) {
          return { passed: false, status: ExecutionStatus.QUOTA_EXHAUSTED, blockingBugs: [], allBugs: review.bugs };
        }

        // 2. Security Audit (pure static, runs even if review found defects so developer receives complete bug bundle)
        const security = await this.securityAuditor.audit(iterationAssignment);
        lastSecurity = security;
        this._emit('QUALITY_AGENT_COMPLETED', { projectId: baseAssignment.projectId, agent: security.agent, status: security.status, attempt });

        if (security.status === ExecutionStatus.QUOTA_EXHAUSTED) {
          return { passed: false, status: ExecutionStatus.QUOTA_EXHAUSTED, blockingBugs: [], allBugs: [...review.bugs, ...security.bugs] };
        }

        // 3. QA & Test Automation (real sandboxed unit, integration, and mobile/desktop browser tests)
        let qa;
        if (review.status === ExecutionStatus.SANDBOX_UNAVAILABLE) {
          qa = {
            agent: 'QA_AUTOMATION',
            name: this.qaAgent.name,
            status: ExecutionStatus.SANDBOX_UNAVAILABLE,
            passed: false,
            totalExecuted: 0,
            unit: { status: ExecutionStatus.SANDBOX_UNAVAILABLE, executed: 0, passed: 0, failed: 0, isolated: false, backendUsed: 'NONE' },
            integration: { status: ExecutionStatus.SKIPPED, executed: 0, passed: 0, failed: 0, results: [] },
            browser: { status: ExecutionStatus.SKIPPED, executedAssertions: 0, passedAssertions: 0, failedAssertions: 0, viewports: [] },
            bugs: []
          };
        } else {
          qa = await this.qaAgent.run(iterationAssignment, {
            previewUrl: options.previewUrl || null,
            apiChecks: options.apiChecks || null,
            browserAssertions: options.browserAssertions || null
          });
        }
        lastQA = qa;
        this._emit('QUALITY_AGENT_COMPLETED', { projectId: baseAssignment.projectId, agent: qa.agent, status: qa.status, attempt });

        const allBugs = [...(review.bugs || []), ...(security.bugs || []), ...(qa.bugs || [])];
        const blockingBugs = allBugs.filter(b => b.blocking);

        if (qa.status === ExecutionStatus.QUOTA_EXHAUSTED) {
          return { passed: false, status: ExecutionStatus.QUOTA_EXHAUSTED, blockingBugs, allBugs };
        }
        if (review.status === ExecutionStatus.SANDBOX_UNAVAILABLE || qa.status === ExecutionStatus.SANDBOX_UNAVAILABLE) {
          return { passed: false, status: ExecutionStatus.SANDBOX_UNAVAILABLE, blockingBugs, allBugs };
        }

        const totalExecuted = qa.totalExecuted || 0;
        const passed = review.passed && security.passed && qa.passed && blockingBugs.length === 0 && totalExecuted > 0;
        const status = totalExecuted === 0
          ? ExecutionStatus.NO_TESTS_EXECUTED
          : (passed ? ExecutionStatus.PASSED : ExecutionStatus.FAILED);

        return { passed, status, blockingBugs, allBugs };
      },
      repairFn: repairFn
        ? async (bugs, artifacts, attempt) => {
            this._emit('QUALITY_REPAIR_REQUESTED', {
              projectId: baseAssignment.projectId,
              attempt,
              bugCount: bugs.length,
              responsibleAgents: [...new Set(bugs.map(b => b.responsibleAgent))]
            });
            return repairFn(bugs, artifacts, attempt, baseAssignment);
          }
        : null
    });

    const finalAssignment = validateAssignment({
      ...baseAssignment,
      artifacts: loopResult.finalArtifacts.map(a => ({ path: a.path, content: a.content }))
    });

    // Build preliminary evidence report
    let report = buildEvidenceReport({
      assignment: finalAssignment,
      codeReview: lastReview,
      securityAudit: lastSecurity,
      qaReport: lastQA,
      repairSummary: {
        outcome: loopResult.outcome,
        iterationsUsed: loopResult.iterationsUsed,
        maxIterations: loopResult.maxIterations,
        history: loopResult.history
      },
      freeTierStatus: this.freeTierGuard.getStatus()
    });

    // Prepare DevOps release package (Dockerfile, .dockerignore, SHA-256 manifest, PKZIP export)
    let packageResult = null;
    let approvalRequest = null;
    if (options.alwaysPackage === true && report.releaseReady) {
      packageResult = this.devopsAgent.preparePackage(finalAssignment, { evidenceReport: report });
      report = buildEvidenceReport({
        assignment: finalAssignment,
        codeReview: lastReview,
        securityAudit: lastSecurity,
        qaReport: lastQA,
        repairSummary: {
          outcome: loopResult.outcome,
          iterationsUsed: loopResult.iterationsUsed,
          maxIterations: loopResult.maxIterations,
          history: loopResult.history
        },
        packageResult,
        freeTierStatus: this.freeTierGuard.getStatus()
      });

      // Approval must be requested by the authenticated platform, not this module.
    }

    this._emit('QUALITY_PIPELINE_COMPLETED', {
      projectId: finalAssignment.projectId,
      assignmentId: finalAssignment.assignmentId,
      decision: report.decision,
      releaseReady: report.releaseReady,
      totalTestsExecuted: report.executionEvidence.totalTestsExecuted,
      bugCount: report.bugSummary.total
    });

    return {
      decision: report.decision,
      releaseReady: report.releaseReady,
      report,
      agents: {
        codeReviewer: lastReview,
        securityAuditor: lastSecurity,
        qaAutomation: lastQA,
        devopsEngineer: packageResult ? {
          status: packageResult.status,
          generatedFiles: packageResult.generatedFiles,
          excludedSensitiveFiles: packageResult.excludedSensitiveFiles,
          manifestSha256: packageResult.manifestSha256,
          zipBytes: packageResult.zipBytes,
          zipSha256: packageResult.zipSha256
        } : null
      },
      package: packageResult,
      approvalRequest,
      finalArtifacts: finalAssignment.artifacts
    };
  }
}
