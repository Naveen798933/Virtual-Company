# API Contracts — AI Quality, Cybersecurity & DevOps Department

All contracts are defined and validated in [`src/contracts.js`](../src/contracts.js).

## 1. CEO Assignment Envelope (`validateAssignment`)

```json
{
  "assignmentId": "qasgn_abc1234567",
  "projectId": "proj-ecommerce-core",
  "projectName": "Nexus Cloud Store Engine",
  "tenantId": "tenant-default",
  "issuedBy": "CEO_AGENT",
  "issuedAt": "2026-12-27T00:00:00.000Z",
  "targetEnvironment": "staging",
  "artifacts": [
    { "path": "package.json", "content": "{...}" },
    { "path": "src/api.js", "content": "..." },
    { "path": "tests/api.test.js", "content": "..." }
  ],
  "requirements": [
    {
      "id": "REQ-001",
      "description": "Mobile-responsive checkout page",
      "type": "FUNCTIONAL",
      "targetPaths": ["public/index.html"],
      "apiChecks": [],
      "browserAssertions": [
        { "label": "Heading visible", "type": "visible", "selector": "h1" },
        { "label": "Has title text", "type": "textContains", "selector": "h1", "expected": "Checkout" }
      ],
      "mandatory": true
    }
  ],
  "apiChecks": [
    {
      "name": "Health endpoint",
      "url": "http://127.0.0.1:4123/healthz",
      "method": "GET",
      "expectedStatus": 200,
      "jsonKeys": ["status"]
    }
  ],
  "browserChecks": [
    {
      "url": "http://127.0.0.1:4123/",
      "assertions": [
        { "label": "Main button exists", "type": "exists", "selector": "button" }
      ]
    }
  ],
  "serverEntrypoint": "src/server.js",
  "serverPort": 3000
}
```

### Security Rules on Assignment Input
- `projectId` must match `/^[a-zA-Z0-9._-]+$/`.
- Every `artifact.path` is normalized and rejected on null bytes, absolute paths, drive letters, `..` traversal, or duplicates.
- Each artifact automatically receives `sha256` and `sizeBytes`.

## 2. Structured Bug Report (`createBugReport`)

```json
{
  "id": "bug_1a2b3c4d5e",
  "sourceAgent": "SECURITY_AUDITOR",
  "category": "EXPOSED_SECRET",
  "severity": "CRITICAL",
  "title": "AWS Access Key ID exposed in src/config.js",
  "description": "Detected potential AWS Access Key ID at line 4. Value redacted for safety.",
  "filePath": "src/config.js",
  "lineNumber": 4,
  "evidence": "Redacted match: AKI***LE (len:20)",
  "recommendation": "Move secret into environment variables / secret manager and rotate immediately.",
  "responsibleAgent": "BACKEND",
  "cwe": "CWE-798",
  "owasp": "A02:2021-Cryptographic Failures",
  "requirementIds": [],
  "blocking": true,
  "reportedAt": "2026-12-27T00:00:00.000Z"
}
```

### Enums
- **Severity**: `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`, `INFO` (`blocking: true` for `CRITICAL` and `HIGH`).
- **DeveloperRoles**: `FRONTEND`, `BACKEND`, `DATABASE`, `AUTH_ENGINEER`, `DEVOPS`, `QA`, `ARCHITECT`.
- **DefectCategory**: `SYNTAX_ERROR`, `MISSING_DEPENDENCY`, `BROKEN_API`, `XSS`, `AUTH_VULNERABILITY`, `EXPOSED_SECRET`, `INJECTION`, `PATH_TRAVERSAL`, `INSECURE_CONFIG`, `TEST_FAILURE`, `MOBILE_RESPONSIVENESS`, `FUNCTIONAL_REGRESSION`, `CODE_QUALITY`, `COVERAGE_GAP`.
- **ExecutionStatus**: `PASSED`, `FAILED`, `INCONCLUSIVE`, `NO_TESTS_EXECUTED`, `SANDBOX_UNAVAILABLE`, `QUOTA_EXHAUSTED`, `BLOCKED`, `SKIPPED`, `PAUSED`.
- **ReleaseDecision**: `READY_FOR_HUMAN_APPROVAL`, `REJECTED_DEFECTS_FOUND`, `BLOCKED_NO_TEST_EVIDENCE`, `BLOCKED_SANDBOX_UNAVAILABLE`, `PAUSED_QUOTA_EXHAUSTED`, `APPROVED_FOR_DEPLOYMENT`, `DEPLOYED`.

## 3. Evidence Report (`buildEvidenceReport`)

```json
{
  "reportVersion": "1.0.0",
  "generatedAt": "...",
  "assignmentId": "qasgn_...",
  "projectId": "proj-...",
  "decision": "READY_FOR_HUMAN_APPROVAL",
  "releaseReady": true,
  "summaryReason": "Verified with 5 executed check(s) and zero blocking defects. Ready for human deployment approval.",
  "executionEvidence": {
    "totalTestsExecuted": 5,
    "unit": { "status": "PASSED", "executed": 2, "passed": 2, "failed": 0, "isolated": true, "backendUsed": "DOCKER_ISOLATED" },
    "integration": { "status": "PASSED", "executed": 1, "passed": 1, "failed": 0 },
    "browser": { "status": "PASSED", "executedAssertions": 2, "passedAssertions": 2, "failedAssertions": 0, "browserAvailable": true, "viewports": [] }
  },
  "bugSummary": { "total": 0, "blocking": 0, "bySeverity": {}, "byResponsibleAgent": {} },
  "bugs": [],
  "requirementCoverage": {
    "totalRequirements": 1,
    "verifiedCount": 1,
    "failedCount": 0,
    "unverifiedCount": 0,
    "coveragePct": 100,
    "items": []
  },
  "repairLoop": { "outcome": "PASSED_FIRST_TRY", "iterationsUsed": 0, "maxIterations": 3, "history": [] },
  "artifactManifestSha256": "...",
  "freeTierStatus": { "paused": false, "services": {} },
  "reportDigestSha256": "..."
}
```

## 4. Human Approval Request & Consumption (`HumanApprovalGate`)

1. `devopsAgent.requestHumanDeploymentApproval({ projectId, targetEnvironment, packageResult, evidenceReport })` → returns `{ approvalId, status: 'PENDING', manifestSha256, expiresAt, ... }`.
2. `approvalGate.recordHumanDecision(approvalId, { decision: 'APPROVE', approverId: 'human:naveen', isHumanOperator: true, notes })` → returns `{ status: 'APPROVED', signature, ... }`.
3. `devopsAgent.deployExternal({ projectId, targetEnvironment, packageResult, approvalId, approvalSignature, providerService, deployFn })` → verifies HMAC-SHA256 signature, exact `manifestSha256`, TTL, single-use consumption, and free-tier quota before invoking `deployFn`.

## 5. Browser Assertions (`BrowserVerifier`)
Supported `assertion.type` values:
- `exists` (`selector`)
- `visible` (`selector`)
- `textContains` (`selector`, `expected`)
- `click` (`selector`)
- `type` (`selector`, `expected`)
