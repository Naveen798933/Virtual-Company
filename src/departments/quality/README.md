# Synapse AI Quality, Cybersecurity & DevOps Department

An **independent, zero-dependency Node.js 22+ ES Module** implementing a complete Quality Engineering, Security Auditing, and Release Packaging department for **Synapse Virtual Company** (`src/departments/quality/`).

Zero existing CEO, authentication, or development modules are modified — connect via the included non-invasive integration adapters.

## Four Independent AI Agents

| Agent | Class | Responsibilities |
| :--- | :--- | :--- |
| **1. Code Reviewer** | `CodeReviewerAgent` | Syntax verification (`JSON.parse` + real `node --check` inside isolated Docker), missing npm/local dependency detection, broken frontend↔backend API cross-reference checks, code quality warnings, optional free-tier LLM summary. |
| **2. QA & Test Automation** | `QAAutomationAgent` | Executable unit tests (`node --test` TAP output inside isolated Docker), loopback-only HTTP API integration tests, and real headless Chrome CDP browser tests across **mobile (`375×812`)** and **desktop (`1280×800`)** viewports (viewport meta tag, horizontal overflow, console/page errors, DOM/text/click/input assertions). |
| **3. Security Auditor** | `SecurityAuditorAgent` | Static non-executing scanner for DOM/HTML **XSS**, **authentication vulnerabilities** (JWT `none`, unsigned `jwt.decode`, plaintext password compare, wildcard CORS + credentials), **exposed secrets** (AWS/GitHub/Google/Stripe/Slack/PEM keys & literals — always **redacted**), SQL/command/eval injections, path traversal, TLS misconfiguration, sensitive files, and Dockerfile non-root checks. |
| **4. DevOps Engineer** | `DevOpsEngineerAgent` | Stages release artifacts, generates hardened multi-stage non-root Alpine `Dockerfile` & `.dockerignore`, computes SHA-256 `ARTIFACT_MANIFEST.json`, builds secret-scrubbed PKZIP exports (`Zip-Slip` protected), and enforces cryptographic single-use human approval before external deployment. |

## Core Security & Honesty Guarantees

1. **Zero-Fake-Results Invariant**: If `0` executable tests run, the verdict is `BLOCKED_NO_TEST_EVIDENCE` (`releaseReady: false`). It is never marked `PASSED`.
2. **Fail-Closed Isolated Sandbox (`IsolatedSandbox`)**: Untrusted code and unit tests execute **strictly** inside ephemeral Docker containers with:
   - `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`
   - `--user=65534:65534`, `--pids-limit=64`, `--memory=256m`, `--memory-swap=256m`, `--cpus=1.0`
   - `--tmpfs=/tmp:rw,noexec,nosuid,size=64m`
   - If Docker or the sandbox image is unavailable, execution fails closed with `SANDBOX_UNAVAILABLE` (`exitCode: 126`) — never silently falling back to host execution.
3. **Human-Approval-Gated External Deployment (`HumanApprovalGate`)**: HMAC-SHA256 approval bound to `(projectId, targetEnvironment, manifestSha256)` with TTL and single-use consumption. Automated agents (`*_AGENT`) are rejected from self-approving.
4. **Free-Tier-Only Execution (`FreeTierGuard`)**: Explicit free-tier allowlist (`local-static-analysis`, `local-docker-sandbox`, `local-chrome-headless`, `local-ollama`, `gemini-free-tier`, `github-actions-free`, `render-free`, `supabase-free`). Paid services throw `PaidServiceBlockedError`; exhausted quotas (or HTTP 429) transition to `PAUSED` (`QuotaExhaustedError`).
5. **Bounded Repair & Retest Loop (`BoundedRepairLoop`)**: Caps automatic repair iterations (`maxIterations`, default `3`), groups structured bug reports by responsible developer role (`FRONTEND`, `BACKEND`, `DATABASE`, `AUTH_ENGINEER`, `DEVOPS`, `QA`), and escalates honestly when unresolved.
6. **SSRF Protection**: Both HTTP API integration tests and headless Chrome CDP verification enforce strict loopback-only URL checks (`127.0.0.1`, `localhost`, `::1`). Chrome also blocks outbound non-target requests via CDP `Fetch`.

## Quick Start

```js
import {
  QualityDepartmentCoordinator,
  CEOAdapter
} from './src/departments/quality/index.js';

const coordinator = new QualityDepartmentCoordinator({ maxRepairIterations: 2 });
const ceoAdapter = new CEOAdapter(coordinator);

const { ceoVerdict, fullResult } = await ceoAdapter.submitAssignment({
  projectId: 'proj-demo',
  projectName: 'Demo App',
  targetEnvironment: 'staging',
  artifacts: [
    { path: 'package.json', content: JSON.stringify({ name: 'demo', type: 'module' }) },
    { path: 'src/math.js', content: 'export const add = (a, b) => a + b;\n' },
    { path: 'tests/math.test.js', content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../src/math.js'; test('add', () => assert.equal(add(2, 3), 5));\n" }
  ],
  requirements: [{ id: 'REQ-1', description: 'Addition returns exact sum', targetPaths: ['src/math.js'] }]
});

console.log(ceoVerdict.decision, ceoVerdict.totalTestsExecuted);
```

## Running Automated Regression Tests

From inside `src/departments/quality/`:

```bash
npm test
```

Or from the `Virtual-Company` root:

```bash
node --test src/departments/quality/tests/quality_department.test.js
```

### Requirements
- Node.js `>= 22.0.0` (uses built-in `node:test`, `node:crypto`, `node:zlib`, global `WebSocket`).
- Docker daemon with `node:22-alpine` image for isolated unit/syntax execution (fails closed otherwise).
- Google Chrome or Chromium binary for real mobile/desktop headless browser verification (reports `INCONCLUSIVE` otherwise).

## Documentation
- [API Contracts](./docs/API_CONTRACTS.md)
- [Non-Invasive Integration Guide](./docs/INTEGRATION_GUIDE.md)
