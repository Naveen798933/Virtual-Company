import { ExecutionStatus } from '../contracts.js';

/**
 * BoundedRepairLoop
 * Runs an initial verification pass and, if blocking defects remain and a developer
 * repair callback is provided, executes a bounded repair → retest cycle.
 * Guarantees termination (never infinite), propagates quota pauses and sandbox failures immediately.
 */
export class BoundedRepairLoop {
  /**
   * @param {Object} [options]
   * @param {number} [options.maxIterations=3] Maximum repair attempts after initial evaluation
   */
  constructor(options = {}) {
    this.maxIterations = Math.max(0, Math.min(10, options.maxIterations ?? 3));
  }

  /**
   * @param {Object} params
   * @param {Array} params.initialArtifacts
   * @param {Function} params.verifyFn async (artifacts, attempt) => { passed, blockingBugs, allBugs, status, report }
   * @param {Function|null} params.repairFn async (bugs, artifacts, attempt) => updatedArtifacts | { artifacts, notes }
   */
  async run({ initialArtifacts, verifyFn, repairFn = null }) {
    let currentArtifacts = initialArtifacts;
    const history = [];

    // Initial verification pass (attempt 0)
    let currentResult = await verifyFn(currentArtifacts, 0);
    history.push({
      attempt: 0,
      phase: 'INITIAL_VERIFICATION',
      status: currentResult.status,
      passed: currentResult.passed,
      blockingBugCount: currentResult.blockingBugs.length,
      totalBugCount: currentResult.allBugs.length,
      repairNotes: null
    });

    const isNonRetryable = (status) =>
      status === ExecutionStatus.SANDBOX_UNAVAILABLE ||
      status === ExecutionStatus.QUOTA_EXHAUSTED ||
      status === ExecutionStatus.PAUSED;

    if (currentResult.passed || isNonRetryable(currentResult.status) || !repairFn || this.maxIterations === 0) {
      return {
        outcome: currentResult.passed
          ? 'PASSED_FIRST_TRY'
          : (isNonRetryable(currentResult.status) ? currentResult.status : 'DEFECTS_REMAIN'),
        iterationsUsed: 0,
        maxIterations: this.maxIterations,
        finalArtifacts: currentArtifacts,
        finalResult: currentResult,
        history
      };
    }

    let iterationsUsed = 0;
    for (let attempt = 1; attempt <= this.maxIterations; attempt++) {
      iterationsUsed = attempt;
      const bugsToFix = currentResult.blockingBugs.length > 0
        ? currentResult.blockingBugs
        : currentResult.allBugs;

      let repairOutput;
      try {
        repairOutput = await repairFn(bugsToFix, currentArtifacts, attempt);
      } catch (err) {
        history.push({
          attempt,
          phase: 'REPAIR_ERROR',
          status: ExecutionStatus.FAILED,
          passed: false,
          blockingBugCount: currentResult.blockingBugs.length,
          totalBugCount: currentResult.allBugs.length,
          repairNotes: `Repair callback error: ${err.message}`
        });
        return {
          outcome: 'ESCALATED_REPAIR_FAILED',
          iterationsUsed,
          maxIterations: this.maxIterations,
          finalArtifacts: currentArtifacts,
          finalResult: currentResult,
          history
        };
      }

      const nextArtifacts = Array.isArray(repairOutput) ? repairOutput : (repairOutput?.artifacts || null);
      const repairNotes = (!Array.isArray(repairOutput) && repairOutput?.notes) ? repairOutput.notes : `Applied repair attempt #${attempt}`;

      if (!Array.isArray(nextArtifacts) || nextArtifacts.length === 0) {
        history.push({
          attempt,
          phase: 'REPAIR_NO_PATCH',
          status: ExecutionStatus.FAILED,
          passed: false,
          blockingBugCount: currentResult.blockingBugs.length,
          totalBugCount: currentResult.allBugs.length,
          repairNotes: 'Developer agent returned no updated artifacts.'
        });
        break;
      }

      currentArtifacts = nextArtifacts;
      currentResult = await verifyFn(currentArtifacts, attempt);

      history.push({
        attempt,
        phase: 'RETEST',
        status: currentResult.status,
        passed: currentResult.passed,
        blockingBugCount: currentResult.blockingBugs.length,
        totalBugCount: currentResult.allBugs.length,
        repairNotes
      });

      if (currentResult.passed) {
        return {
          outcome: 'FIXED_AND_VERIFIED',
          iterationsUsed,
          maxIterations: this.maxIterations,
          finalArtifacts: currentArtifacts,
          finalResult: currentResult,
          history
        };
      }
      if (isNonRetryable(currentResult.status)) {
        return {
          outcome: currentResult.status,
          iterationsUsed,
          maxIterations: this.maxIterations,
          finalArtifacts: currentArtifacts,
          finalResult: currentResult,
          history
        };
      }
    }

    return {
      outcome: 'ESCALATED_MAX_ITERATIONS',
      iterationsUsed,
      maxIterations: this.maxIterations,
      finalArtifacts: currentArtifacts,
      finalResult: currentResult,
      history
    };
  }
}
