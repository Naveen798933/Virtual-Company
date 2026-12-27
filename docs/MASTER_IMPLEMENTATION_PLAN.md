# Synapse Virtual Company — implementation master plan

## Goal
Make Synapse a real autonomous software-development platform. Treat the user's prompt as the requirement source of truth. Preserve the upgraded office UI, existing authentication, Neon data, Redis, and existing project artifacts. Never turn simulation into claimed production evidence. Do not provision paid resources automatically.

## Verification gates
1. Generate complete, executable source and tests using the real AI provider.
2. Validate frontend asset URLs and local module imports before writing artifacts.
3. Run Node integration tests in an ephemeral, network-denied sandbox.
4. Run actual Chromium interactions in an isolated VM after trusted browser tooling is installed; deny egress before uploading untrusted application code. Test desktop flows and mobile layout, capture errors and concrete assertions.
5. Repair detected code failures within bounded attempts. Infrastructure failure must block readiness, not replace it with simulation.
6. Verify persisted artifacts, honestly map requirement-specific evidence, and bind human approval to source digest.
7. Only actual verified deployment health can be called deployed. Approval alone is not deployment. No external deployment is made automatically from a test.
8. Display real project-scoped tasks and distinguish demo visualization from actual execution. Escape model/user-controlled strings in the control panel.

## Subsequent deliverables
- Isolated, pinned dependency/build pipeline for React/Vite, Next.js and Express with allowlisted dependency access and no host execution.
- Project-scoped generated-app persistent storage, explicit tenant authorization, migrations, quotas and backup/recovery. Do not share the platform database credential with generated apps.
- Authentic multi-agent messaging and queued execution, not cosmetic animation. Support feature edits without replacing unrelated files.
- Production provider integration with verified deploy/rollback operation and explicit user approval; no mock deployment claims.
- Mobile accessibility and cross-browser testing; complex project generation trials and formal security review.

## Acceptance
Document every verified test and remaining failure; do not represent unimplemented framework runtimes, permanent storage or agent commands as complete.
