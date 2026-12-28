# Synapse department integration (staged)

The existing production orchestrator is unchanged. The new server-side
`runDepartmentPipeline` accepts a CEO executive plan and locked requirements,
runs the four Development agents, calls independent QA test authoring on the
existing free-provider gateway, runs Security Auditor and Code Reviewer, and
uses the pre-existing network-isolated Node and browser gates. Its result is a
candidate, not a deploy authorization. It never writes the shared workspace or
creates a platform approval. The authenticated platform ApprovalManager must
remain the sole deployment authority.

The bridge deliberately blocks uncovered mandatory requirements. Generic TAP
counts are not mapped to requirement IDs. Browser evidence is accepted only
from the isolated browser runner; non-UI requirement-specific test attestation
(e.g. DB/backend) needs additional implementation. Existing browser plan limits
also restrict the candidate to five mapped requirements. Vercel runtime and
provider availability, quota, cost and end-to-end production wiring must be
checked before enabling this bridge. Do not add paid resources.

The separate Claude quality module retains offline/static analysis, ZIP
packaging and bounded repair helpers. Host Chrome and raw loopback HTTP
execution are disabled by default and standalone deployment approval is not
requested. DevOps packaging/repair helpers are not invoked by the new bridge;
the existing platform release workflow is unchanged. Legacy standalone
Docker/host browser documentation describes upstream behavior, not current
platform deployment architecture.

Local checks (runner doubles in handoff tests; Docker availability tested
fail-closed, legacy host integration skipped):
```sh
node --test src/departments/development/tests/department.integration.test.js src/departments/quality/tests/quality_department.test.js src/departments/departmentPipeline.test.js
```
