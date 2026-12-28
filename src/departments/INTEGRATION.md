# Synapse department integration (staged)

The existing production default is unchanged. A canary can be selected by matching both `SYNAPSE_DEPARTMENT_CANARY_TITLE` and `SYNAPSE_DEPARTMENT_CANARY_TENANT`. This leaves other projects on the established workflow. A trusted server-only flag `SYNAPSE_DEPARTMENT_MODE=true` selects the experimental workflow for fresh projects. It cannot be set by an API build request. Existing files, task records and approvals are preserved when the experimental mode refuses a non-fresh project. The new server-side
`runDepartmentPipeline` accepts a CEO executive plan and locked requirements,
runs the four Development agents, calls independent QA test authoring on the
existing free-provider gateway, runs Security Auditor and Code Reviewer, and
uses the pre-existing network-isolated Node and browser gates. Its result is a
candidate, not a deploy authorization. The isolated bridge never writes the shared workspace or creates a platform approval. The optional orchestrator verifies the candidate digest, writes only a fresh workspace, verifies database artifact read-back, checks the digest again and requests the existing authenticated platform ApprovalManager gate. No automatic approval or deployment is performed.

The bridge deliberately blocks uncovered mandatory requirements. Generic TAP counts are not mapped to functional requirement IDs. Only the known parser-generated test-runner requirement can receive isolated Node evidence when its exact tests/api.test.js exists and the suite passes. Browser evidence is accepted only
from the isolated browser runner; non-UI requirement-specific test attestation
(e.g. DB/backend) needs additional implementation. Existing browser plan limits
also restrict the candidate to five mapped requirements. Vercel runtime and
provider availability, quota, cost and end-to-end production wiring must be
checked before enabling this bridge in production. This local environment has no live OpenRouter or Vercel execution credentials. Do not add paid resources.

The separate Claude quality module retains offline/static analysis, ZIP
packaging and bounded repair helpers. Host Chrome and raw loopback HTTP
execution are disabled by default and standalone deployment approval is not
requested. The bridge runs at most two targeted developer repairs, repeating the same independent QA tests and browser plan; infrastructure failure blocks rather than reattempting. Verified sources are packaged as a secret-scrubbed ZIP (digest recorded); the existing authenticated platform release workflow is unchanged. It does not create an untested Dockerfile. Legacy standalone
Docker/host browser documentation describes upstream behavior, not current
platform deployment architecture.

Local checks (runner doubles in handoff tests; Docker availability tested
fail-closed, legacy host integration skipped):
```sh
node --test src/departments/development/tests/department.integration.test.js src/departments/quality/tests/quality_department.test.js src/departments/departmentPipeline.test.js tests/department_orchestrator.test.js
```
