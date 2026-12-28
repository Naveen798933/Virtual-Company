import { randomUUID } from 'node:crypto';
import { createDesigner } from './agents/uiuxDesigner.js';
import { createFrontend } from './agents/frontendDeveloper.js';
import { createBackend } from './agents/backendDeveloper.js';
import { createDatabase } from './agents/databaseEngineer.js';
import { parseReply } from './agents/baseAgent.js';
import { ArtifactStore } from './core/artifacts.js';
import { normalizeConstraints } from './core/constraints.js';
import { validateProject } from './core/validators.js';
import { DepartmentError, ProviderPausedError } from './core/errors.js';

// Dependency order: each agent can read what earlier agents produced.
export const PIPELINE = Object.freeze(['designer', 'database', 'backend', 'frontend']);
const now = () => new Date().toISOString();

export class DevelopmentDepartment {
  constructor({ gateway, agents, maxRepairs = 2, hooks = {}, store = null, validatorOptions } = {}) {
    if (!gateway?.generate) throw new TypeError('A gateway is required');
    this.gateway = gateway; this.hooks = hooks; this.store = store; this.maxRepairs = maxRepairs; this.validatorOptions = validatorOptions;
    this.agents = Object.fromEntries((agents || [createDesigner(), createDatabase(), createBackend(), createFrontend()]).map(a => [a.id, a]));
    this.runs = new Map();
    this.active = new Set();
  }

  createRun({ projectId, tenantId = 'tenant-default', tasks, constraints }) {
    if (!projectId || !Array.isArray(tasks) || !tasks.length) throw new DepartmentError('BAD_REQUEST', 'projectId and at least one task are required');
    const c = normalizeConstraints(constraints);
    const seen = new Set();
    const list = tasks.map(t => {
      if (!this.agents[t.agent]) throw new DepartmentError('BAD_TASK', 'Unknown agent: ' + t.agent);
      if (t.agent === 'database' && c.database === 'none') throw new DepartmentError('BAD_TASK', 'A database task needs constraints.database');
      if (t.agent === 'backend' && c.backend === 'none') throw new DepartmentError('BAD_TASK', 'A backend task needs constraints.backend');
      const id = t.id || randomUUID();
      if (seen.has(id)) throw new DepartmentError('BAD_TASK', 'Duplicate task id: ' + id);
      seen.add(id);
      return { id, agent: t.agent, mode: t.mode || 'build', title: String(t.title || 'Untitled task'), requirements: t.requirements || [], errorLog: t.errorLog ? String(t.errorLog).slice(-6000) : undefined, status: 'PENDING', attempts: 0, tokensUsed: 0, error: null };
    });
    list.sort((a, b) => PIPELINE.indexOf(a.agent) - PIPELINE.indexOf(b.agent));
    const run = { id: randomUUID(), projectId, tenantId, constraints: c, status: 'QUEUED', tasks: list, messages: [], logs: [], files: new ArtifactStore(), usage: { total: 0, byAgent: {}, byProvider: {} }, warnings: [], errors: [], pause: null, createdAt: now() };
    this.runs.set(run.id, run);
    this.#log(run, 'RUN_CREATED', `${list.length} task(s)`);
    return run.id;
  }

  /** Runs or resumes a run. Completed tasks are never repeated. */
  async execute(runId) {
    const run = this.#run(runId);
    if (this.active.has(runId)) throw new DepartmentError('BUSY', 'Run is already executing');
    if (run.status === 'COMPLETED') return this.status(runId);
    if (run.pause?.resumeAfter && Date.now() < Date.parse(run.pause.resumeAfter)) return this.status(runId);
    this.active.add(runId);
    run.status = 'RUNNING'; run.pause = null; run.errors = [];
    try {
      for (const task of run.tasks) {
        if (task.status === 'COMPLETED') continue;
        await this.#runTask(run, task);
        await this.#save(run);
      }
      await this.#integrate(run);
    } catch (err) {
      const task = run.tasks.find(t => t.status === 'RUNNING');
      if (err instanceof ProviderPausedError || err.code === 'BUDGET_EXHAUSTED' || err.name === 'BudgetExceededError') {
        if (task) task.status = 'PAUSED';
        run.status = 'PAUSED';
        run.pause = { reason: err.code || 'BUDGET_EXHAUSTED', message: err.message, resumeAfter: err.retryAfterMs ? new Date(Date.now() + err.retryAfterMs).toISOString() : null };
        this.#log(run, 'PAUSED', err.message, task);
      } else {
        if (task) { task.status = 'FAILED'; task.error = err.message; }
        run.status = 'FAILED';
        run.errors.push({ code: err.code || 'ERROR', message: err.message, taskId: task?.id });
        this.#log(run, 'FAILED', err.message, task);
      }
    } finally { this.active.delete(runId); }
    await this.#save(run);
    return this.status(runId);
  }

  /** Clears the cooldown, e.g. after a new free quota window starts. */
  resume(runId) { const run = this.#run(runId); run.pause = null; return this.execute(runId); }

  /** Targeted change or bug fix on a finished run. */
  async change(runId, { agent, instruction, errorLog, readOnlyQa }) {
    const run = this.#run(runId);
    if (this.active.has(runId) || !['COMPLETED', 'FAILED'].includes(run.status)) throw new DepartmentError('BUSY', 'Only a finished run can be changed');
    const owner = agent || this.#ownerOf(run, errorLog || instruction);
    if (!this.agents[owner]) throw new DepartmentError('BAD_TASK', 'Unknown agent: ' + owner);
    run.tasks.push({ id: randomUUID(), agent: owner, mode: errorLog ? 'debug' : 'modify', title: String(instruction || 'Fix the reported error'), requirements: [], errorLog: errorLog ? String(errorLog).slice(-6000) : undefined, ...(readOnlyQa?{readOnlyQa:structuredClone(readOnlyQa)}:{}), status: 'PENDING', attempts: 0, tokensUsed: 0, error: null });
    // Drop tasks that never finished, so an old failure does not block the fix.
    run.tasks = run.tasks.filter(t => ['COMPLETED', 'PENDING'].includes(t.status));
    run.status = 'QUEUED';
    return this.execute(runId);
  }

  status(runId) {
    const run = this.#run(runId);
    return structuredClone({ runId: run.id, projectId: run.projectId, status: run.status, pause: run.pause, tasks: run.tasks, usage: run.usage, warnings: run.warnings, errors: run.errors, messages: run.messages, files: run.files.list().map(f => ({ path: f.path, owner: f.owner, version: f.version })) });
  }
  logs(runId) { return structuredClone(this.#run(runId).logs); }
  artifacts(runId) { return this.#run(runId).files.toObject(); }

  serialize(runId) { const run = this.#run(runId); return { ...structuredClone({ ...run, files: undefined }), files: run.files.list() }; }
  restore(data) {
    const run = { ...structuredClone(data), files: new ArtifactStore(data.files) };
    if (run.status === 'RUNNING') { run.status = 'PAUSED'; run.tasks.forEach(t => { if (t.status === 'RUNNING') t.status = 'PAUSED'; }); }
    this.runs.set(run.id, run);
    return run.id;
  }

  async #runTask(run, task) {
    const agent = this.agents[task.agent];
    task.status = 'RUNNING';
    this.#log(run, 'TASK_STARTED', task.title, task);
    let feedback, previousModel;
    for (let attempt = 1; attempt <= this.maxRepairs + 1; attempt++) {
      await this.hooks.beforeCall?.({ run, task });
      task.attempts++;
      const { response } = await agent.execute({
        mode: task.mode, constraints: run.constraints, artifacts: run.files, feedback, previousModel,
        task: { title: task.title, requirements: task.requirements, errorLog: task.errorLog, ...(task.readOnlyQa?{readOnlyQa:task.readOnlyQa}:{}) },
        inbox: run.messages.filter(m => m.to === agent.id)
      }, this.gateway);
      previousModel=response.modelUsed;
      await this.#meter(run, task, response);
      const snapshot = run.files;
      try {
        const reply = parseReply(response.text);
        const draft = new ArtifactStore(snapshot.list());
        const touched = draft.apply(agent.id, reply, p => agent.owns(p, run.constraints));
        const { errors } = await validateProject(draft, run.constraints, this.validatorOptions);
        // Assets another agent has yet to create are checked at integration.
        const mine = errors.filter(e => touched.includes(e.file) && !/^(Unresolved local import|Missing referenced asset)/.test(e.message));
        if (mine.length) { feedback = mine.map(e => e.file + ': ' + e.message); this.#log(run, 'VALIDATION_FAILED', feedback.join(' | '), task); continue; }
        run.files = draft;
        for (const m of reply.messages) if (this.agents[m.to] && m.to !== agent.id) {
          run.messages.push({ id: randomUUID(), from: agent.id, to: m.to, content: String(m.content).slice(0, 4000), at: now() });
          try { this.hooks.onEvent?.({event:'HANDOFF',message:agent.id+' → '+m.to,agent:agent.id,fromRole:agent.ceoRole,toRole:this.agents[m.to].ceoRole,runId:run.id,projectId:run.projectId,tenantId:run.tenantId,taskId:task.id}); } catch {}
        }
        task.status = 'COMPLETED'; task.summary = reply.summary; task.error = null;
        this.#log(run, 'TASK_COMPLETED', touched.join(', '), task);
        return;
      } catch (err) {
        if (!(err instanceof DepartmentError)) throw err;
        feedback = [err.message];
        this.#log(run, 'REPLY_REJECTED', err.message, task);
      }
    }
    throw new DepartmentError('AGENT_FAILED', `${agent.name} could not produce valid output: ${feedback.join(' | ')}`);
  }

  /** Cross-agent dependency check; the owning agent repairs what is broken. */
  async #integrate(run) {
    for (let round = 0; ; round++) {
      const { errors, warnings } = await validateProject(run.files, run.constraints, this.validatorOptions);
      run.warnings = warnings;
      if (!errors.length) break;
      if (round >= this.maxRepairs) throw new DepartmentError('INTEGRATION_FAILED', errors.map(e => e.file + ': ' + e.message).join(' | '));
      const owner = run.files.get(errors[0].file)?.owner || this.#ownerOf(run, errors[0].file);
      const task = { id: randomUUID(), agent: owner, mode: 'debug', title: 'Fix integration errors', requirements: [], errorLog: errors.map(e => e.file + ': ' + e.message).join('\n').slice(-6000), status: 'PENDING', attempts: 0, tokensUsed: 0, error: null };
      run.tasks.push(task);
      await this.#runTask(run, task);
    }
    run.status = 'COMPLETED';
    this.#log(run, 'RUN_COMPLETED', `${run.files.list().length} file(s)`);
  }

  #ownerOf(run, text = '') {
    const hit = run.files.list().find(f => String(text).includes(f.path));
    if (hit) return hit.owner;
    if (/sql|schema|table|column/i.test(text) && run.constraints.database !== 'none') return 'database';
    if (/server|api|route|endpoint|status 5\d\d/i.test(text) && run.constraints.backend !== 'none') return 'backend';
    if (/colou?r|layout|css|design|style/i.test(text)) return 'designer';
    return 'frontend';
  }

  async #meter(run, task, response) {
    task.tokensUsed += response.tokensUsed;
    run.usage.total += response.tokensUsed;
    run.usage.byAgent[task.agent] = (run.usage.byAgent[task.agent] || 0) + response.tokensUsed;
    run.usage.byProvider[response.provider] = (run.usage.byProvider[response.provider] || 0) + response.tokensUsed;
    this.#log(run, 'MODEL_REPLY', `${response.provider} ${response.modelUsed || ''} ${response.tokensUsed} tokens`, task);
    await this.hooks.afterCall?.({ run, task, response });
  }

  #log(run, event, message, task) {
    const entry = { at: now(), event, message: String(message).slice(0, 2000), agent: task?.agent, taskId: task?.id };
    run.logs.push(entry);
    if (run.logs.length > 1000) run.logs.shift();
    try { this.hooks.onEvent?.({ ...entry, runId: run.id, projectId: run.projectId, tenantId: run.tenantId }); } catch { /* observers cannot break a run */ }
  }
  async #save(run) { await this.store?.save(run.id, this.serialize(run.id)); }
  #run(id) { const run = this.runs.get(id); if (!run) throw new DepartmentError('NOT_FOUND', 'Unknown run: ' + id); return run; }
}
