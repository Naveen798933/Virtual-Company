import http from 'node:http';
import https from 'node:https';
import {
  DefectCategory,
  DeveloperRoles,
  ExecutionStatus,
  Severity,
  createBugReport
} from '../contracts.js';
import { assertLoopbackUrl } from '../core/browserVerifier.js';

/**
 * Parses Node `node --test` TAP output into exact executed/passed/failed counts.
 * Never invents or rounds up counts.
 */
export function parseTapSummary(tapText = '') {
  const num = (re) => {
    const m = tapText.match(re);
    return m ? parseInt(m[1], 10) : null;
  };
  const tests = num(/^# tests (\d+)/m);
  const pass = num(/^# pass (\d+)/m);
  const fail = num(/^# fail (\d+)/m);
  const cancelled = num(/^# cancelled (\d+)/m) || 0;
  const skipped = num(/^# skipped (\d+)/m) || 0;

  if (tests !== null && pass !== null && fail !== null) {
    return {
      executed: Math.max(0, tests - skipped),
      totalReported: tests,
      passed: pass,
      failed: fail + cancelled,
      skipped
    };
  }

  // Partial output is not a trusted test summary.
  return { executed: 0, totalReported: 0, passed: 0, failed: 0, skipped: 0 };
}

function loopbackRequest(check) {
  const safeUrl = assertLoopbackUrl(check.url);
  const parsed = new URL(safeUrl);
  const client = parsed.protocol === 'https:' ? https : http;
  const method = String(check.method || 'GET').toUpperCase();
  const bodyStr = check.body !== undefined ? (typeof check.body === 'string' ? check.body : JSON.stringify(check.body)) : null;
  const start = Date.now();

  return new Promise((resolve, reject) => {
    const req = client.request(parsed, {
      method,
      timeout: check.timeoutMs || 5000,
      headers: {
        ...(bodyStr ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
        ...(check.headers || {})
      }
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          body,
          durationMs: Date.now() - start
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error(`Timeout after ${check.timeoutMs || 5000}ms`)); });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

/**
 * QAAutomationAgent (Independent Agent #2)
 * Executes:
 *   1. Real unit tests (`node --test`) strictly inside IsolatedSandbox (Docker).
 *   2. Real HTTP integration tests against loopback API endpoints.
 *   3. Real headless Chrome mobile (375x812) & desktop (1280x800) responsiveness + functional checks.
 * IRONCLAD RULE: Zero executed tests NEVER produces PASSED.
 */
export class QAAutomationAgent {
  constructor(options = {}) {
    this.role = 'QA_AUTOMATION';
    this.name = options.name || 'Quinn Sterling (QA & Test Automation)';
    this.sandbox = options.sandbox || null;
    this.browserVerifier = options.browserVerifier || null;
    this.freeTierGuard = options.freeTierGuard || null;
  }

  async run(assignment, runtimeOptions = {}) {
    const startTime = Date.now();
    const bugs = [];
    const artifacts = assignment.artifacts || [];

    // ── 1. Unit Tests (strictly inside Docker IsolatedSandbox) ──
    const testFiles = artifacts
      .map(a => a.path)
      .filter(p => /(^|\/)(tests?|__tests__)\/.*\.(test|spec)\.[cm]?js$/i.test(p) || /\.(test|spec)\.[cm]?js$/i.test(p));

    let unit = {
      status: ExecutionStatus.NO_TESTS_EXECUTED,
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      testFiles,
      isolated: false,
      backendUsed: 'NONE',
      rawSummary: ''
    };

    if (testFiles.length > 0) {
      if (!this.sandbox) {
        unit.status = ExecutionStatus.SANDBOX_UNAVAILABLE;
        unit.rawSummary = 'No IsolatedSandbox configured; refusing host execution of untrusted tests.';
      } else {
        let sbxRes;
        try {
          sbxRes = await this.sandbox.execute(artifacts, ['node', '--test', '--test-reporter=tap', ...testFiles]);
        } catch (err) {
          if (err.code === 'QUOTA_EXHAUSTED') {
            return {
              agent: this.role,
              name: this.name,
              status: ExecutionStatus.QUOTA_EXHAUSTED,
              passed: false,
              unit,
              integration: { status: ExecutionStatus.SKIPPED, executed: 0, passed: 0, failed: 0, results: [] },
              browser: { status: ExecutionStatus.SKIPPED, executedAssertions: 0, passedAssertions: 0, failedAssertions: 0 },
              bugs,
              summary: err.message,
              durationMs: Date.now() - startTime
            };
          }
          throw err;
        }

        unit.isolated = Boolean(sbxRes.isolated);
        unit.backendUsed = sbxRes.backendUsed;
        unit.exitCode = sbxRes.exitCode;
        unit.durationMs = sbxRes.durationMs;

        if (sbxRes.status === ExecutionStatus.SANDBOX_UNAVAILABLE) {
          unit.status = ExecutionStatus.SANDBOX_UNAVAILABLE;
          unit.rawSummary = sbxRes.stderr;
        } else {
          const parsed = parseTapSummary(`${sbxRes.stdout}\n${sbxRes.stderr}`);
          unit.executed = parsed.executed;
          unit.passed = parsed.passed;
          unit.failed = parsed.failed;
          unit.skipped = parsed.skipped;
          unit.rawSummary = (sbxRes.stdout || sbxRes.stderr || '').slice(-1500);

          if (parsed.executed === 0) {
            unit.status = ExecutionStatus.NO_TESTS_EXECUTED;
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.COVERAGE_GAP,
              severity: Severity.HIGH,
              title: 'Zero unit tests executed',
              description: `Found ${testFiles.length} test file(s), but 0 tests were actually executed.`,
              filePath: testFiles[0],
              evidence: unit.rawSummary,
              recommendation: 'Ensure test files register real `node:test` test cases.',
              responsibleAgent: DeveloperRoles.QA
            }));
          } else if (sbxRes.exitCode !== 0 || parsed.failed > 0) {
            unit.status = ExecutionStatus.FAILED;
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.TEST_FAILURE,
              severity: Severity.HIGH,
              title: `Unit test suite failed (${parsed.failed} failed / ${parsed.executed} executed)`,
              description: `Isolated sandbox test execution exited with code ${sbxRes.exitCode}.`,
              filePath: testFiles[0],
              evidence: unit.rawSummary,
              recommendation: 'Analyze failing assertions in TAP output and patch the underlying defect.',
              responsibleAgent: DeveloperRoles.BACKEND
            }));
          } else {
            unit.status = ExecutionStatus.PASSED;
          }
        }
      }
    }

    // ── 2. HTTP Integration API Checks (loopback only) ──
    const requestedApiChecks = runtimeOptions.apiChecks || assignment.apiChecks || [];
    // Never let an assignment probe the control-plane loopback network.
    const apiChecks = [];
    const integration = {
      status: ExecutionStatus.NO_TESTS_EXECUTED,
      executed: 0,
      passed: 0,
      failed: 0,
      results: []
    };

    if (requestedApiChecks.length) integration.status = ExecutionStatus.INCONCLUSIVE;
    for (const check of apiChecks) {
      integration.executed++;
      try {
        const res = await loopbackRequest(check);
        const expectedStatus = check.expectedStatus ?? 200;
        const okStatus = Array.isArray(expectedStatus)
          ? expectedStatus.includes(res.statusCode)
          : res.statusCode === expectedStatus;
        let okBody = true;
        let bodyErr = null;
        if (check.bodyContains && !res.body.includes(check.bodyContains)) {
          okBody = false;
          bodyErr = `Response body missing "${check.bodyContains}"`;
        }
        if (Array.isArray(check.jsonKeys) && check.jsonKeys.length > 0) {
          try {
            const json = JSON.parse(res.body);
            const missing = check.jsonKeys.filter(k => !(k in json));
            if (missing.length > 0) {
              okBody = false;
              bodyErr = `JSON missing required key(s): ${missing.join(', ')}`;
            }
          } catch (e) {
            okBody = false;
            bodyErr = `Expected valid JSON response: ${e.message}`;
          }
        }

        const ok = okStatus && okBody;
        if (ok) integration.passed++;
        else {
          integration.failed++;
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.BROKEN_API,
            severity: Severity.HIGH,
            title: `API integration check failed: ${check.name || check.url}`,
            description: bodyErr || `Expected HTTP ${expectedStatus}, received ${res.statusCode}.`,
            evidence: res.body.slice(0, 300),
            recommendation: `Verify endpoint ${check.method || 'GET'} ${check.url} contract and status codes.`,
            responsibleAgent: DeveloperRoles.BACKEND
          }));
        }
        integration.results.push({
          name: check.name || check.url,
          url: check.url,
          statusCode: res.statusCode,
          durationMs: res.durationMs,
          passed: ok,
          error: ok ? null : (bodyErr || `Status ${res.statusCode} !== ${expectedStatus}`)
        });
      } catch (err) {
        integration.failed++;
        integration.results.push({
          name: check.name || check.url,
          url: check.url,
          statusCode: 0,
          passed: false,
          error: err.message
        });
        bugs.push(createBugReport({
          sourceAgent: this.role,
          category: DefectCategory.BROKEN_API,
          severity: Severity.HIGH,
          title: `API integration request error: ${check.name || check.url}`,
          description: err.message,
          recommendation: 'Confirm service responds on loopback URL without crashing or timing out.',
          responsibleAgent: DeveloperRoles.BACKEND
        }));
      }
    }
    if (integration.executed > 0) {
      integration.status = integration.failed === 0 ? ExecutionStatus.PASSED : ExecutionStatus.FAILED;
    }

    // ── 3. Real Browser Responsiveness & Functional Tests (Headless Chrome CDP) ──
    const browserTargetUrl = runtimeOptions.previewUrl || assignment.browserChecks?.[0]?.url || null;
    const browserAssertions = [
      ...(runtimeOptions.browserAssertions || []),
      ...assignment.browserChecks.flatMap(c => c.assertions || []),
      ...assignment.requirements.flatMap(r => r.browserAssertions || [])
    ];

    let browser = {
      status: ExecutionStatus.NO_TESTS_EXECUTED,
      browserAvailable: Boolean(this.browserVerifier?.isAvailable()),
      executedAssertions: 0,
      passedAssertions: 0,
      failedAssertions: 0,
      viewports: [],
      assertionResults: [],
      consoleErrors: [],
      pageExceptions: []
    };

    if (browserTargetUrl && this.browserVerifier) {
      try {
        browser = await this.browserVerifier.verify({
          targetUrl: browserTargetUrl,
          assertions: browserAssertions,
          checkMobile: true,
          checkDesktop: true
        });
      } catch (err) {
        if (err.code === 'QUOTA_EXHAUSTED') {
          return {
            agent: this.role,
            name: this.name,
            status: ExecutionStatus.QUOTA_EXHAUSTED,
            passed: false,
            unit,
            integration,
            browser,
            bugs,
            summary: err.message,
            durationMs: Date.now() - startTime
          };
        }
        browser.status = ExecutionStatus.FAILED;
        browser.error = err.message;
      }

      for (const vp of browser.viewports || []) {
        if (!vp.passed) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.MOBILE_RESPONSIVENESS,
            severity: Severity.HIGH,
            title: `${vp.viewport} (${vp.width}x${vp.height}) responsiveness defect`,
            description: (vp.issues || []).join('; '),
            filePath: 'public/index.html',
            evidence: JSON.stringify({ scrollWidth: vp.scrollWidth, innerWidth: vp.innerWidth, hasViewportMeta: vp.hasViewportMeta }),
            recommendation: 'Add responsive viewport meta tag and fix CSS causing horizontal overflow.',
            responsibleAgent: DeveloperRoles.FRONTEND
          }));
        }
      }
      for (const a of browser.assertionResults || []) {
        if (!a.passed) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.FUNCTIONAL_REGRESSION,
            severity: Severity.HIGH,
            title: `Browser assertion failed: ${a.label}`,
            description: a.error || 'Requested DOM/functional requirement not met.',
            filePath: 'public/index.html',
            recommendation: 'Ensure the UI renders the expected elements and updates state on interaction.',
            responsibleAgent: DeveloperRoles.FRONTEND
          }));
        }
      }
      for (const ex of browser.pageExceptions || []) {
        bugs.push(createBugReport({
          sourceAgent: this.role,
          category: DefectCategory.FUNCTIONAL_REGRESSION,
          severity: Severity.HIGH,
          title: 'Uncaught browser runtime exception',
          description: ex,
          filePath: 'public/app.js',
          recommendation: 'Fix client-side JavaScript exception.',
          responsibleAgent: DeveloperRoles.FRONTEND
        }));
      }
    }

    // Aggregate status honestly
    const totalExecuted = unit.executed + integration.executed + browser.executedAssertions;
    let status;
    if (unit.status === ExecutionStatus.SANDBOX_UNAVAILABLE) {
      status = ExecutionStatus.SANDBOX_UNAVAILABLE;
    } else if (totalExecuted === 0) {
      status = ExecutionStatus.NO_TESTS_EXECUTED;
    } else if (unit.status !== ExecutionStatus.PASSED || unit.isolated !== true || unit.exitCode !== 0 || requestedApiChecks.length || (assignment.browserChecks?.length && browser.status !== ExecutionStatus.PASSED) || unit.failed > 0 || integration.failed > 0 || browser.failedAssertions > 0 || bugs.some(b => b.blocking)) {
      status = ExecutionStatus.FAILED;
    } else {
      status = ExecutionStatus.PASSED;
    }

    return {
      agent: this.role,
      name: this.name,
      status,
      passed: status === ExecutionStatus.PASSED,
      totalExecuted,
      unit,
      integration,
      browser,
      bugs,
      summary: status === ExecutionStatus.NO_TESTS_EXECUTED
        ? 'No executable tests were executed; refusing to mark QA as passing.'
        : status === ExecutionStatus.SANDBOX_UNAVAILABLE
          ? 'QA unit execution blocked: isolated Docker sandbox unavailable.'
          : `QA executed ${totalExecuted} check(s) (unit: ${unit.passed}/${unit.executed}, integration: ${integration.passed}/${integration.executed}, browser: ${browser.passedAssertions}/${browser.executedAssertions}).`,
      durationMs: Date.now() - startTime
    };
  }
}
