# Integration Guide — Connecting to Synapse Virtual Company

This module lives cleanly inside `src/departments/quality/` and requires **zero edits** to Synapse's existing CEO, `AuthManager`, `ApprovalManager`, `EventBus`, or `Orchestrator` files.

## 1. Wire Adapters Without Modifying Existing Code

Create a thin composition file in your host application (for example, your own bootstrap script):

```js
import {
  QualityDepartmentCoordinator,
  CEOAdapter,
  EventBusAdapter,
  ApprovalAdapter,
  FreeTierGuard,
  FreeTierLlmAdapter
} from './src/departments/quality/index.js';

export function attachQualityDepartment({ eventBus, approvalManager, onCeoVerdict, developerRepairFn }) {
  const freeTierGuard = new FreeTierGuard({
    quotas: {
      'gemini-free-tier': { maxPerMinute: 14, maxPerDay: 1500, maxTokensPerDay: 500000 },
      'local-ollama': { maxPerMinute: 30, maxPerDay: 5000, maxTokensPerDay: 2000000 }
    }
  });

  const eventAdapter = new EventBusAdapter(eventBus);
  const llmAdapter = new FreeTierLlmAdapter({
    freeTierGuard,
    service: 'local-ollama' // optional; leave generateFn unset for 100% deterministic static checks
  });

  const coordinator = new QualityDepartmentCoordinator({
    freeTierGuard,
    eventAdapter,
    llmAdapter,
    maxRepairIterations: 3
  });

  const approvalAdapter = new ApprovalAdapter({
    qualityGate: coordinator.approvalGate,
    synapseApprovalManager: approvalManager
  });

  const ceoAdapter = new CEOAdapter(coordinator, {
    onVerdict: async (ceoVerdict, fullResult) => {
      if (fullResult.approvalRequest) {
        await approvalAdapter.syncPendingRequest(fullResult.approvalRequest);
      }
      if (onCeoVerdict) await onCeoVerdict(ceoVerdict, fullResult);
    }
  });

  return { coordinator, ceoAdapter, approvalAdapter, freeTierGuard, eventAdapter };
}
```

## 2. Submit a Generated Synapse Project Workspace

```js
const { ceoVerdict, fullResult } = await ceoAdapter.submitAssignment(
  {
    projectId: 'proj-ecommerce-core',
    projectName: 'Nexus Cloud Store Engine',
    workspaceDir: './data/workspaces/proj-ecommerce-core',
    targetEnvironment: 'staging',
    requirements: [
      {
        id: 'REQ-CHECKOUT',
        description: 'Checkout endpoint and mobile-responsive storefront',
        targetPaths: ['src/api.js', 'public/index.html']
      }
    ],
    browserChecks: [
      {
        url: 'http://127.0.0.1:3000/api/projects/proj-ecommerce-core/preview/',
        assertions: [
          { label: 'Body rendered', type: 'visible', selector: 'body' }
        ]
      }
    ]
  },
  {
    developerRepairFn: async (bugs, artifacts, attempt) => {
      // Route `bugs` to your Backend/Frontend/Auth developer agents and return patched artifacts array
      return patchedArtifacts;
    }
  }
);
```

## 3. Handling Verdicts & External Deployments

- **`READY_FOR_HUMAN_APPROVAL`**: Release package (`fullResult.package.zipBuffer`), hardened `Dockerfile`, `.dockerignore`, and `ARTIFACT_MANIFEST.json` are ready. Present `fullResult.approvalRequest` to a human operator.
- **Human sign-off**: Call `coordinator.approvalGate.recordHumanDecision(approvalId, { decision: 'APPROVE', approverId: 'human:operator-id', isHumanOperator: true })`.
- **External deployment**: Call `coordinator.devopsAgent.deployExternal(...)` with the signed `approvalId` and `approvalSignature`. Unapproved, tampered, expired, mismatched, or replayed approvals are rejected.
- **`BLOCKED_NO_TEST_EVIDENCE`**: Add executable `node:test` files, loopback API checks, or browser assertions before re-running.
- **`BLOCKED_SANDBOX_UNAVAILABLE`**: Start Docker and ensure `node:22-alpine` is pulled locally (`docker pull node:22-alpine`).
- **`PAUSED_QUOTA_EXHAUSTED`**: Wait for the free-tier quota window to reset, then call `freeTierGuard.resume()`.
- **`REJECTED_DEFECTS_FOUND`**: Dispatch `ceoVerdict.bugsByDeveloper` directly to each responsible developer agent (`FRONTEND`, `BACKEND`, `DATABASE`, `AUTH_ENGINEER`, `DEVOPS`, `QA`).

## 4. Emitted Event Types (via `EventBusAdapter`)
- `QUALITY_ASSIGNMENT_RECEIVED`
- `QUALITY_VERIFICATION_STARTED`
- `QUALITY_AGENT_COMPLETED`
- `QUALITY_REPAIR_REQUESTED`
- `QUALITY_APPROVAL_REQUIRED`
- `QUALITY_PIPELINE_COMPLETED`
