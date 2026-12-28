# AI Development Department

Four agents that turn CEO tasks into code. Order: Designer → Database → Backend → Frontend.

| Agent | Writes | Provider order |
|---|---|---|
| UI/UX Designer | `design/`, `public/*.css` | openrouter → gemini |
| Database Engineer | `db/` | gemini → openrouter |
| Backend Developer | `src/server/`, `docs/api.md`, `package.json`, `.env.example` | openrouter → gemini |
| Frontend Developer | `public/`, `src/client/`, `package.json` | openrouter → gemini |

`package.json` is shared by backend and frontend. Each agent has its own system prompt (`agents/`).
To change routing: `createDesigner({ routing: ['gemini'] })` and pass `agents` to the department.

## Quick start
Needs Node 22+ and `OPENROUTER_API_KEY` in the server environment (or explicitly approved unbilled Gemini).

```js
import { createDevelopmentDepartment } from './src/departments/development/index.js';
const dept = createDevelopmentDepartment();
const id = dept.createRun({
  projectId: 'demo',
  constraints: { frontend: 'vanilla', backend: 'node', database: 'sqlite' },
  tasks: [{ agent: 'database', title: 'Todo storage' }, { agent: 'backend', title: 'Todo API' }, { agent: 'frontend', title: 'Todo UI' }]
});
console.log(await dept.execute(id));
console.log(dept.artifacts(id));
```

## Tests
`node --test src/departments/development/tests/*.test.js`

The tests script the AI transport. **No live AI call has been made**, so output quality with real
models is untested.

## Free tier
- Only OpenRouter (the platform's `openrouter/free` client, which rejects non-zero cost) and Gemini are accepted.
- Gemini cannot report whether billing is on. Gemini is disabled by default in the platform factory. Set `allowGeminiFreeTier: true` only after verifying the Google project has no billing.
- A normal run is 4 calls; repairs add up to 2 per task and per integration pass.
- When all routed providers fail, the run becomes `PAUSED`. Call `resume(runId)` later; completed tasks are kept.
  It does not resume by itself. Gemini hides its error cause, so a Gemini quota shows as `PROVIDERS_UNAVAILABLE`.

## Limits
- Generated code is never executed here. Run it through the platform's QA and sandbox.
- JavaScript and JSON are syntax checked. **JSX is not** (no parser), and no React build step is included.
- SQL receives a static policy scan only; schema execution and proof belong in the isolated QA environment.
- Dependency checks cover imports, local files and `package.json` names, not versions or vulnerabilities.
- The department does not write the generated project's tests.
- Runs live in memory unless you pass a `store` (`FileRunStore`). Render's free disk is wiped on redeploy.

## Platform rollout
This department is staged as an opt-in module. The existing CEO build pipeline is unchanged. Do not enable it for production jobs until the QA department can generate and execute required tests and release evidence.
