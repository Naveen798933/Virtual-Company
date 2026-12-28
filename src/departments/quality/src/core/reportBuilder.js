import { ExecutionStatus, ReleaseDecision, sha256Hex } from '../contracts.js';

/**
 * ReportBuilder
 * Generates evidence-based requirement coverage & honest quality attestation reports.
 * STRICT INVARIANT: Zero executed tests NEVER produces a PASSED verdict.
 */
export function buildRequirementCoverage(requirements = [], { artifacts = [], unitResult = null, integrationResult = null, browserResult = null, allBugs = [] }) {
  const artifactPaths = new Set(artifacts.map(a => a.path));
  const items = [];

  for (const req of requirements) {
    const evidence = [];
    const targetPaths = req.targetPaths || [];
    const existingTargets = targetPaths.filter(p => artifactPaths.has(p));
    const missingTargets = targetPaths.filter(p => !artifactPaths.has(p));

    if (existingTargets.length > 0) {
      evidence.push({ type: 'ARTIFACT_PRESENT', files: existingTargets });
    }
    if (missingTargets.length > 0) {
      evidence.push({ type: 'ARTIFACT_MISSING', files: missingTargets });
    }

    const relatedBugs = allBugs.filter(b =>
      (b.requirementIds || []).includes(req.id) ||
      (b.filePath && targetPaths.includes(b.filePath))
    );

    // Only explicit requirement-linked evidence from an isolated runner counts.
    const matched = result => result?.isolated === true && result.status === ExecutionStatus.PASSED &&
      (result.requirementEvidence || []).some(e => e.requirementId === req.id && e.passed === true);
    const hasUnitEvidence = unitResult?.executed > 0 && matched(unitResult);
    const hasIntEvidence = integrationResult?.executed > 0 && matched(integrationResult);
    const hasBrowserEvidence = browserResult?.executedAssertions > 0 && browserResult.browserRuntimeVerified === true && matched(browserResult);
    if (hasUnitEvidence) evidence.push({ type: 'UNIT_TESTS_PASSED', requirementId: req.id });
    if (hasIntEvidence) evidence.push({ type: 'INTEGRATION_TESTS_PASSED', requirementId: req.id });
    if (hasBrowserEvidence) evidence.push({ type: 'BROWSER_CHECKS_PASSED', requirementId: req.id });

    let status = 'UNVERIFIED';
    if (relatedBugs.some(b => b.blocking)) {
      status = 'FAILED';
    } else if (missingTargets.length > 0) {
      status = 'MISSING_ARTIFACT';
    } else if (hasUnitEvidence || hasIntEvidence || hasBrowserEvidence) {
      status = 'VERIFIED';
    } else if (existingTargets.length > 0) {
      status = 'IMPLEMENTED_NOT_TESTED';
    }

    items.push({
      id: req.id,
      description: req.description,
      type: req.type || 'FUNCTIONAL',
      mandatory: req.mandatory !== false,
      status,
      blockingDefectCount: relatedBugs.filter(b => b.blocking).length,
      evidence
    });
  }

  const total = items.length;
  const verified = items.filter(i => i.status === 'VERIFIED').length;
  const failed = items.filter(i => i.status === 'FAILED' || i.status === 'MISSING_ARTIFACT').length;
  const unverified = total - verified - failed;

  return {
    totalRequirements: total,
    verifiedCount: verified,
    failedCount: failed,
    unverifiedCount: unverified,
    coveragePct: total === 0 ? null : Number(((verified / total) * 100).toFixed(1)),
    items
  };
}

export function buildEvidenceReport({
  assignment,
  codeReview,
  securityAudit,
  qaReport,
  repairSummary,
  packageResult = null,
  freeTierStatus = null
}) {
  const allBugs = [
    ...(codeReview?.bugs || []),
    ...(securityAudit?.bugs || []),
    ...(qaReport?.bugs || [])
  ];
  const blockingBugs = allBugs.filter(b => b.blocking);

  const unitExecuted = qaReport?.unit?.executed || 0;
  const integrationExecuted = qaReport?.integration?.executed || 0;
  const browserExecuted = qaReport?.browser?.executedAssertions || 0;
  const totalTestsExecuted = unitExecuted + integrationExecuted + browserExecuted;

  const sandboxBlocked =
    codeReview?.status === ExecutionStatus.SANDBOX_UNAVAILABLE ||
    qaReport?.unit?.status === ExecutionStatus.SANDBOX_UNAVAILABLE;

  const quotaPaused =
    Boolean(freeTierStatus?.paused) ||
    qaReport?.status === ExecutionStatus.QUOTA_EXHAUSTED ||
    codeReview?.status === ExecutionStatus.QUOTA_EXHAUSTED ||
    securityAudit?.status === ExecutionStatus.QUOTA_EXHAUSTED;

  const coverage = buildRequirementCoverage(assignment.requirements, {
    artifacts: assignment.artifacts,
    unitResult: qaReport?.unit,
    integrationResult: qaReport?.integration,
    browserResult: qaReport?.browser,
    allBugs
  });

  // Ironclad honesty rule: ZERO executed tests CANNOT produce PASSED / READY verdict!
  let decision;
  let releaseReady = false;
  let summaryReason;

  if (quotaPaused) {
    decision = ReleaseDecision.PAUSED_QUOTA_EXHAUSTED;
    summaryReason = `Paused: free-tier quota exhausted (${freeTierStatus?.pausedService || 'unknown'}).`;
  } else if (sandboxBlocked) {
    decision = ReleaseDecision.BLOCKED_SANDBOX_UNAVAILABLE;
    summaryReason = 'Blocked: isolated sandbox is unavailable; untrusted code was NOT executed on host.';
  } else if (blockingBugs.length > 0) {
    decision = ReleaseDecision.REJECTED_DEFECTS_FOUND;
    summaryReason = `Rejected: ${blockingBugs.length} blocking defect(s) found across review, security, or QA.`;
  } else if (totalTestsExecuted === 0 || unitExecuted === 0 || qaReport?.unit?.isolated !== true ||
    qaReport?.unit?.exitCode !== 0 || coverage.items.some(i => i.mandatory && i.status !== 'VERIFIED') ||
    (assignment.artifacts.some(a => /\.html$/i.test(a.path)) &&
      !(qaReport?.browser?.isolated === true && qaReport?.browser?.browserRuntimeVerified === true &&
        qaReport?.browser?.status === ExecutionStatus.PASSED && browserExecuted > 0))) {
    decision = ReleaseDecision.BLOCKED_NO_TEST_EVIDENCE;
    summaryReason = 'Blocked: required isolated execution or requirement-specific evidence is missing.';
  } else if (qaReport?.passed !== true || codeReview?.passed !== true || securityAudit?.passed !== true) {
    decision = ReleaseDecision.REJECTED_DEFECTS_FOUND;
    summaryReason = 'Rejected: one or more quality/security/QA gates did not pass.';
  } else {
    decision = ReleaseDecision.READY_FOR_HUMAN_APPROVAL;
    releaseReady = true;
    summaryReason = `Verified with ${totalTestsExecuted} executed check(s) and zero blocking defects. Ready for human deployment approval.`;
  }

  const reportCore = {
    reportVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    assignmentId: assignment.assignmentId,
    projectId: assignment.projectId,
    projectName: assignment.projectName,
    decision,
    releaseReady,
    summaryReason,
    executionEvidence: {
      totalTestsExecuted,
      unit: {
        status: qaReport?.unit?.status || ExecutionStatus.NO_TESTS_EXECUTED,
        executed: unitExecuted,
        passed: qaReport?.unit?.passed || 0,
        failed: qaReport?.unit?.failed || 0,
        isolated: Boolean(qaReport?.unit?.isolated),
        backendUsed: qaReport?.unit?.backendUsed || 'NONE'
      },
      integration: {
        status: qaReport?.integration?.status || ExecutionStatus.NO_TESTS_EXECUTED,
        executed: integrationExecuted,
        passed: qaReport?.integration?.passed || 0,
        failed: qaReport?.integration?.failed || 0
      },
      browser: {
        status: qaReport?.browser?.status || ExecutionStatus.NO_TESTS_EXECUTED,
        executedAssertions: browserExecuted,
        passedAssertions: qaReport?.browser?.passedAssertions || 0,
        failedAssertions: qaReport?.browser?.failedAssertions || 0,
        browserAvailable: Boolean(qaReport?.browser?.browserAvailable),
        viewports: qaReport?.browser?.viewports || []
      }
    },
    bugSummary: {
      total: allBugs.length,
      blocking: blockingBugs.length,
      bySeverity: countBy(allBugs, 'severity'),
      byResponsibleAgent: countBy(allBugs, 'responsibleAgent')
    },
    bugs: allBugs,
    requirementCoverage: coverage,
    repairLoop: repairSummary || null,
    artifactManifestSha256: packageResult?.manifestSha256 || null,
    freeTierStatus
  };

  return {
    ...reportCore,
    reportDigestSha256: sha256Hex(JSON.stringify(reportCore))
  };
}

function countBy(arr, key) {
  const counts = {};
  for (const item of arr) {
    const val = item[key] || 'UNKNOWN';
    counts[val] = (counts[val] || 0) + 1;
  }
  return counts;
}
