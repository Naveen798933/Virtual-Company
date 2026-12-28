// Integration tests. The AI transport is scripted; everything else is the real module
// wired to the platform's real CEOAgent, FreeRoleRouter, EventBus and SandboxExecutor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CEOAgent } from '../../../agents/ceoAgent.js';
import { FreeRoleRouter } from '../../../llm/freeRoleRouter.js';
import { EventBus } from '../../../core/eventBus.js';
import { SandboxExecutor } from '../../../sandbox/sandboxExecutor.js';
import { createDevelopmentDepartment, DevelopmentDepartment, FreeGateway, FileRunStore, tasksFromCeoPlan, constraintsFromProject, writeToSandbox, validateProject, ArtifactStore, normalizeConstraints } from '../index.js';

const file = (p, content) => ({ path: p, content });
const good = {
  DESIGNER: { files: [file('public/styles.css', ':root{--accent:#46f}'), file('design/spec.md', 'List screen')], messages: [{ to: 'frontend', content: 'use #list' }] },
  DATABASE: { files: [file('db/schema.sql', 'CREATE TABLE IF NOT EXISTS todos(id INTEGER PRIMARY KEY, title TEXT NOT NULL);')], messages: [{ to: 'backend', content: 'table todos' }] },
  BACKEND: { files: [file('src/server/index.js', "import http from 'node:http';\nhttp.createServer((q,s)=>s.end('[]')).listen(process.env.PORT||3000);"), file('docs/api.md', 'GET /todos')] },
  FRONTEND: { files: [file('public/index.html', '<link href="styles.css" rel="stylesheet"><ul id="list"></ul><script type="module" src="app.js"></script>'), file('public/app.js', "fetch('/todos').then(r=>r.json());")] }
};
function scripted(replies = good, seen = []) {
  const counts = {};
  const generate = async params => {
    seen.push(params);
    const entry = replies[params.role];
    const i = counts[params.role] = (counts[params.role] ?? -1) + 1;
    const reply = Array.isArray(entry) ? entry[Math.min(i, entry.length - 1)] : entry;
    if (reply instanceof Error) throw reply;
    return { text: typeof reply === 'string' ? reply : JSON.stringify(reply), tokensUsed: 100, provider: 'scripted', modelUsed: 'scripted', costUsd: 0 };
  };
  return { apiKey: 'test-key', simulationMode: false, generate };
}
const router = client => new FreeRoleRouter({ gemini: client, openrouter: client, simulationMode: false });
const stack = { backend: 'node', database: 'sqlite' };
const allTasks = ['frontend', 'backend', 'database', 'designer'].map(agent => ({ agent, title: 'Todo app' }));
const make = client => new DevelopmentDepartment({ gateway: new FreeGateway({ clients: { gemini: client, openrouter: client } }) });

test('CEO plan drives all four agents, which share files and messages', async () => {
  const seen = [], eventBus = new EventBus(), events = [];
  eventBus.on?.('DEV_DEPARTMENT', e => events.push(e));
  const reqLock = { explicitRequirements: [{ id: 'R1', category: 'UI', text: 'Show todos' }, { id: 'R2', category: 'DATABASE', text: 'Store todos in SQLite' }], explicitExclusions: [] };
  const project = { name: 'Todo', description: 'Todo app with a Node backend and SQLite' };
  const plan = await new CEOAgent({ eventBus }).planProject({ projectId: 'p1', tenantId: 't1', reqLock, teamRoles: ['DESIGNER', 'DATABASE'] });
  const constraints = constraintsFromProject(project, reqLock);
  assert.deepEqual([constraints.backend, constraints.database], ['node', 'sqlite']);
  const dept = createDevelopmentDepartment({ router: router(scripted(good, seen)), eventBus });
  const id = dept.createRun({ projectId: 'p1', tenantId: 't1', tasks: tasksFromCeoPlan(plan, reqLock, project, constraints), constraints });
  const result = await dept.execute(id);
  assert.equal(result.status, 'COMPLETED', JSON.stringify(result.errors));
  assert.deepEqual(seen.map(s => s.role), ['DESIGNER', 'DATABASE', 'BACKEND', 'FRONTEND']);
  assert.equal(new Set(seen.map(s => s.systemPrompt)).size, 4);
  assert.match(seen[2].userMessage, /table todos/);
  assert.match(seen[3].userMessage, /GET \/todos/);
  assert.equal(result.usage.total, 400);
  const handoffs = events.filter(e => e.payload.phase === 'HANDOFF').map(e => e.payload);
  assert.ok(handoffs.some(e => e.fromRole === 'DESIGNER' && e.toRole === 'FRONTEND'));
  assert.ok(handoffs.some(e => e.fromRole === 'DATABASE' && e.toRole === 'BACKEND'));
  assert.ok(handoffs.every(e => e.projectId === 'p1' && e.tenantId === 't1'));
  assert.doesNotMatch(JSON.stringify(handoffs), /use #list|table todos/);
  assert.ok(dept.logs(id).some(l => l.event === 'RUN_COMPLETED'));

  const root = await mkdtemp(path.join(os.tmpdir(), 'devdept-sbx-'));
  try {
    const sandbox = new SandboxExecutor(root);
    const written = writeToSandbox(sandbox, 'p1', dept.artifacts(id));
    assert.ok(written.includes('public/index.html'));
    assert.match(sandbox.readFileSafely('p1', 'db/schema.sql'), /todos/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('quota exhaustion pauses, survives a restart and resumes without repeating work', async () => {
  const seen = [], dir = await mkdtemp(path.join(os.tmpdir(), 'devdept-run-'));
  try {
    const replies = { ...good, BACKEND: [new Error('OpenRouter HTTP 429'), good.BACKEND] };
    const client = scripted(replies, seen);
    const only = () => new FreeGateway({ clients: { openrouter: client } });
    const store = new FileRunStore(dir);
    const first = new DevelopmentDepartment({ gateway: only(), store });
    const id = first.createRun({ projectId: 'p', tasks: allTasks, constraints: stack });
    const paused = await first.execute(id);
    assert.equal(paused.status, 'PAUSED');
    assert.equal(paused.pause.reason, 'QUOTA_EXHAUSTED');
    assert.ok(Date.parse(paused.pause.resumeAfter) > Date.now());
    const calls = seen.length;
    assert.equal((await first.execute(id)).status, 'PAUSED');
    assert.equal(seen.length, calls, 'no provider calls during the cooldown');
    const second = new DevelopmentDepartment({ gateway: only(), store });
    second.restore(await store.load(id));
    assert.equal((await second.resume(id)).status, 'COMPLETED');
    assert.equal(seen.filter(s => s.role === 'DESIGNER').length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('simulated output is refused and secrets are redacted', async () => {
  const sim = { generate: async () => ({ text: '{}', provider: 'simulation_fallback', simulated: true }) };
  const leaky = { generate: async () => { throw new Error('bad key=AIzaSyA1234567890abcdefghijk'); } };
  const dept = new DevelopmentDepartment({ gateway: new FreeGateway({ clients: { gemini: sim, openrouter: leaky } }) });
  const id = dept.createRun({ projectId: 'p', tasks: [{ agent: 'frontend', title: 'x' }] });
  const result = await dept.execute(id);
  assert.equal(result.status, 'PAUSED');
  assert.equal(result.files.length, 0);
  assert.doesNotMatch(JSON.stringify([result, dept.logs(id)]), /AIzaSy/);
  assert.throws(() => new FreeGateway({ clients: { openai: leaky } }), /free providers/);
});

test('invalid output is sent back for repair; ownership and dependencies are enforced', async () => {
  const seen = [];
  const bad = { files: [file('public/app.js', "import axios from 'axios';\nconst x = ;")] };
  const theft = { files: [file('src/server/index.js', 'export default 1;')] };
  const dept = make(scripted({ FRONTEND: ['not json', theft, bad] }, seen));
  const id = dept.createRun({ projectId: 'p', tasks: [{ agent: 'frontend', title: 'x' }] });
  const failed = await dept.execute(id);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.files.length, 0);
  assert.match(seen[2].userMessage, /may not write/);
  assert.match(failed.errors[0].message, /axios/);
});

test('targeted modification and debugging edit only the named text', async () => {
  const replies = { ...good, FRONTEND: [good.FRONTEND, { edits: [{ path: 'public/app.js', find: "'/todos'", replace: "'/api/todos'" }] }] };
  const dept = make(scripted(replies));
  const id = dept.createRun({ projectId: 'p', tasks: allTasks, constraints: stack });
  await dept.execute(id);
  const before = dept.artifacts(id);
  const result = await dept.change(id, { instruction: 'Fix URL', errorLog: 'GET /todos 404 at public/app.js:1' });
  assert.equal(result.status, 'COMPLETED', JSON.stringify(result.errors));
  const after = dept.artifacts(id);
  assert.match(after['public/app.js'], /\/api\/todos/);
  assert.equal(after['public/styles.css'], before['public/styles.css']);
});

test('broken references across agents are repaired at integration', async () => {
  const html = { files: [file('public/index.html', '<script src="missing.js"></script>')] };
  const fix = { files: [file('public/missing.js', 'console.log(1);')] };
  const dept = make(scripted({ FRONTEND: [html, fix] }));
  const id = dept.createRun({ projectId: 'p', tasks: [{ agent: 'frontend', title: 'x' }] });
  const result = await dept.execute(id);
  assert.equal(result.status, 'COMPLETED', JSON.stringify(result.errors));
  assert.ok(result.tasks.some(t => t.mode === 'debug'));
});

test('stack rules and SQL safety', async () => {
  assert.throws(() => normalizeConstraints({ database: 'sqlite' }), /needs a backend/);
  assert.throws(() => normalizeConstraints({ frontend: 'vue' }), /Unsupported/);
  const c = normalizeConstraints({ backend: 'express', database: 'sqlite' });
  const evil = await validateProject(new ArtifactStore([file('db/x.sql', "ATTACH 'x.db' AS x;")]), c);
  assert.match(evil.errors[0].message, /Forbidden/);
  const undeclared = await validateProject(new ArtifactStore([file('src/server/a.js', "import express from 'express';")]), c);
  assert.match(undeclared.errors[0].message, /package.json is required/);
  assert.throws(() => new ArtifactStore().apply('x', { files: [file('../../etc/a.js', '')] }, () => true), /Rejected/);
  const pg = await validateProject(new ArtifactStore([file('db/s.sql', 'CREATE TABLE a(id serial PRIMARY KEY);')]), normalizeConstraints({ backend: 'node', database: 'postgresql' }));
  assert.equal(pg.errors.length, 0);
  assert.match(pg.warnings[0], /PostgreSQL/);
});

test('events reach the platform bus and an exhausted budget pauses the run', async () => {
  const eventBus = new EventBus(), used = [];
  let affordable = true;
  const budgetManager = { canAfford: async () => affordable, recordUsage: async (id, u) => { used.push(u); affordable = false; } };
  const dept = createDevelopmentDepartment({ router: router(scripted()), eventBus, budgetManager });
  const id = dept.createRun({ projectId: 'p', tasks: allTasks, constraints: stack });
  const result = await dept.execute(id);
  assert.equal(result.status, 'PAUSED');
  assert.equal(result.pause.reason, 'BUDGET_EXHAUSTED');
  assert.equal(used.length, 1);
  assert.ok(eventBus.getHistory(20).some(e => e.type === 'DEV_DEPARTMENT'));
});

test('factory refuses simulation and unverified Gemini billing by default', () => {
  const client = scripted();
  assert.throws(() => FreeGateway.fromRouter(new FreeRoleRouter({ gemini: client, openrouter: client, simulationMode: true })), /Simulation mode/);
  const geminiOnly = new FreeRoleRouter({ gemini: client, openrouter: { apiKey: null }, simulationMode: false });
  assert.throws(() => FreeGateway.fromRouter(geminiOnly), /No live free provider/);
  assert.ok(FreeGateway.fromRouter(geminiOnly, { allowGeminiFreeTier: true }).clients.gemini);
});

test('artefact paths and aggregate sizes remain bounded', () => {
  const artifacts = new ArtifactStore();
  for (const name of ['public/../public/file.js', 'C:/file.js', '../outside.js']) {
    assert.throws(() => artifacts.apply('frontend', { files: [file(name, '')] }, () => true), /Rejected/);
  }
  assert.throws(() => artifacts.apply('frontend', { files: Array.from({length: 101}, (_, i) => file('public/file' + i + '.js', '')) }, () => true), /Artifact budget exceeded/);
  assert.equal(artifacts.list().length, 0);
});

test('remote assets and SQL host access are rejected; SQL runtime proof is deferred', async () => {
  const html = new ArtifactStore([file('public/index.html', '<script src="https://example.invalid/app.js"></script>')]);
  const a = await validateProject(html, normalizeConstraints());
  assert.match(a.errors[0].message, /External assets/);
  const c = normalizeConstraints({ backend: 'node', database: 'sqlite' });
  const schema = new ArtifactStore([file('db/schema.sql', 'CREATE TABLE todos(id INTEGER PRIMARY KEY);')]);
  const result = await validateProject(schema, c);
  assert.equal(result.errors.length, 0);
  assert.match(result.warnings[0], /runtime NOT verified/);
});
