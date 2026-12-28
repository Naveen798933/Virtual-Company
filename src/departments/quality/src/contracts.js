import crypto from 'node:crypto';

export const Severity = Object.freeze({
  CRITICAL: 'CRITICAL',
  HIGH: 'HIGH',
  MEDIUM: 'MEDIUM',
  LOW: 'LOW',
  INFO: 'INFO'
});

export const DeveloperRoles = Object.freeze({
  FRONTEND: 'FRONTEND',
  BACKEND: 'BACKEND',
  DATABASE: 'DATABASE',
  AUTH: 'AUTH_ENGINEER',
  DEVOPS: 'DEVOPS',
  QA: 'QA',
  ARCHITECT: 'ARCHITECT'
});

export const DefectCategory = Object.freeze({
  SYNTAX_ERROR: 'SYNTAX_ERROR',
  MISSING_DEPENDENCY: 'MISSING_DEPENDENCY',
  BROKEN_API: 'BROKEN_API',
  XSS: 'XSS',
  AUTH_VULNERABILITY: 'AUTH_VULNERABILITY',
  EXPOSED_SECRET: 'EXPOSED_SECRET',
  INJECTION: 'INJECTION',
  PATH_TRAVERSAL: 'PATH_TRAVERSAL',
  INSECURE_CONFIG: 'INSECURE_CONFIG',
  TEST_FAILURE: 'TEST_FAILURE',
  MOBILE_RESPONSIVENESS: 'MOBILE_RESPONSIVENESS',
  FUNCTIONAL_REGRESSION: 'FUNCTIONAL_REGRESSION',
  CODE_QUALITY: 'CODE_QUALITY',
  COVERAGE_GAP: 'COVERAGE_GAP'
});

export const ExecutionStatus = Object.freeze({
  PASSED: 'PASSED',
  FAILED: 'FAILED',
  INCONCLUSIVE: 'INCONCLUSIVE',
  NO_TESTS_EXECUTED: 'NO_TESTS_EXECUTED',
  SANDBOX_UNAVAILABLE: 'SANDBOX_UNAVAILABLE',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  BLOCKED: 'BLOCKED',
  SKIPPED: 'SKIPPED',
  PAUSED: 'PAUSED'
});

export const ReleaseDecision = Object.freeze({
  READY_FOR_HUMAN_APPROVAL: 'READY_FOR_HUMAN_APPROVAL',
  REJECTED_DEFECTS_FOUND: 'REJECTED_DEFECTS_FOUND',
  BLOCKED_NO_TEST_EVIDENCE: 'BLOCKED_NO_TEST_EVIDENCE',
  BLOCKED_SANDBOX_UNAVAILABLE: 'BLOCKED_SANDBOX_UNAVAILABLE',
  PAUSED_QUOTA_EXHAUSTED: 'PAUSED_QUOTA_EXHAUSTED',
  APPROVED_FOR_DEPLOYMENT: 'APPROVED_FOR_DEPLOYMENT',
  DEPLOYED: 'DEPLOYED'
});

export function redactSecret(text) {
  if (!text || typeof text !== 'string') return '';
  if (text.length <= 8) return '***REDACTED***';
  return `${text.slice(0, 3)}***${text.slice(-2)} (len:${text.length})`;
}

export function normalizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Artifact path must be a non-empty string');
  }
  if (rawPath.includes('\0') || rawPath.includes('%00')) {
    throw new Error(`Artifact path contains null byte: ${rawPath}`);
  }
  let cleaned = rawPath.replace(/\\/g, '/').trim();
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`Absolute artifact paths are forbidden: ${rawPath}`);
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some(p => p === '..' || p === '.')) {
    throw new Error(`Path traversal detected in artifact path: ${rawPath}`);
  }
  return parts.join('/');
}

/**
 * Validates and normalizes an incoming CEO assignment envelope.
 */
export function validateAssignment(assignment) {
  if (!assignment || typeof assignment !== 'object') {
    throw new Error('Assignment must be an object');
  }
  const projectId = String(assignment.projectId || '').trim();
  if (!projectId || ['.', '..'].includes(projectId) || projectId.length > 120 || !/^[a-zA-Z0-9._-]+$/.test(projectId)) {
    throw new Error('Valid projectId (alphanumeric, ., _, -) is required');
  }
  if (!Array.isArray(assignment.artifacts)) {
    throw new Error('Assignment must include an artifacts array');
  }

  if (assignment.artifacts.length > 250) throw new Error("Artifact count limit exceeded");
  let totalBytes = 0;
  const seen = new Set();
  const artifacts = assignment.artifacts.map((art, idx) => {
    if (!art || typeof art !== 'object') {
      throw new Error(`Artifact at index ${idx} must be an object`);
    }
    const relPath = normalizeRelativePath(art.path);
    if (seen.has(relPath)) {
      throw new Error(`Duplicate artifact path: ${relPath}`);
    }
    seen.add(relPath);
    const content = Buffer.isBuffer(art.content)
      ? art.content.toString('utf8')
      : String(art.content ?? '');
    totalBytes += Buffer.byteLength(content);
    if (Buffer.byteLength(content) > 400000 || totalBytes > 2000000) throw new Error("Artifact byte limit exceeded");
    return {
      path: relPath,
      content,
      sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
      sizeBytes: Buffer.byteLength(content, 'utf8')
    };
  });

  const requirements = Array.isArray(assignment.requirements)
    ? assignment.requirements.map((r, i) => {
        if (typeof r === 'string') {
          return { id: `REQ-${i + 1}`, description: r, targetPaths: [], browserAssertions: [] };
        }
        return {
          id: String(r.id || `REQ-${i + 1}`),
          description: String(r.description || r.title || ''),
          type: r.type || 'FUNCTIONAL',
          targetPaths: Array.isArray(r.targetPaths) ? r.targetPaths : [],
          apiChecks: Array.isArray(r.apiChecks) ? r.apiChecks : [],
          browserAssertions: Array.isArray(r.browserAssertions) ? r.browserAssertions : [],
          mandatory: r.mandatory !== false
        };
      })
    : [];

  return {
    assignmentId: assignment.assignmentId || `qasgn_${crypto.randomUUID().slice(0, 10)}`,
    projectId,
    projectName: String(assignment.projectName || projectId),
    tenantId: String(assignment.tenantId || 'tenant-default'),
    issuedBy: String(assignment.issuedBy || 'CEO_AGENT'),
    issuedAt: assignment.issuedAt || new Date().toISOString(),
    targetEnvironment: String(assignment.targetEnvironment || 'staging'),
    artifacts,
    requirements,
    apiChecks: Array.isArray(assignment.apiChecks) ? assignment.apiChecks : [],
    browserChecks: Array.isArray(assignment.browserChecks) ? assignment.browserChecks : [],
    serverEntrypoint: assignment.serverEntrypoint ? normalizeRelativePath(assignment.serverEntrypoint) : null,
    serverPort: Number.isInteger(assignment.serverPort) ? assignment.serverPort : null,
    metadata: assignment.metadata && typeof assignment.metadata === 'object' ? { ...assignment.metadata } : {}
  };
}

/**
 * Constructs a standardized, actionable bug report routed to the responsible developer agent.
 */
export function createBugReport({
  sourceAgent,
  category,
  severity = Severity.MEDIUM,
  title,
  description,
  filePath = null,
  lineNumber = null,
  evidence = null,
  recommendation,
  responsibleAgent = null,
  cwe = null,
  owasp = null,
  requirementIds = []
}) {
  const inferredOwner = responsibleAgent || inferResponsibleAgent(category, filePath);
  return {
    id: `bug_${crypto.randomUUID().slice(0, 10)}`,
    sourceAgent,
    category,
    severity,
    title: String(title || 'Defect detected'),
    description: String(description || ''),
    filePath,
    lineNumber: Number.isInteger(lineNumber) ? lineNumber : null,
    evidence: evidence ? String(evidence).slice(0, 600) : null,
    recommendation: String(recommendation || 'Investigate and fix the reported defect, then re-run verification.'),
    responsibleAgent: inferredOwner,
    cwe: cwe || null,
    owasp: owasp || null,
    requirementIds: Array.isArray(requirementIds) ? requirementIds : [],
    blocking: severity === Severity.CRITICAL || severity === Severity.HIGH,
    reportedAt: new Date().toISOString()
  };
}

export function inferResponsibleAgent(category, filePath = '') {
  const lower = String(filePath || '').toLowerCase();
  if (category === DefectCategory.MOBILE_RESPONSIVENESS || category === DefectCategory.XSS) {
    return DeveloperRoles.FRONTEND;
  }
  if (category === DefectCategory.AUTH_VULNERABILITY) {
    return DeveloperRoles.AUTH;
  }
  if (category === DefectCategory.EXPOSED_SECRET || category === DefectCategory.INSECURE_CONFIG) {
    return lower.includes('docker') || lower.includes('.yml') || lower.includes('ci')
      ? DeveloperRoles.DEVOPS
      : DeveloperRoles.BACKEND;
  }
  if (lower.includes('public/') || lower.endsWith('.html') || lower.endsWith('.css') || lower.endsWith('.jsx') || lower.endsWith('.tsx')) {
    return DeveloperRoles.FRONTEND;
  }
  if (lower.includes('test') || category === DefectCategory.TEST_FAILURE) {
    return DeveloperRoles.QA;
  }
  if (lower.includes('docker') || lower.includes('deploy') || lower.includes('yaml')) {
    return DeveloperRoles.DEVOPS;
  }
  if (lower.includes('migration') || lower.includes('schema') || lower.includes('.sql') || lower.includes('db')) {
    return DeveloperRoles.DATABASE;
  }
  return DeveloperRoles.BACKEND;
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function isBlockingSeverity(sev) {
  return sev === Severity.CRITICAL || sev === Severity.HIGH;
}
