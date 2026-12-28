# Integration

1. Unzip at the repository root. Only `src/departments/development/` is added.
2. Keys stay in the server environment. OpenRouter free is the default. Gemini must be explicitly enabled only after the Google project is confirmed unbilled. SQL execution is deferred to isolated QA.
3. Call it where you want it, after `CEOAgent.planProject()`. This is a change **you** make; the module edits nothing:

```js
import { createDevelopmentDepartment, tasksFromCeoPlan, constraintsFromProject, writeToSandbox, FileRunStore }
  from '../departments/development/index.js';

const dept = createDevelopmentDepartment({ router: this.llm, eventBus: this.eventBus,
  budgetManager: this.budgetManager, store: new FileRunStore('data/dev-runs') });
const constraints = constraintsFromProject(project, reqLock);
const runId = dept.createRun({ projectId, tenantId, constraints,
  tasks: tasksFromCeoPlan(executivePlan, reqLock, project, constraints) });
const result = await dept.execute(runId);
if (result.status === 'COMPLETED') writeToSandbox(this.sandbox, projectId, dept.artifacts(runId));
```

## Check before switching the live build over
- The current pipeline expects `tests/api.test.js`, `src/api.js` and browser test cases. This department
  produces none of those and puts server code in `src/server/`. QA needs an adapter or a test-writing step first.
- `constraintsFromProject` is keyword based. Pass `constraints` yourself when you know the stack.
- Scope each run to its tenant in any HTTP route you add; the department does not authenticate callers.
- The office UI does not listen for `DEV_DEPARTMENT` events yet.

**Staged only:** do not replace the live pipeline until QA and deployment approval compatibility is verified.
