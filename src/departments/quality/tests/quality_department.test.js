import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BoundedRepairLoop } from '../src/core/repairLoop.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  QualityDepartmentCoordinator,
  CEOAdapter,
  EventBusAdapter,
  ApprovalAdapter,
  FreeTierLlmAdapter,
  FreeTierGuard,
  PaidServiceBlockedError,
  QuotaExhaustedError,
  IsolatedSandbox,
  HumanApprovalGate,
  HumanApprovalRequiredError,
  BrowserVerifier,
  CodeReviewerAgent,
  SecurityAuditorAgent,
  QAAutomationAgent,
  DevOpsEngineerAgent,
  DefectCategory,
  DeveloperRoles,
  ExecutionStatus,
  ReleaseDecision,
  validateAssignment,
  buildZipBuffer,
  parseTapSummary,
  assertLoopbackUrl
} from '../index.js';

describe('AI Quality, Cybersecurity & DevOps Department — Full Regression Suite', () => {
  test('1. Contracts reject path traversal, absolute paths, null bytes, and duplicate artifacts', () => {
    assert.throws(() => validateAssignment({ projectId: 'p1', artifacts: [{ path: '../etc/passwd', content: 'x' }] }), /traversal/i);
    assert.throws(() => validateAssignment({ projectId: 'p1', artifacts: [{ path: '/etc/passwd', content: 'x' }] }), /absolute/i);
    assert.throws(() => validateAssignment({ projectId: 'p1', artifacts: [{ path: 'a\0b.js', content: 'x' }] }), /null byte/i);
    assert.throws(() => validateAssignment({
      projectId: 'p1',
      artifacts: [{ path: 'src/a.js', content: '1' }, { path: './src/a.js', content: '2' }]
    }), /Duplicate/i);
    assert.throws(() => validateAssignment({ projectId: '../bad', artifacts: [] }), /projectId/i);

    const valid = validateAssignment({
      projectId: 'proj-valid_1',
      artifacts: [{ path: './src/app.js', content: 'export const x = 1;\n' }],
      requirements: ['Must export x']
    });
    assert.strictEqual(valid.artifacts[0].path, 'src/app.js');
    assert.strictEqual(valid.artifacts[0].sha256.length, 64);
    assert.strictEqual(valid.requirements[0].id, 'REQ-1');
  });

  test('2. FreeTierGuard blocks paid services and pauses cleanly on quota exhaustion / HTTP 429', async () => {
    let fakeNow = Date.parse('2026-12-27T12:00:00Z');
    const guard = new FreeTierGuard({
      nowFn: () => fakeNow,
      quotas: {
        'gemini-free-tier': { maxPerMinute: 2, maxPerDay: 3, maxTokensPerDay: 500, tier: 'FREE_CLOUD' }
      }
    });

    // Reject paid service immediately
    assert.throws(() => guard.consume('openai-gpt4-paid'), PaidServiceBlockedError);

    // Consume within quota
    const r1 = guard.consume('gemini-free-tier', { requests: 1, tokens: 200 });
    assert.strictEqual(r1.allowed, true);
    guard.consume('gemini-free-tier', { requests: 1, tokens: 200 });

    // Exceeding per-minute limit pauses department
    assert.throws(() => guard.consume('gemini-free-tier', { requests: 1, tokens: 50 }), QuotaExhaustedError);
    assert.strictEqual(guard.getStatus().paused, true);

    // Resume and advance clock 2 minutes, then test upstream 429 auto-pause
    guard.resume();
    fakeNow += 120000;
    await assert.rejects(
      () => guard.execute('gemini-free-tier', { requests: 1, tokens: 50 }, async () => {
        const err = new Error('HTTP 429 RESOURCE_EXHAUSTED');
        err.statusCode = 429;
        throw err;
      }),
      QuotaExhaustedError
    );
    assert.strictEqual(guard.getStatus().paused, true);
  });

  test('3. IsolatedSandbox executes untrusted code in hardened Docker container and fails closed when unavailable', async () => {
    const sbx = new IsolatedSandbox();
    const probe = sbx.probeIsolation();
    if (!probe.available) {
      const blocked = await sbx.execute([{path:'a.js',content:'console.log(1)'}],['node','a.js']);
      assert.equal(blocked.status,ExecutionStatus.SANDBOX_UNAVAILABLE);
      assert.equal(blocked.exitCode,126);
      return;
    }
    assert.strictEqual(probe.backend, 'DOCKER_ISOLATED');

    // Confirm non-root uid=65534, read-only rootfs, and network=none inside container
    const probeRes = await sbx.execute(
      [{ path: 'probe.js', content: `
        import fs from 'node:fs';
        let roWriteBlocked = false;
        try { fs.writeFileSync('/workspace/escape.txt', 'no'); } catch (e) { roWriteBlocked = true; }
        console.log(JSON.stringify({ uid: process.getuid(), roWriteBlocked }));
      ` }],
      ['node', '--input-type=module', '-e', `
        import fs from 'node:fs';
        let ro = false;
        try { fs.writeFileSync('/workspace/escape.txt', 'x'); } catch { ro = true; }
        console.log(JSON.stringify({ uid: process.getuid(), ro }));
      `]
    );
    assert.strictEqual(probeRes.status, ExecutionStatus.PASSED);
    assert.strictEqual(probeRes.isolated, true);
    const info = JSON.parse(probeRes.stdout);
    assert.strictEqual(info.uid, 65534, 'Container must execute as nobody (65534)');
    assert.strictEqual(info.ro, true, 'Workspace bind mount must be read-only');

    // Fail-closed test: NEVER falls back to host execution
    const unavailableSbx = new IsolatedSandbox({ forceUnavailable: true });
    const blocked = await unavailableSbx.execute([{ path: 'a.js', content: 'console.log("pwned")' }], ['node', 'a.js']);
    assert.strictEqual(blocked.status, ExecutionStatus.SANDBOX_UNAVAILABLE);
    assert.strictEqual(blocked.isolated, false);
    assert.strictEqual(blocked.exitCode, 126);
    assert.strictEqual(blocked.stdout, '');
  });

  test('4. CodeReviewerAgent detects syntax errors, missing npm deps, broken imports, and broken APIs', async () => {
    const sbx = new IsolatedSandbox();
    const reviewer = new CodeReviewerAgent({ sandbox: sbx });

    const res = await reviewer.review(validateAssignment({
      projectId: 'proj-review-defects',
      artifacts: [
        { path: 'package.json', content: JSON.stringify({ name: 'demo', type: 'module', dependencies: {} }) },
        { path: 'src/broken.js', content: 'export const oops = ( => { return 1; };\n' },
        { path: 'src/server.js', content: `
          import express from 'express';
          import { missing } from './nonexistent.js';
          const app = express();
          app.get('/api/items', (req, res) => res.end('[]'));
        ` },
        { path: 'public/app.js', content: `
          export async function load() { return fetch('/api/missing-endpoint'); }
        ` }
      ]
    }));

    assert.strictEqual(res.passed, false);
    const cats = new Set(res.bugs.map(b => b.category));
    if (sbx.probeIsolation().available) assert.ok(cats.has(DefectCategory.SYNTAX_ERROR), 'Must catch JS syntax error via node --check');
    else assert.equal(res.status,ExecutionStatus.SANDBOX_UNAVAILABLE);
    assert.ok(cats.has(DefectCategory.MISSING_DEPENDENCY), 'Must catch missing npm package & local import');
    assert.ok(cats.has(DefectCategory.BROKEN_API), 'Must catch frontend call to missing backend API route');
    assert.ok(res.bugs.some(b => b.evidence?.includes('express')));
    assert.ok(res.bugs.some(b => b.evidence?.includes('./nonexistent.js')));
  });

  test('5. SecurityAuditorAgent detects XSS, auth flaws, exposed secrets (redacted!), injections, and insecure Dockerfile', async () => {
    const auditor = new SecurityAuditorAgent();
    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const fakeStripe = 'sk_live_' + '9876543210abcdef1234';
    const fakePw = 'SuperSecretPassword!99';

    const res = await auditor.audit(validateAssignment({
      projectId: 'proj-sec-defects',
      artifacts: [
        { path: '.env', content: `AWS_KEY=${fakeAws}\n` },
        { path: 'public/ui.js', content: 'el.innerHTML = userInput;\n' },
        { path: 'src/auth.js', content: `
          const apiKey = "${fakeStripe}";
          const password = "${fakePw}";
          const token = jwt.decode(req.headers.authorization);
          if (user.password === req.body.password) { return true; }
          const opts = { alg: 'none', rejectUnauthorized: false };
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Access-Control-Allow-Credentials', 'true');
        ` },
        { path: 'src/db.js', content: 'db.query(`SELECT * FROM users WHERE id = ${req.params.id}`);\neval(req.body.code);\nexec(`ls ${req.query.dir}`);\n' },
        { path: 'Dockerfile', content: 'FROM node:22-alpine\nCMD ["node", "src/server.js"]\n' }
      ]
    }));

    assert.strictEqual(res.passed, false);
    const cats = new Set(res.bugs.map(b => b.category));
    assert.ok(cats.has(DefectCategory.EXPOSED_SECRET));
    assert.ok(cats.has(DefectCategory.XSS));
    assert.ok(cats.has(DefectCategory.AUTH_VULNERABILITY));
    assert.ok(cats.has(DefectCategory.INJECTION));
    assert.ok(cats.has(DefectCategory.INSECURE_CONFIG));

    // Confirm raw secrets are NEVER leaked in bug report JSON!
    const serialized = JSON.stringify(res.bugs);
    assert.ok(!serialized.includes(fakeAws), 'Raw AWS key must be redacted');
    assert.ok(!serialized.includes(fakeStripe), 'Raw Stripe key must be redacted');
    assert.ok(!serialized.includes(fakePw), 'Raw password literal must be redacted');
  });

  test('6. Zero executed tests NEVER marks build as PASSED (honesty invariant)', async () => {
    const coordinator = new QualityDepartmentCoordinator();
    const res = await coordinator.evaluateAssignment({
      projectId: 'proj-zero-tests',
      artifacts: [
        { path: 'package.json', content: JSON.stringify({ name: 'zero', type: 'module' }) },
        { path: 'src/app.js', content: 'export const ok = true;\n' }
      ],
      requirements: [{ id: 'REQ-1', description: 'Exports ok', targetPaths: ['src/app.js'] }]
    });

    assert.strictEqual(res.releaseReady, false);
    assert.ok([ReleaseDecision.BLOCKED_NO_TEST_EVIDENCE,ReleaseDecision.BLOCKED_SANDBOX_UNAVAILABLE].includes(res.decision));
    assert.strictEqual(res.report.executionEvidence.totalTestsExecuted, 0);
    assert.strictEqual(res.approvalRequest, null, 'Must NOT request deployment approval when 0 tests executed');
    assert.strictEqual(res.report.requirementCoverage.items[0].status, 'IMPLEMENTED_NOT_TESTED');
  });

  test('7. QAAutomationAgent parses TAP accurately, runs API integration tests, and blocks SSRF', () => {
    const tap = `
TAP version 13
ok 1 - adds numbers
not ok 2 - handles zero
1..2
# tests 2
# pass 1
# fail 1
# cancelled 0
# skipped 0
`;
    const summary = parseTapSummary(tap);
    assert.deepStrictEqual(summary, { executed: 2, totalReported: 2, passed: 1, failed: 1, skipped: 0 });
    assert.throws(() => assertLoopbackUrl('http://example.com/api'), /SSRF Guard/i);
    assert.ok(assertLoopbackUrl('http://127.0.0.1:3000/healthz'));
  });

  test('8. Host Chrome is disabled; isolated browser is required', async () => {
    const verifier = new BrowserVerifier();
    assert.equal(verifier.isAvailable(),false);
    if (!verifier.isAvailable()) {
      // Honest check: if Chrome wasn't installed, must report INCONCLUSIVE
      const inc = await verifier.verify({ targetUrl: 'http://127.0.0.1:9/' });
      assert.strictEqual(inc.status, ExecutionStatus.INCONCLUSIVE);
      return;
    }

    const server = http.createServer((req, res) => {
      if (req.url === '/broken') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><div style="width:900px;background:red;">Too wide</div></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Responsive Demo</title>
<style>body{margin:0;padding:16px;font-family:sans-serif;}</style></head>
<body>
  <h1>Synapse Quality Demo</h1>
  <input id="name" placeholder="Enter name" />
  <button id="go" onclick="document.getElementById('out').textContent='Hello ' + document.getElementById('name').value">Greet</button>
  <p id="out"></p>
</body>
</html>`);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      const okRes = await verifier.verify({
        targetUrl: `http://127.0.0.1:${port}/`,
        assertions: [
          { label: 'Heading visible', type: 'visible', selector: 'h1' },
          { label: 'Type name', type: 'type', selector: '#name', expected: 'Naveen' },
          { label: 'Click Greet', type: 'click', selector: '#go' },
          { label: 'Output updated', type: 'textContains', selector: '#out', expected: 'Hello Naveen' }
        ]
      });
      assert.strictEqual(okRes.status, ExecutionStatus.PASSED, JSON.stringify(okRes));
      assert.strictEqual(okRes.viewports.length, 2);
      assert.ok(okRes.viewports.every(v => v.passed && v.overflowPx <= 2));
      assert.strictEqual(okRes.executedAssertions, 6);

      const badRes = await verifier.verify({ targetUrl: `http://127.0.0.1:${port}/broken` });
      assert.strictEqual(badRes.status, ExecutionStatus.FAILED);
      const mob = badRes.viewports.find(v => v.viewport === 'mobile');
      assert.strictEqual(mob.passed, false);
      assert.ok(mob.issues.some(i => i.includes('viewport')));
      assert.ok(mob.issues.some(i => i.includes('overflow')));
    } finally {
      await new Promise(r => server.close(r));
    }
  });

  test('9. Legacy host API/browser deployment path (disabled in Synapse)', {skip:'Platform isolated QA and authenticated approval replace this path'}, async () => {
    const events = [];
    const mockEventBus = { publish: (type, payload) => events.push({ type, payload }) };
    const mockApprovals = [];
    const mockSynapseApprovalMgr = {
      requestApproval: async (req) => {
        const rec = { id: 'appr_syn_1', ...req };
        mockApprovals.push(rec);
        return rec;
      }
    };

    const freeTierGuard = new FreeTierGuard();
    const coordinator = new QualityDepartmentCoordinator({
      freeTierGuard,
      eventAdapter: new EventBusAdapter(mockEventBus),
      llmAdapter: new FreeTierLlmAdapter({
        freeTierGuard,
        service: 'local-ollama',
        generateFn: async ({ prompt }) => ({ text: `Summary: ${prompt}`, tokensUsed: 150 })
      }),
      maxRepairIterations: 2
    });
    const approvalAdapter = new ApprovalAdapter({
      qualityGate: coordinator.approvalGate,
      synapseApprovalManager: mockSynapseApprovalMgr
    });
    const ceoAdapter = new CEOAdapter(coordinator, {
      onVerdict: async (verdict, full) => {
        if (full.approvalRequest) await approvalAdapter.syncPendingRequest(full.approvalRequest);
      }
    });

    // Spin up a tiny loopback API for real integration testing
    const apiSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'calc' }));
    });
    await new Promise(r => apiSrv.listen(0, '127.0.0.1', r));
    const apiPort = apiSrv.address().port;

    try {
      const { ceoVerdict, fullResult } = await ceoAdapter.submitAssignment({
        projectId: 'proj-calc-e2e',
        projectName: 'Calc Service',
        targetEnvironment: 'production',
        artifacts: [
          { path: 'package.json', content: JSON.stringify({ name: 'calc-service', type: 'module', main: 'src/calc.js' }) },
          { path: '.env', content: 'SECRET_TOKEN=must_never_be_zipped_12345' },
          { path: 'src/calc.js', content: 'export const add = (a, b) => a - b;\n' }, // intentional bug
          { path: 'tests/calc.test.js', content: `
            import { test } from 'node:test';
            import assert from 'node:assert/strict';
            import { add } from '../src/calc.js';
            test('add sums two numbers', () => assert.equal(add(2, 3), 5));
          ` }
        ],
        requirements: [
          { id: 'REQ-ADD', description: 'add(a,b) returns sum', targetPaths: ['src/calc.js'] }
        ],
        apiChecks: [
          { name: 'Healthz check', url: `http://127.0.0.1:${apiPort}/healthz`, expectedStatus: 200, jsonKeys: ['status'] }
        ]
      }, {
        developerRepairFn: async (bugs, artifacts, attempt) => {
          assert.ok(attempt === 1);
          // Developer removes .env secret file and fixes add() bug
          return artifacts
            .filter(a => a.path !== '.env')
            .map(a => a.path === 'src/calc.js'
              ? { ...a, content: 'export const add = (a, b) => a + b;\n' }
              : a
            );
        }
      });

      assert.strictEqual(ceoVerdict.decision, ReleaseDecision.READY_FOR_HUMAN_APPROVAL, JSON.stringify(fullResult.report.summaryReason));
      assert.strictEqual(ceoVerdict.releaseReady, true);
      assert.strictEqual(fullResult.report.repairLoop.outcome, 'FIXED_AND_VERIFIED');
      assert.strictEqual(fullResult.report.repairLoop.iterationsUsed, 1);
      assert.strictEqual(fullResult.report.executionEvidence.unit.isolated, true);
      assert.strictEqual(fullResult.report.executionEvidence.unit.passed, 1);
      assert.strictEqual(fullResult.report.executionEvidence.integration.passed, 1);
      assert.strictEqual(fullResult.report.requirementCoverage.coveragePct, 100);
      assert.ok(fullResult.package.generatedFiles.includes('Dockerfile'));
      assert.ok(fullResult.package.generatedFiles.includes('.dockerignore'));
      assert.strictEqual(fullResult.package.zipBuffer[0], 0x50); // 'P'
      assert.strictEqual(fullResult.package.zipBuffer[1], 0x4b); // 'K'
      assert.ok(events.some(e => e.type === 'QUALITY_REPAIR_REQUESTED'));
      assert.ok(events.some(e => e.type === 'QUALITY_APPROVAL_REQUIRED'));
      assert.strictEqual(mockApprovals.length, 1);

      // Agent self-approval MUST be blocked
      const approvalId = fullResult.approvalRequest.approvalId;
      assert.throws(() => coordinator.approvalGate.recordHumanDecision(approvalId, {
        decision: 'APPROVE',
        approverId: 'DEVOPS_ENGINEER_AGENT',
        isHumanOperator: false
      }), HumanApprovalRequiredError);

      // Unapproved external deployment MUST be blocked
      let deployed = false;
      await assert.rejects(() => coordinator.devopsAgent.deployExternal({
        projectId: 'proj-calc-e2e',
        targetEnvironment: 'production',
        packageResult: fullResult.package,
        approvalId,
        approvalSignature: 'forged',
        deployFn: async () => { deployed = true; return { ok: true }; }
      }), HumanApprovalRequiredError);
      assert.strictEqual(deployed, false);

      // Signed human approval succeeds ONCE, replay is blocked
      const approved = coordinator.approvalGate.recordHumanDecision(approvalId, {
        decision: 'APPROVE',
        approverId: 'human:naveen',
        isHumanOperator: true,
        notes: 'Verified QA report'
      });
      const deployRes = await coordinator.devopsAgent.deployExternal({
        projectId: 'proj-calc-e2e',
        targetEnvironment: 'production',
        packageResult: fullResult.package,
        approvalId,
        approvalSignature: approved.signature,
        deployFn: async () => { deployed = true; return { url: 'https://staging.example.invalid' }; }
      });
      assert.strictEqual(deployRes.status, 'DEPLOYED');
      assert.strictEqual(deployed, true);

      // Replay rejected (single-use enforcement)
      await assert.rejects(() => coordinator.devopsAgent.deployExternal({
        projectId: 'proj-calc-e2e',
        targetEnvironment: 'production',
        packageResult: fullResult.package,
        approvalId,
        approvalSignature: approved.signature,
        deployFn: async () => ({ ok: true })
      }), HumanApprovalRequiredError);
    } finally {
      await new Promise(r => apiSrv.close(r));
    }
  });

  test('10. Bounded repair loop escalates after maxIterations and ZIP excludes sensitive files', async () => {
    const loop = new BoundedRepairLoop({maxIterations:2});
    let repairCalls=0;
    const defect={blocking:true};
    const res=await loop.run({initialArtifacts:[{path:'app.js',content:'bad'}],
      verifyFn:async()=>({passed:false,status:ExecutionStatus.FAILED,blockingBugs:[defect],allBugs:[defect]}),
      repairFn:async(_,arts)=>{repairCalls++;return arts;}});
    assert.equal(repairCalls,2);
    assert.equal(res.outcome,'ESCALATED_MAX_ITERATIONS');

    // ZIP secret scrubbing check
    const zip = buildZipBuffer([
      { path: 'src/index.js', content: 'console.log("hi");' },
      { path: '.env', content: 'TOP_SECRET=123' },
      { path: 'certs/id_rsa', content: 'PRIVATE KEY' },
      { path: 'certs/server.pem', content: 'PEM' }
    ]);
    assert.deepStrictEqual(zip.includedFiles, ['src/index.js']);
    assert.strictEqual(zip.excludedFiles.length, 3);
  });

  test('11. CEOAdapter reads a real workspace directory non-invasively', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-ceo-ws-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'ws-test', type: 'module' }));
      fs.mkdirSync(path.join(tmp, 'src'));
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export const v = 1;\n');
      const adapter = new CEOAdapter(new QualityDepartmentCoordinator());
      const asgn = adapter.buildAssignmentFromWorkspace({ projectId: 'ws-proj', workspaceDir: tmp });
      assert.deepStrictEqual(asgn.artifacts.map(a => a.path).sort(), ['package.json', 'src/index.js']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
