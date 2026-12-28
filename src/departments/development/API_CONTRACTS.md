# API contracts (in-process JavaScript; no HTTP routes are added)

## createDevelopmentDepartment({ router?, eventBus?, budgetManager?, store?, maxRepairs?, allowGeminiFreeTier? })
Throws `ProviderPausedError('NOT_CONFIGURED')` when no approved live free provider exists. Gemini requires explicit confirmation of an unbilled project. `COMPLETED` means code generation and static checks only; not production QA certification.

| Method | Returns |
|---|---|
| `createRun({projectId, tenantId?, tasks, constraints})` | runId |
| `execute(runId)` / `resume(runId)` | status |
| `change(runId, {agent?, instruction, errorLog?})` | status; finished runs only |
| `status(runId)`, `logs(runId)`, `artifacts(runId)` | snapshot, log entries, `{path: content}` |
| `serialize(runId)`, `restore(data)` | persistence |

## Input
```
task        { id?, agent: "designer"|"database"|"backend"|"frontend", title, requirements?: [{id,text,acceptance}] }
constraints { frontend: "vanilla"|"react", backend: "none"|"node"|"express",
              database: "none"|"sqlite"|"postgresql", forbidden?: string[], notes?: string }
```

## Status
```
{ runId, projectId, status: "QUEUED"|"RUNNING"|"PAUSED"|"COMPLETED"|"FAILED",
  pause: null | { reason: "QUOTA_EXHAUSTED"|"PROVIDERS_UNAVAILABLE"|"NOT_CONFIGURED"|"BUDGET_EXHAUSTED", message, resumeAfter },
  tasks: [{ id, agent, mode: "build"|"modify"|"debug", status, attempts, tokensUsed, error, summary }],
  usage: { total, byAgent, byProvider }, files: [{path, owner, version}], messages, warnings, errors }
```
Token counts cover accepted and rejected replies. Calls that fail at the provider report none.

## Agent reply (model → department)
```
{ "files": [{path, content}], "edits": [{path, find, replace}], "messages": [{to, content}], "summary": "" }
```
`find` must match exactly once. A reply is applied completely or not at all.

## Errors (`err.code`)
BAD_REQUEST, BAD_TASK, UNSUPPORTED_STACK, CONSTRAINT_CONFLICT, NOT_FOUND, BUSY; recorded on a failed run:
AGENT_FAILED, INTEGRATION_FAILED.

## Events
`DEV_DEPARTMENT` on the platform EventBus: `{projectId, tenantId, agentRole, phase, message, runId}`.
