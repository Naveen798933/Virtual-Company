import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { newDb } from 'pg-mem';

import {
  EmbeddedRedisServer,
  QueueManager,
  QueueNames,
  JobStates,
  WorkerManager
} from '../src/queue/index.js';
import { PostgresStorageAdapter } from '../src/storage/postgresAdapter.js';
import { MigrationRunner } from '../src/storage/migrations/migrationRunner.js';
import { StorageEngine } from '../src/storage/db.js';
import { SandboxExecutor } from '../src/sandbox/sandboxExecutor.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { VirtualHouseServer } from '../src/server/server.js';
import {
  ArtifactVerificationCodes,
  computeSha256,
  restoreProjectWorkspace
} from '../src/artifacts/index.js';

process.env.NODE_ENV = 'test';
process.env.SIMULATION_MODE = 'true';

/**
 * Production-equivalent PostgreSQL test pool backed by pg-mem and real v1..v11 migrations.
 */
function createPgMemPool() {
  const memDb = newDb({ noAstCoverageCheck: true });
  const rawPool = new (memDb.adapters.createPg()).Pool();

  const wrapClient = (client) => {
    const origQuery = client.query.bind(client);
    let snapshot = null;

    client.query = async (sql, params = []) => {
      if (typeof sql === 'string') {
        const trimmed = sql.trim().toUpperCase();
        if (trimmed === 'BEGIN') {
          snapshot = memDb.backup();
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'ROLLBACK') {
          if (snapshot) snapshot.restore();
          snapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if (trimmed === 'COMMIT') {
          snapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if ((trimmed.startsWith('SET') || trimmed.includes('SET_CONFIG')) && sql.includes('app.current_tenant_id')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('ROW LEVEL SECURITY') || sql.includes('POLICY')) {
          const isRls = (stmt) => {
            const stripped = stmt.replace(/--.*$/gm, '').trim().toUpperCase();
            return (stripped.includes('ROW LEVEL SECURITY') && stripped.startsWith('ALTER TABLE')) ||
              stripped.startsWith('CREATE POLICY') ||
              stripped.startsWith('DROP POLICY');
          };
          const stmts = sql.split(';')
            .map(s => s.trim())
            .filter(s => s.length > 0 && !isRls(s));
          for (const s of stmts) {
            await origQuery(s);
          }
          return { rows: [], rowCount: stmts.length };
        }
      }
      return origQuery(sql, params);
    };
    return client;
  };

  return {
    async connect() {
      const c = await rawPool.connect();
      return wrapClient(c);
    },
    async query(sql, params = []) {
      const c = await this.connect();
      try {
        return await c.query(sql, params);
      } finally {
        c.release();
      }
    },
    async end() {
      return rawPool.end();
    }
  };
}

async function setupPgStorage(tenantId = 'tenant-prod-alpha') {
  const pool = createPgMemPool();
  const runner = new MigrationRunner(pool);
  await runner.migrateUp();
  const storage = new StorageEngine({ adapter: 'postgres', pool });
  if (tenantId !== 'tenant-default') {
    await storage.createTenant({
      id: tenantId,
      name: `Workspace Tenant ${tenantId}`,
      slug: tenantId,
      plan: 'PRO'
    });
  }
  return { pool, storage };
}

async function waitForJobTerminal(queueManager, jobId, tenantId, maxPolls = 60) {
  for (let i = 0; i < maxPolls; i++) {
    await new Promise(r => setTimeout(r, 200));
    const status = await queueManager.getJobStatus(jobId, tenantId);
    if (status && (status.status === JobStates.COMPLETED || status.status === JobStates.FAILED)) {
      return status;
    }
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe('Artifact Persistence Verification, Controlled Recovery & BullMQ Integration Suite', { timeout: 120000 }, () => {
  const REDIS_PORT = 6399;
  const redisServer = new EmbeddedRedisServer({ port: REDIS_PORT, password: 'testArtifactRedisPass' });
  const redisConfig = { host: '127.0.0.1', port: REDIS_PORT, password: 'testArtifactRedisPass' };
  let tmpRoot;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bullmq-artifact-suite-'));
    await redisServer.start();
  });

  after(async () => {
    await redisServer.stop();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  test('1. Confirms file-entrypoint Node runtime has no globalThis.fs yet BullMQ Orchestrator persists all 14+ SHA-256 verified artifacts in Postgres', async () => {
    // Part A: Spawn real file-entrypoint Node child process (identical to Docker CMD node src/server/server.js)
    const entryScript = path.join(tmpRoot, 'entrypoint_check.mjs');
    fs.writeFileSync(entryScript, `
      import { Orchestrator } from ${JSON.stringify(path.resolve('src/core/orchestrator.js'))};
      import { StorageEngine } from ${JSON.stringify(path.resolve('src/storage/db.js'))};
      import { SandboxExecutor } from ${JSON.stringify(path.resolve('src/sandbox/sandboxExecutor.js'))};
      import assert from 'node:assert/strict';

      // Prove why pre-fix eval masked the bug: file entrypoints do NOT define globalThis.fs
      assert.strictEqual(typeof globalThis.fs, 'undefined', 'File entrypoint must NOT rely on globalThis.fs');

      const storage = new StorageEngine(':memory:');
      const sandbox = new SandboxExecutor(${JSON.stringify(path.join(tmpRoot, 'subproc_ws'))}, storage);
      const orchestrator = new Orchestrator({ storage, sandbox });
      orchestrator.llm.simulationMode = true;
      storage.createProject({ id: 'proj-entry', tenantId: 'tenant-entry', name: 'Entrypoint App', budgetTokens: 120000 });
      const res = await orchestrator.buildProjectAutonomous('proj-entry', { fastMode: true, tenantId: 'tenant-entry' });
      const arts = storage.listArtifactRecords('proj-entry', 'tenant-entry', { fileType: 'CODE' });
      console.log(JSON.stringify({ verified: res.artifactVerification.verified, persistedCount: arts.length, expectedCount: res.artifactVerification.expectedCount }));
    `, 'utf8');

    const nodeBin = fs.existsSync(path.resolve('bin/node')) ? path.resolve('bin/node') : process.execPath;
    const sub = spawnSync(nodeBin, [entryScript], {
      env: { ...process.env, NODE_ENV: 'test', SIMULATION_MODE: 'true', DATABASE_ADAPTER: 'sqlite' },
      encoding: 'utf8'
    });
    assert.strictEqual(sub.status, 0, `File-entrypoint child must exit 0, got stderr: ${sub.stderr}`);
    const lastJsonLine = sub.stdout.trim().split('\n').pop();
    const parsedSub = JSON.parse(lastJsonLine);
    assert.strictEqual(parsedSub.verified, true);
    assert.strictEqual(parsedSub.persistedCount, parsedSub.expectedCount);
    assert.ok(parsedSub.persistedCount >= 14, `Expected >=14 artifacts, got ${parsedSub.persistedCount}`);

    // Part B: Full BullMQ WorkerManager + Postgres (pg-mem v1..v11) E2E pipeline
    const tenantId = 'tenant-prod-alpha';
    const { pool, storage } = await setupPgStorage(tenantId);
    const workspacesDir = path.join(tmpRoot, 'ws-1');
    const sandbox = new SandboxExecutor(workspacesDir, storage);
    const orchestrator = new Orchestrator({ storage, sandbox });
    orchestrator.llm.simulationMode = true;

    const queueManager = new QueueManager({ storage, redisConfig, prefix: 'art-t1' });
    const workerManager = new WorkerManager({ storage, orchestrator, redisConfig, prefix: 'art-t1', concurrency: 1 });

    try {
      const project = await storage.createProject({
        id: 'proj-bullmq-pg',
        tenantId,
        name: 'Task Manager API',
        description: 'Multi-user REST API and web UI',
        budgetTokens: 150000
      });

      const { job } = await queueManager.enqueueGeneration({
        projectId: project.id,
        tenantId,
        title: project.name,
        description: project.description,
        fastMode: true
      });

      const finalJob = await waitForJobTerminal(queueManager, job.id, tenantId);
      assert.strictEqual(finalJob.status, JobStates.COMPLETED);
      assert.strictEqual(finalJob.progressPct, 100);
      assert.ok(Array.isArray(finalJob.resultPayload.filesCreated) && finalJob.resultPayload.filesCreated.length >= 14);
      assert.strictEqual(finalJob.resultPayload.artifactVerification.verified, true);
      assert.strictEqual(finalJob.resultPayload.artifactVerification.persistedCount, finalJob.resultPayload.artifactVerification.expectedCount);
      assert.strictEqual(finalJob.resultPayload.artifactVerification.tenantId, tenantId);

      // Verify DB read-back across all persisted artifacts + SHA-256 + tenant ownership + approval
      const persisted = await storage.listArtifactRecords(project.id, null, { fileType: 'CODE' });
      const diskFiles = sandbox.listFiles(project.id).filter(f => !path.basename(f).startsWith('.env') && !f.startsWith('.git/'));
      assert.strictEqual(persisted.length, diskFiles.length, 'DB artifact count must match persistable workspace count');
      assert.ok(persisted.length >= 14);

      for (const rec of persisted) {
        assert.strictEqual(rec.tenant_id, tenantId, `Artifact ${rec.file_path} must belong to ${tenantId}`);
        const diskContent = fs.readFileSync(path.join(sandbox.getProjectWorkspace(project.id), rec.file_path), 'utf8');
        const expectedSha = computeSha256(diskContent);
        assert.strictEqual(rec.file_hash, expectedSha);
        assert.strictEqual(computeSha256(rec.content), expectedSha);
      }

      const approvals = await storage.listApprovals(project.id, 'PENDING', tenantId);
      assert.strictEqual(approvals.length, 1, 'Deployment approval must exist with matching tenantId');
      assert.strictEqual(approvals[0].tenant_id, tenantId);

      // Verify BudgetManager logged real percentages instead of NaN%
      const logs = await storage.getAuditLogs(project.id, 100, tenantId);
      const tokenLogs = logs.filter(l => l.event_type === 'TOKEN_USAGE');
      assert.ok(tokenLogs.length >= 4);
      for (const tl of tokenLogs) {
        assert.ok(!tl.details.includes('NaN%'), `TOKEN_USAGE log must not contain NaN%: ${tl.details}`);
      }
    } finally {
      await workerManager.close();
      await queueManager.close();
      await pool.end();
    }
  });

  test('2. Blocks COMPLETED status and deployment approval when 0 artifacts are persisted', async () => {
    const tenantId = 'tenant-zero-gate';
    const { pool, storage } = await setupPgStorage(tenantId);
    const sandbox = new SandboxExecutor(path.join(tmpRoot, 'ws-2'), storage);

    // Intercept saveArtifactRecord to drop all writes without throwing (simulating silent zero-write failure)
    storage.saveArtifactRecord = async () => null;

    const orchestrator = new Orchestrator({ storage, sandbox });
    orchestrator.llm.simulationMode = true;
    const queueManager = new QueueManager({ storage, redisConfig, prefix: 'art-t2' });
    const workerManager = new WorkerManager({ storage, orchestrator, redisConfig, prefix: 'art-t2' });

    try {
      const project = await storage.createProject({ id: 'proj-zero-gate', tenantId, name: 'Zero Gate App', budgetTokens: 150000 });
      const { job } = await queueManager.enqueueGeneration({
        projectId: project.id,
        tenantId,
        title: project.name,
        fastMode: true,
        maxRetries: 1
      });

      const finalJob = await waitForJobTerminal(queueManager, job.id, tenantId);
      assert.strictEqual(finalJob.status, JobStates.FAILED, 'Job must be FAILED, never COMPLETED when 0 artifacts persist');
      assert.match(finalJob.errorMessage, /Artifact persistence gate failed|ZERO_PERSISTED/i);

      const updatedProject = await storage.getProject(project.id);
      assert.strictEqual(updatedProject.status, 'FAILED', 'Project status must be FAILED');

      const approvals = await storage.listApprovals(project.id);
      assert.strictEqual(approvals.length, 0, 'Zero deployment approvals must be created on persistence failure');
    } finally {
      await workerManager.close();
      await queueManager.close();
      await pool.end();
    }
  });

  test('3. Controlled recovery recovers partial persistence failure before completing job and creating approval', async () => {
    const tenantId = 'tenant-recover-ok';
    const { pool, storage } = await setupPgStorage(tenantId);
    const sandbox = new SandboxExecutor(path.join(tmpRoot, 'ws-3'), storage);

    // Fail package.json on initial attempts (more than per-file retry=0), then allow controlled recovery pass to succeed
    const origSave = storage.saveArtifactRecord.bind(storage);
    let pkgSaveCalls = 0;
    storage.saveArtifactRecord = async (record) => {
      if (record.filePath === 'package.json') {
        pkgSaveCalls++;
        if (pkgSaveCalls <= 1) {
          const err = new Error('SQLITE_BUSY: temporary lock on package.json');
          err.code = 'SQLITE_BUSY';
          throw err;
        }
      }
      return origSave(record);
    };

    const orchestrator = new Orchestrator({ storage, sandbox });
    orchestrator.llm.simulationMode = true;

    const events = [];
    orchestrator.eventBus.subscribeAll((evt) => events.push(evt));

    const queueManager = new QueueManager({ storage, redisConfig, prefix: 'art-t3' });
    const workerManager = new WorkerManager({ storage, orchestrator, redisConfig, prefix: 'art-t3' });

    // Force initial pass to use 0 per-file retries so partial state triggers controlled recovery pass cleanly
    const origBuild = orchestrator.buildProjectAutonomous.bind(orchestrator);
    orchestrator.buildProjectAutonomous = (pid, opts = {}) => origBuild(pid, {
      ...opts,
      maxArtifactFileRetries: 0,
      maxArtifactRecoveryPasses: 2,
      artifactRecoveryDelayMs: 5
    });

    try {
      const project = await storage.createProject({ id: 'proj-recover-ok', tenantId, name: 'Recovery Pass App', budgetTokens: 150000 });
      const { job } = await queueManager.enqueueGeneration({
        projectId: project.id,
        tenantId,
        title: project.name,
        fastMode: true
      });

      const finalJob = await waitForJobTerminal(queueManager, job.id, tenantId);
      assert.strictEqual(finalJob.status, JobStates.COMPLETED);

      const startedEvts = events.filter(e => e.type === 'ARTIFACT_RECOVERY_STARTED');
      const succeededEvts = events.filter(e => e.type === 'ARTIFACT_RECOVERY_SUCCEEDED');
      assert.ok(startedEvts.length >= 1, 'Controlled recovery must emit ARTIFACT_RECOVERY_STARTED');
      assert.strictEqual(succeededEvts.length, 1, 'Controlled recovery must emit ARTIFACT_RECOVERY_SUCCEEDED');

      const artifacts = await storage.listArtifactRecords(project.id, tenantId, { fileType: 'CODE' });
      assert.ok(artifacts.length >= 14);
      assert.ok(artifacts.some(a => a.file_path === 'package.json'), 'Recovered required file package.json must be present');

      const approvals = await storage.listApprovals(project.id, 'PENDING', tenantId);
      assert.strictEqual(approvals.length, 1);
    } finally {
      await workerManager.close();
      await queueManager.close();
      await pool.end();
    }
  });

  test('4. Unrecoverable partial persistence rolls back partial writes, blocks COMPLETED and blocks deployment approval', async () => {
    const tenantId = 'tenant-partial-fail';
    const { pool, storage } = await setupPgStorage(tenantId);
    const sandbox = new SandboxExecutor(path.join(tmpRoot, 'ws-4'), storage);

    const origSave = storage.saveArtifactRecord.bind(storage);
    storage.saveArtifactRecord = async (record) => {
      if (record.filePath.startsWith('src/')) {
        throw new Error('SQLITE_READONLY: read-only storage failure on src file');
      }
      return origSave(record);
    };

    const orchestrator = new Orchestrator({ storage, sandbox });
    orchestrator.llm.simulationMode = true;
    const events = [];
    orchestrator.eventBus.subscribeAll((evt) => events.push(evt));

    const queueManager = new QueueManager({ storage, redisConfig, prefix: 'art-t4' });
    const workerManager = new WorkerManager({ storage, orchestrator, redisConfig, prefix: 'art-t4' });

    try {
      const project = await storage.createProject({ id: 'proj-partial-fail', tenantId, name: 'Partial Fail App', budgetTokens: 150000 });
      const { job } = await queueManager.enqueueGeneration({
        projectId: project.id,
        tenantId,
        title: project.name,
        fastMode: true
      });

      const finalJob = await waitForJobTerminal(queueManager, job.id, tenantId);
      assert.strictEqual(finalJob.status, JobStates.FAILED, 'Unrecoverable partial persistence must FAIL BullMQ job');

      assert.ok(events.some(e => e.type === 'ARTIFACT_RECOVERY_FAILED'), 'Must emit ARTIFACT_RECOVERY_FAILED');

      // Ensure partial artifacts from this failed job were quarantined/rolled back
      const activeArtifacts = await storage.listArtifactRecords(project.id, tenantId, { fileType: 'CODE' });
      assert.strictEqual(activeArtifacts.length, 0, 'Partial artifacts from failed run must be rolled back (soft-deleted)');

      const projectRow = await storage.getProject(project.id);
      assert.strictEqual(projectRow.status, 'FAILED');

      const approvals = await storage.listApprovals(project.id);
      assert.strictEqual(approvals.length, 0, 'Zero approvals permitted when partial persistence fails');
    } finally {
      await workerManager.close();
      await queueManager.close();
      await pool.end();
    }
  });

  test('5. Handles non-transient and transient database errors safely in BullMQ worker', async () => {
    // 5A: Transient DB failure triggers BullMQ retry and succeeds when DB stabilizes on retry
    const tenantId = 'tenant-db-err';
    const { pool, storage } = await setupPgStorage(tenantId);
    const sandbox = new SandboxExecutor(path.join(tmpRoot, 'ws-5a'), storage);

    const origSave = storage.saveArtifactRecord.bind(storage);
    let buildAttempt = 0;
    const orchestrator = new Orchestrator({ storage, sandbox });
    orchestrator.llm.simulationMode = true;
    const origBuild = orchestrator.buildProjectAutonomous.bind(orchestrator);

    orchestrator.buildProjectAutonomous = (pid, opts = {}) => {
      buildAttempt++;
      return origBuild(pid, {
        ...opts,
        maxArtifactFileRetries: 0,
        maxArtifactRecoveryPasses: 0
      });
    };

    storage.saveArtifactRecord = async (record) => {
      if (buildAttempt === 1) {
        const err = new Error('terminating connection due to administrator command');
        err.code = '57P01';
        throw err;
      }
      return origSave(record);
    };

    const queueManager = new QueueManager({ storage, redisConfig, prefix: 'art-t5a' });
    const workerManager = new WorkerManager({ storage, orchestrator, redisConfig, prefix: 'art-t5a' });

    try {
      const project = await storage.createProject({ id: 'proj-db-transient', tenantId, name: 'Transient DB Recovery', budgetTokens: 150000 });
      const { job } = await queueManager.enqueueGeneration({
        projectId: project.id,
        tenantId,
        title: project.name,
        fastMode: true,
        maxRetries: 3
      });

      const finalJob = await waitForJobTerminal(queueManager, job.id, tenantId, 80);
      assert.strictEqual(finalJob.status, JobStates.COMPLETED, 'BullMQ backoff retry must complete after transient 57P01 resolves');
      assert.ok(buildAttempt >= 2, 'Job must have retried via BullMQ after transient DB error');

      // 5B: Permanent non-transient DB constraint error fails immediately with zero approval
      storage.saveArtifactRecord = async () => {
        const err = new Error('null value in column "file_hash" violates not-null constraint');
        err.code = '23502';
        throw err;
      };
      const proj2 = await storage.createProject({ id: 'proj-db-perm', tenantId, name: 'Permanent DB Error', budgetTokens: 150000 });
      const { job: job2 } = await queueManager.enqueueGeneration({
        projectId: proj2.id,
        tenantId,
        title: proj2.name,
        fastMode: true,
        maxRetries: 3
      });
      const finalJob2 = await waitForJobTerminal(queueManager, job2.id, tenantId);
      assert.strictEqual(finalJob2.status, JobStates.FAILED);
      const approvals2 = await storage.listApprovals(proj2.id);
      assert.strictEqual(approvals2.length, 0);
    } finally {
      await workerManager.close();
      await queueManager.close();
      await pool.end();
    }
  });

  test('6. Rejects SHA-256 checksum mismatch and tenant ownership mismatch on database read-back', async () => {
    const tenantId = 'tenant-security-check';
    const { pool, storage } = await setupPgStorage(tenantId);
    await storage.createTenant({ id: 'tenant-intruder', name: 'Intruder Tenant', slug: 'tenant-intruder', plan: 'FREE' });

    const sandbox = new SandboxExecutor(path.join(tmpRoot, 'ws-6'), storage);
    const origSave = storage.saveArtifactRecord.bind(storage);

    // 6A: Database tampers with stored content causing SHA-256 mismatch against file_hash & workspace
    storage.saveArtifactRecord = async (record) => {
      if (record.filePath === 'package.json') {
        return origSave({
          ...record,
          content: record.content + '\n// corrupted-byte'
        });
      }
      return origSave(record);
    };

    const orchestrator = new Orchestrator({ storage, sandbox });
    orchestrator.llm.simulationMode = true;
    const queueManager = new QueueManager({ storage, redisConfig, prefix: 'art-t6' });
    const workerManager = new WorkerManager({ storage, orchestrator, redisConfig, prefix: 'art-t6' });

    try {
      const projCorrupt = await storage.createProject({ id: 'proj-checksum-bad', tenantId, name: 'Checksum Fail App', budgetTokens: 150000 });
      const { job: job1 } = await queueManager.enqueueGeneration({
        projectId: projCorrupt.id,
        tenantId,
        title: projCorrupt.name,
        fastMode: true
      });
      const res1 = await waitForJobTerminal(queueManager, job1.id, tenantId);
      assert.strictEqual(res1.status, JobStates.FAILED);
      assert.match(res1.errorMessage, /ARTIFACT_CHECKSUM_MISMATCH|checksum/i);
      assert.strictEqual((await storage.listApprovals(projCorrupt.id)).length, 0);

      // 6B: Database stores a record belonging to wrong tenant ('tenant-intruder')
      storage.saveArtifactRecord = async (record) => {
        if (record.filePath === 'package.json') {
          return origSave({
            ...record,
            tenantId: 'tenant-intruder'
          });
        }
        return origSave(record);
      };

      const projTenant = await storage.createProject({ id: 'proj-tenant-bad', tenantId, name: 'Tenant Check App', budgetTokens: 150000 });
      const { job: job2 } = await queueManager.enqueueGeneration({
        projectId: projTenant.id,
        tenantId,
        title: projTenant.name,
        fastMode: true
      });
      const res2 = await waitForJobTerminal(queueManager, job2.id, tenantId);
      assert.strictEqual(res2.status, JobStates.FAILED);
      assert.match(res2.errorMessage, /ARTIFACT_TENANT_MISMATCH|tenant/i);
      assert.strictEqual((await storage.listApprovals(projTenant.id)).length, 0);
    } finally {
      await workerManager.close();
      await queueManager.close();
      await pool.end();
    }
  });

  test('7. Restores ephemeral wiped workspace from persisted DB artifacts with SHA-256 verification and passing tests', async () => {
    const tenantId = 'tenant-restore-e2e';
    const { pool, storage } = await setupPgStorage(tenantId);
    const workspacesDir = path.join(tmpRoot, 'ws-restore');

    const server = new VirtualHouseServer({
      port: 0,
      storage,
      workspacesDir,
      redisConfig,
      prefix: 'art-t7',
      asyncEnabled: true,
      simulationMode: true,
      authEnabled: false
    });
    server.orchestrator.llm.simulationMode = true;

    const baseUrl = await server.start();
    try {
      const createRes = await fetch(`${baseUrl}/api/projects/autonomous`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Inventory Ledger Service',
          description: 'REST API + SPA + tests',
          fastMode: true
        })
      });
      assert.strictEqual(createRes.status, 201);
      const { projectId, jobId } = await createRes.json();

      // Update project tenant_id to tenantId? Notice non-auth mode creates with tenant-default unless auth user set
      const projectRow = await storage.getProject(projectId);
      const effectiveTenant = projectRow.tenant_id;

      const doneJob = await waitForJobTerminal(server.queueManager, jobId, effectiveTenant);
      assert.strictEqual(doneJob.status, JobStates.COMPLETED);

      const wsDir = server.sandbox.getProjectWorkspace(projectId);
      const originalFiles = server.sandbox.listFiles(projectId);
      assert.ok(originalFiles.length >= 14);

      const originalHashes = new Map();
      for (const rel of originalFiles) {
        if (path.basename(rel).startsWith('.env') || rel.startsWith('.git/')) continue;
        originalHashes.set(rel, computeSha256(fs.readFileSync(path.join(wsDir, rel), 'utf8')));
      }

      // Simulate container restart / ephemeral Render disk wipe
      fs.rmSync(wsDir, { recursive: true, force: true });
      assert.strictEqual(server.sandbox.listFiles(projectId).length, 0, 'Workspace must be completely empty after wipe');

      // Hit /files -> triggers automatic DB workspace restoration
      const filesRes = await fetch(`${baseUrl}/api/projects/${projectId}/files`);
      assert.strictEqual(filesRes.status, 200);
      const restoredFileList = await filesRes.json();
      assert.strictEqual(restoredFileList.length, originalHashes.size);

      // Verify exact SHA-256 match for every restored file on disk
      for (const [rel, expectedSha] of originalHashes.entries()) {
        const diskPath = path.join(wsDir, rel);
        assert.ok(fs.existsSync(diskPath), `Restored file missing: ${rel}`);
        assert.strictEqual(computeSha256(fs.readFileSync(diskPath, 'utf8')), expectedSha, `SHA-256 mismatch on restored ${rel}`);
      }

      // Hit preview & export endpoints after restoration
      const previewRes = await fetch(`${baseUrl}/api/projects/${projectId}/preview/`);
      assert.strictEqual(previewRes.status, 200);

      const exportRes = await fetch(`${baseUrl}/api/projects/${projectId}/export`);
      assert.strictEqual(exportRes.status, 200);
      const exportBundle = await exportRes.json();
      assert.strictEqual(exportBundle.fileCount, originalHashes.size);

      // Reject cross-tenant restoration attempt
      await assert.rejects(
        () => restoreProjectWorkspace({ storage, sandbox: server.sandbox, projectId, tenantId: 'tenant-unauthorized' }),
        /Tenant ownership mismatch/i
      );

      // Verify restored workspace runs and passes node --test
      const testRes = await fetch(`${baseUrl}/api/projects/${projectId}/run-tests`, { method: 'POST' });
      assert.strictEqual(testRes.status, 200);
      const testData = await testRes.json();
      assert.strictEqual(testData.exitCode, 0, `Tests in restored workspace must pass: ${testData.stderr || testData.stdout}`);
    } finally {
      await server.stop();
      await pool.end();
    }
  });
});
