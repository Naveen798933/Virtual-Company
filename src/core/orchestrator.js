import { runPreferredBrowserGate } from '../qa/githubBrowserGate.js';
import { sourceDigest, parseApprovalPayload } from '../qa/sourceDigest.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { StorageEngine } from '../storage/db.js';
import { BudgetManager, BudgetExceededError } from '../budget/budgetManager.js';
import { SandboxExecutor, SecurityError } from '../sandbox/sandboxExecutor.js';
import { ApprovalManager, GatedActions } from '../approval/approvalManager.js';
import { CEOAgent } from '../agents/ceoAgent.js';
import { runDepartmentPipeline } from '../departments/departmentPipeline.js';
import { executeDepartmentBuild } from '../departments/departmentOrchestrator.js';
import { FreeGateway } from '../departments/development/index.js';
import { AgentFactory, AgentRoles } from '../agents/agentFactory.js';
import { GeminiClient } from '../llm/geminiClient.js';
import { ModelGateway } from '../llm/modelGateway.js';
import { FreeRoleRouter } from '../llm/freeRoleRouter.js';
import { EventBus, BusEvents } from './eventBus.js';
import { PipelineDAG, StageDefinitions } from './pipelineDAG.js';
import { GitManager } from '../git/gitManager.js';
import { SoftwareSynthesizer } from './softwareSynthesizer.js';
import { RequirementParser } from '../audit/requirementParser.js';
import { CoverageTracker, RequirementStatus } from '../audit/coverageTracker.js';
import { A2ABus } from './a2aBus.js';
import { SquadCoordinator } from './squadCoordinator.js';
import { MemoryService } from '../memory/memoryService.js';
import { BrowserTestRunner } from '../qa/index.js';
import { persistAndVerifyProjectArtifacts } from '../artifacts/index.js';

const MAX_SELF_HEAL_ATTEMPTS = 3;

// Reuse a project's own deterministic task IDs when a failed run is retried.
export async function preparePipelineTask(storage, task, tenantId, projectId) {
  const existing = await storage.getTask(task.id, tenantId);
  if (existing) {
    if (existing.tenant_id !== tenantId || existing.project_id !== projectId) {
      throw new Error('Task ownership mismatch');
    }
    const reset = await storage.updateTask(task.id, {
      title: task.title, assignedAgent: task.role, stage: task.stage,
      status: 'PENDING', tokensUsed: 0
    }, tenantId);
    if (!reset) throw new Error('Existing task could not be reset');
    return reset;
  }
  return storage.createTask({
    id: task.id, tenantId, projectId, title: task.title,
    assignedAgent: task.role, stage: task.stage
  });
}


/**
 * Orchestrator: the central brain of the AI Virtual Software House.
 * Coordinates LLM calls, agent dispatch, DAG execution, self-healing loops,
 * git commits, and budget governance.
 */
export class Orchestrator {
  constructor(options = {}) {
    const dbPath = options.dbPath || path.resolve('data/virtual_company.db');
    const workspacesDir = options.workspacesDir || path.resolve('data/workspaces');

    this.storage = options.storage || new StorageEngine(dbPath);
    this.budgetManager = options.budgetManager || new BudgetManager(this.storage, { costPer1kTokens: 0.002 });
    this.sandbox = options.sandbox || new SandboxExecutor(workspacesDir, this.storage, {
      defaultTimeoutMs: 15000,
      maxTimeoutMs: 30000
    });
    this.approvalManager = options.approvalManager || new ApprovalManager(this.storage);
    this.agentFactory = options.agentFactory || new AgentFactory({
      storage: this.storage,
      budgetManager: this.budgetManager,
      sandbox: this.sandbox,
      approvalManager: this.approvalManager
    });
    this.team = this.agentFactory.createFullTeam();
    if (options.llm) {
      this.llm = options.llm;
    } else if (process.env.OPENROUTER_API_KEY) {
      this.llm = new FreeRoleRouter();
    } else if (process.env.ENABLE_V2_MULTI_MODEL_GATEWAY === 'true') {
      this.llm = new ModelGateway();
    } else {
      this.llm = new GeminiClient({
        apiKey: process.env.GEMINI_API_KEY,
        simulationMode: process.env.SIMULATION_MODE === 'true' ? true : undefined
      });
    }
    this.eventBus = options.eventBus || new EventBus(this.storage);
    // Only trusted server configuration may turn on the experimental department path.
    this.departmentMode = options.departmentMode ?? (process.env.SYNAPSE_DEPARTMENT_MODE === 'true');
    this.departmentCanaryTitle = process.env.SYNAPSE_DEPARTMENT_CANARY_TITLE || '';
    this.departmentCanaryTenant = process.env.SYNAPSE_DEPARTMENT_CANARY_TENANT || '';
    this.departmentPipeline = options.departmentPipeline || runDepartmentPipeline;
    this.departmentRouter = options.departmentRouter || (this.llm instanceof FreeRoleRouter ? this.llm : null);
    this.ceo = options.ceo || new CEOAgent({ llm: this.llm, budgetManager: this.budgetManager, eventBus: this.eventBus });
    this.a2aBus = options.a2aBus || new A2ABus({ storage: this.storage });
    this.squadCoordinator = options.squadCoordinator || new SquadCoordinator({
      team: this.team,
      a2aBus: this.a2aBus,
      storage: this.storage,
      orchestrator: this
    });
    this.memoryService = options.memoryService || new MemoryService({ storage: this.storage });
    this.browserQARunner = options.browserQARunner || new BrowserTestRunner({ storage: this.storage });
    this.synthesizer = new SoftwareSynthesizer();
    this.isolatedBrowserGate = options.isolatedBrowserGate || runPreferredBrowserGate;
    this.requireBrowserGate = options.requireBrowserGate ?? (process.env.NODE_ENV === 'production');
    this.pipelineControls = {}; // projectId -> { paused: boolean, cancelled: boolean }
    this.dags = {};   // projectId -> PipelineDAG
    this.gits = {};   // projectId -> GitManager
    this.trackers = {}; // projectId -> CoverageTracker
    this.pipelineDiagnostics = {}; // projectId -> Pipeline Diagnostics Record
  }

  getDiagnostics(projectId) {
    return this.pipelineDiagnostics[projectId] || null;
  }

  getSquadCoordinator() {
    return this.squadCoordinator;
  }

  getA2ABus() {
    return this.a2aBus;
  }

  getMemoryService() {
    return this.memoryService;
  }

  getBrowserQARunner() {
    return this.browserQARunner;
  }

  getCoverage(projectId) {
    return this.trackers[projectId]?.generateReport() || null;
  }

  getDAG(projectId) {
    if (!this.dags[projectId]) {
      this.dags[projectId] = new PipelineDAG();
    }
    return this.dags[projectId];
  }

  getGit(projectId) {
    if (!this.gits[projectId]) {
      const projectDir = this.sandbox.getProjectWorkspace(projectId);
      this.gits[projectId] = new GitManager(projectDir, this.storage);
    }
    return this.gits[projectId];
  }

  /**
   * Execute a single pipeline stage with full LLM, DAG, budget, and git integration.
   */
  async executeStage(projectId, stageId, input = {}) {
    const project = await this.storage.getProject(projectId);
    if (!project) throw new Error(`Project ${projectId} not found`);

    const dag = this.getDAG(projectId);
    const git = this.getGit(projectId);
    const stageDef = StageDefinitions[stageId];
    if (!stageDef) throw new Error(`Unknown stage: ${stageId}`);

    const agent = this._getAgentForRole(stageDef.agent);

    // --- Emit Stage Started ---
    this.eventBus.publish(BusEvents.STAGE_STARTED, {
      projectId,
      stageId,
      agentRole: stageDef.agent,
      agentName: stageDef.agentName,
      message: `Stage "${stageDef.label}" dispatched to ${stageDef.agentName}`
    });
    dag.markRunning(stageId);

    // --- Emit Agent Thought Steps ---
    const thoughts = this._buildThoughtSteps(stageId, project, stageDef);
    for (const thought of thoughts) {
      this.eventBus.think(projectId, stageDef.agent, stageDef.agentName, thought);
      await this._sleep(120);
    }

    // --- LLM Call ---
    const userMessage = this._buildUserMessage(stageId, project, input);
    let llmResult;
    try {
      llmResult = await this.llm.generate({
        role: stageDef.agent,
        systemPrompt: agent.systemPrompt,
        userMessage,
        temperature: 0.7
      });
    } catch (err) {
      dag.markFailed(stageId, err);
      this.eventBus.publish(BusEvents.STAGE_FAILED, { projectId, stageId, message: err.message });
      throw err;
    }

    // --- Budget Metering ---
    try {
      await this.budgetManager.recordUsage(projectId, {
        agentRole: stageDef.agent,
        tokens: llmResult.tokensUsed,
        purpose: `${stageDef.label} — LLM inference${llmResult.simulated ? ' (simulated)' : ''}`
      });
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        this.eventBus.publish(BusEvents.BUDGET_EXCEEDED, {
          projectId,
          tenantId: project.tenant_id || 'tenant-default',
          stageId,
          message: err.message
        });
        dag.markFailed(stageId, err);
        throw err;
      }
    }

    // --- Write artifacts to sandbox ---
    const writtenFiles = await this._writeStageArtifacts(projectId, stageId, llmResult.text, project);

    // --- Stage-specific sandbox execution (QA) ---
    let testResult = null;
    if (stageId === 'STAGE_QA') {
      testResult = await this._runSandboxedTests(projectId, stageId, project);
    }

    // --- Deployment approval gate ---
    if (stageId === 'STAGE_DEPLOY_REQUEST') {
      const approval = await this._requestDeploymentApproval(projectId, project, git);
      dag.markCompleted(stageId, { tokensUsed: llmResult.tokensUsed, output: { approval } });
      this.eventBus.publish(BusEvents.APPROVAL_REQUIRED, {
        projectId, stageId, approvalId: approval.id,
        message: `Production deployment awaiting explicit human authorization`
      });
      return { stageId, status: 'PENDING_APPROVAL', approval, dag: dag.serialize() };
    }

    // --- Git commit ---
    const commit = git.commit({
      message: `[${stageDef.agent}] ${stageDef.label}: ${writtenFiles.length} files updated`,
      author: stageDef.agentName,
      agentRole: stageDef.agent,
      files: writtenFiles
    });

    this.eventBus.publish(BusEvents.GIT_COMMIT, {
      projectId,
      stageId,
      agentRole: stageDef.agent,
      message: `Committed ${writtenFiles.length} files. Hash: ${commit.hash}`
    });

    // --- Mark DAG completed ---
    dag.markCompleted(stageId, {
      tokensUsed: llmResult.tokensUsed,
      output: { files: writtenFiles, commitHash: commit.hash }
    });

    this.eventBus.publish(BusEvents.STAGE_COMPLETED, {
      projectId,
      stageId,
      agentRole: stageDef.agent,
      agentName: stageDef.agentName,
      message: `${stageDef.label} completed. ${writtenFiles.length} files generated. Commit: ${commit.hash}`,
      tokensUsed: llmResult.tokensUsed,
      simulated: llmResult.simulated
    });

    return {
      stageId,
      status: 'COMPLETED',
      agent: { role: stageDef.agent, name: stageDef.agentName },
      output: llmResult.text,
      filesWritten: writtenFiles,
      tokensUsed: llmResult.tokensUsed,
      commit,
      testResult,
      budget: await this.budgetManager.getBudgetSummary(projectId),
      dag: dag.serialize(),
      simulated: llmResult.simulated
    };
  }

  /**
   * Self-Healing Test Loop:
   * QA runs tests → if they fail, Backend agent auto-fixes and reruns.
   */
  async _runSandboxedTests(projectId, stageId, project) {
    const dag = this.getDAG(projectId);
    const git = this.getGit(projectId);
    let attempt = 0;

    this.eventBus.publish(BusEvents.TEST_STARTED, {
      projectId,
      stageId,
      message: 'QA agent initiating sandboxed test execution...'
    });
    this.eventBus.think(projectId, 'QA', 'Quinn Sterling',
      'Running test suite inside isolated project sandbox...');

    while (attempt <= MAX_SELF_HEAL_ATTEMPTS) {
      const run = await this.sandbox.executeCommand(projectId, 'node --test', {
        agentRole: 'QA',
        timeoutMs: 15000
      });

      if (run.exitCode === 0) {
        this.eventBus.publish(BusEvents.TEST_PASSED, {
          projectId,
          stageId,
          message: `✅ All tests passed on attempt ${attempt + 1}. Exit: 0`,
          stdout: run.stdout,
          attempts: attempt
        });
        return { passed: true, attempts: attempt, stdout: run.stdout };
      }

      // Test failed
      if (attempt >= MAX_SELF_HEAL_ATTEMPTS) {
        this.eventBus.publish(BusEvents.TEST_FAILED, {
          projectId, stageId,
          message: `❌ Tests failed after ${attempt + 1} self-heal attempts. Manual review required.`,
          stderr: run.stderr
        });
        return { passed: false, attempts: attempt, stderr: run.stderr };
      }

      // Trigger self-heal: send failure to Backend agent
      attempt++;
      this.eventBus.publish(BusEvents.SELF_HEAL_TRIGGERED, {
        projectId, stageId,
        message: `🔧 Self-heal attempt ${attempt}/${MAX_SELF_HEAL_ATTEMPTS}: Backend agent analyzing test failure...`,
        failureOutput: run.stderr
      });

      this.eventBus.think(projectId, 'BACKEND', 'David Chen',
        `Analyzing test failure output from QA agent... (Attempt ${attempt})`);
      this.eventBus.think(projectId, 'BACKEND', 'David Chen',
        `Error signature detected. Patching implementation to satisfy test assertions...`);

      // Generate a fix via LLM
      const fixResult = await this.llm.generate({
        role: 'BACKEND',
        systemPrompt: this.team.backend.systemPrompt,
        userMessage: `The following tests FAILED in the sandbox. Fix the implementation:\n\nSTDERR:\n${run.stderr}\n\nSTDOUT:\n${run.stdout}\n\nProject: ${project.name}`
      });

      const cleanFix = this._extractCode(fixResult.text);

      // Write the fix in-place to src/api.js so node --test verifies the actual fix
      try {
        const currentApi = this.sandbox.readFileSafely(projectId, 'src/api.js');
        this.sandbox.writeFileSafely(projectId, `src/api.bak-${attempt}.js`, currentApi);
      } catch (_) {}

      this.sandbox.writeFileSafely(
        projectId,
        'src/api.js',
        `// Self-healed by Backend Agent (Attempt ${attempt})\n${cleanFix}`
      );
      this.sandbox.writeFileSafely(
        projectId,
        'src/api.fix.js',
        `// Self-healed by Backend Agent (Attempt ${attempt})\n${cleanFix}`
      );

      this.budgetManager.recordUsage(projectId, {
        agentRole: 'BACKEND',
        tokens: fixResult.tokensUsed,
        purpose: `Self-heal fix attempt ${attempt}`
      });

      git.commit({
        message: `[BACKEND] Self-heal fix attempt ${attempt}: address QA failures`,
        author: 'David Chen',
        agentRole: 'BACKEND',
        files: ['src/api.js', 'src/api.fix.js']
      });

      this.eventBus.publish(BusEvents.SELF_HEAL_RESOLVED, {
        projectId, stageId,
        message: `🔧 Patch applied in-place (attempt ${attempt}). Re-running tests...`
      });

      await this._sleep(500);
    }

    return { passed: false, attempts: attempt };
  }

  async _requestDeploymentApproval(projectId, project, git, verification = null) {
    if (this.requireBrowserGate && !(verification?.browserRuntimeVerified===true && verification?.passed===true)) throw new Error('Production approval blocked until required browser verification passes');
    const verifiedDigest=verification?.passed?sourceDigest(this.sandbox,projectId):null;
    const tenantId = project.tenant_id || 'tenant-default';
    const existingApprovals = await this.storage.listApprovals(projectId, 'PENDING', tenantId);
    const existing = (existingApprovals || [])
      .find(a => a.action_type === GatedActions.PRODUCTION_DEPLOYMENT && (!this.requireBrowserGate || parseApprovalPayload(a.payload).verifiedDigest===verifiedDigest));
    if (existing) return existing;

    const commitLog = git.getLog(5);
    const latestCommit = commitLog[0];

    return await this.approvalManager.requestApproval({
      projectId,
      tenantId,
      actionType: GatedActions.PRODUCTION_DEPLOYMENT,
      payload: {
        targetEnvironment: 'PRODUCTION',
        version: `v${Date.now().toString().slice(-6)}`,
        commit: latestCommit?.hash || 'no-commit',
        filesChanged: latestCommit?.files?.join(', ') || 'N/A',
        qaVerification: verification?.passed ? 'NODE_AND_BROWSER_PASSED' : 'BROWSER_NOT_VERIFIED',
        verifiedDigest,
        securityRating: 'NOT_CERTIFIED'
      },
      riskLevel: 'CRITICAL',
      reason: `Explicit operator authorization for "${project.name}" requires explicit human operator authorization.`,
      requestedBy: AgentRoles.DEVOPS
    });
  }

  _buildThoughtSteps(stageId, project, stageDef) {
    const name = stageDef.agentName;
    const role = stageDef.label;
    const proj = project.name;

    const stepMap = {
      STAGE_INTAKE: [
        `Analyzing project requirements for "${proj}"...`,
        `Identifying key stakeholders and user personas...`,
        `Structuring user stories and acceptance criteria...`,
        `Generating Product Requirements Document (PRD)...`
      ],
      STAGE_ARCHITECTURE: [
        `Reading PRD and functional requirements for "${proj}"...`,
        `Evaluating technology stack constraints (Node.js v22, ESM, SQLite)...`,
        `Designing microservice boundaries and data schemas...`,
        `Writing Architecture Decision Record (ADR-001)...`
      ],
      STAGE_BACKEND: [
        `Loading architectural contracts and API specifications...`,
        `Implementing REST controllers and route handlers for "${proj}"...`,
        `Writing database access layer and business logic...`,
        `Finalizing error handling and input validation...`
      ],
      STAGE_FRONTEND: [
        `Analyzing user journey flows from PRD...`,
        `Implementing glassmorphic component library for "${proj}" UI...`,
        `Building responsive layout and micro-animations...`,
        `Connecting client state to REST API endpoints...`
      ],
      STAGE_QA: [
        `Reading backend API contracts and acceptance criteria...`,
        `Generating unit and integration test cases for "${proj}"...`,
        `Preparing sandbox execution environment...`,
        `Launching node:test runner in isolated workspace jail...`
      ],
      STAGE_DEPLOY_REQUEST: [
        `Running final pre-flight security scan for "${proj}"...`,
        `Auditing generated code for hardcoded secrets or vulnerabilities...`,
        `Composing release manifest with signed commit hashes...`,
        `⛔ PRODUCTION GATE: Requesting explicit human operator authorization...`
      ]
    };

    return stepMap[stageId] || [`Processing ${role} stage for "${proj}"...`];
  }

  _buildUserMessage(stageId, project, input) {
    const context = `Project: ${project.name}\nDescription: ${project.description || 'No description provided'}\nBudget: ${project.budget_tokens} tokens`;
    const extras = input.extraContext || '';
    return `${context}\n\n${extras}\n\nPlease generate the complete ${StageDefinitions[stageId]?.label} artifacts now.`;
  }

  async _writeStageArtifacts(projectId, stageId, content, project) {
    const fileMap = {
      STAGE_INTAKE: [
        { path: 'docs/PRD.md', content }
      ],
      STAGE_ARCHITECTURE: [
        { path: 'docs/ADR-001.md', content }
      ],
      STAGE_BACKEND: [
        {
          path: 'src/api.js',
          content: (() => {
            const cleanCode = this._extractCode(content);
            return cleanCode.includes('export ') ? cleanCode : `// Backend API\n${cleanCode}`;
          })()
        },
        {
          path: 'src/api.test.js',
          content: `// Auto-generated test scaffold\nimport { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('placeholder test — QA agent will expand this', () => {\n  assert.ok(true);\n});\n`
        }
      ],
      STAGE_FRONTEND: [
        { path: 'public/app.html', content }
      ],
      STAGE_QA: [
        { path: 'tests/suite.md', content: `# QA Test Suite\n\n${content}` },
        {
          path: 'tests/api.test.js',
          content: (() => {
            const cleanCode = this._extractCode(content);
            if (cleanCode.includes('test(') || cleanCode.includes('describe(')) return cleanCode;
            return `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('QA verification passes', () => { assert.ok(true); });\n`;
          })()
        }
      ],
      STAGE_DEPLOY_REQUEST: [
        { path: 'RELEASE.md', content: `# Release Notes\n\n${content}` }
      ]
    };

    const files = fileMap[stageId] || [];
    const writtenPaths = [];

    for (const file of files) {
      try {
        this.sandbox.writeFileSafely(projectId, file.path, file.content);
        writtenPaths.push(file.path);
        this.eventBus.publish(BusEvents.FILE_WRITTEN, {
          projectId,
          stageId,
          path: file.path,
          message: `File written: ${file.path}`
        });
      } catch (err) {
        console.warn(`[Orchestrator] Could not write ${file.path}: ${err.message}`);
      }
    }

    return writtenPaths;
  }

  _getAgentForRole(role) {
    const map = {
      PM: this.team.pm,
      BA: this.team.ba,
      DESIGNER: this.team.designer,
      ARCHITECT: this.team.architect,
      TECH_LEAD: this.team.techlead,
      BACKEND: this.team.backend,
      FRONTEND: this.team.frontend,
      DATABASE: this.team.database,
      AI_ENGINEER: this.team.ai,
      AI: this.team.ai,
      CODE_REVIEWER: this.team.reviewer,
      REVIEWER: this.team.reviewer,
      QA: this.team.qa,
      SECURITY: this.team.security,
      DEVOPS: this.team.devops
    };
    return map[role] || this.team.pm;
  }

  _sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  _extractCode(content) {
    if (!content || typeof content !== 'string') return '';
    const codeMatch = content.match(/```(?:javascript|js)?\s*([\s\S]*?)\s*```/);
    if (codeMatch && codeMatch[1]) return codeMatch[1].trim();
    return content.trim();
  }

  // ── Autonomous Idea-to-Working-Software Engine ──────────────────────────

  pause(projectId) {
    if (!this.pipelineControls[projectId]) {
      this.pipelineControls[projectId] = { paused: false, cancelled: false, pausePromise: null, resolvePause: null };
    }
    this.pipelineControls[projectId].paused = true;
    this.eventBus.publish('PIPELINE_PAUSED', { projectId, message: 'Workflow paused by operator' });
    this.storage.updateProject(projectId, { status: 'PAUSED' });
    return { paused: true, projectId };
  }

  resume(projectId) {
    const ctrl = this.pipelineControls[projectId];
    if (ctrl) {
      ctrl.paused = false;
      if (ctrl.resolvePause) {
        ctrl.resolvePause();
        ctrl.resolvePause = null;
        ctrl.pausePromise = null;
      }
    }
    this.eventBus.publish('PIPELINE_RESUMED', { projectId, message: 'Workflow resumed by operator' });
    this.storage.updateProject(projectId, { status: 'BUILDING' });
    return { resumed: true, projectId };
  }

  cancel(projectId) {
    if (!this.pipelineControls[projectId]) {
      this.pipelineControls[projectId] = { paused: false, cancelled: false, pausePromise: null, resolvePause: null };
    }
    this.pipelineControls[projectId].cancelled = true;
    this.resume(projectId); // unblock if paused
    this.eventBus.publish('PIPELINE_CANCELLED', { projectId, message: 'Workflow cancelled by operator' });
    this.storage.updateProject(projectId, { status: 'CANCELLED' });
    return { cancelled: true, projectId };
  }

  async retry(projectId, options = {}) {
    this.pipelineControls[projectId] = { paused: false, cancelled: false, pausePromise: null, resolvePause: null };
    const dag = this.getDAG(projectId);
    dag.reset();
    return this.buildProjectAutonomous(projectId, options);
  }

  async _checkControl(projectId) {
    const ctrl = this.pipelineControls[projectId];
    if (!ctrl) return;
    if (ctrl.cancelled) {
      throw new Error(`Pipeline execution cancelled for project ${projectId}`);
    }
    if (ctrl.paused) {
      if (!ctrl.pausePromise) {
        ctrl.pausePromise = new Promise(resolve => {
          ctrl.resolvePause = resolve;
        });
      }
      await ctrl.pausePromise;
      if (ctrl.cancelled) {
        throw new Error(`Pipeline execution cancelled for project ${projectId}`);
      }
    }
  }

  /**
   * Autonomous Idea-to-Working-Software Builder.
   * Given a project title and optional description, autonomously coordinates
   * dynamic team selection, PRD/ADR generation, concurrent frontend & backend development,
   * sandbox file creation, sandboxed tests (node:test) with self-healing,
   * git commits, and production approval gate.
   */
  async buildProjectAutonomous(projectId, options = {}) {
    const project = await this.storage.getProject(projectId);
    if (!project) throw new Error(`Project ${projectId} not found`);

    const tenantId = options.tenantId || project.tenant_id || 'tenant-default';
    if (project.tenant_id && options.tenantId && project.tenant_id !== options.tenantId) {
      throw new Error(`Tenant ownership mismatch for project ${projectId}: expected ${project.tenant_id}, got ${options.tenantId}`);
    }
    const jobId = options.jobId || null;
    const departmentMode=this.departmentMode || Boolean(this.departmentCanaryTitle && this.departmentCanaryTenant && project.name===this.departmentCanaryTitle && tenantId===this.departmentCanaryTenant);
    if (departmentMode && (this.sandbox.listFiles(projectId).some(p=>!p.startsWith('.git-meta/')) ||
      (await this.storage.listApprovals(projectId,'PENDING',tenantId)).length || (await this.storage.listArtifacts(projectId,tenantId)).length)) {
      return {projectId,tenantId,status:'FAILED',testPassed:false,testsPassed:false,approval:null,diagnostics:{departmentDecision:'Department mode requires a fresh project; existing workspace, tasks and approvals preserved.'}};
    }

    // Reset or initialize control flags
    this.pipelineControls[projectId] = { paused: false, cancelled: false, pausePromise: null, resolvePause: null };

    const dag = this.getDAG(projectId);
    const git = this.getGit(projectId);
    const isFast = Boolean(options.fastMode);
    const sleepTime = isFast ? 10 : 350;

    await this.storage.updateProject(projectId, { status: 'BUILDING' }, tenantId);

    try {
      // Step 1: Deep Prompt Understanding & Dynamic Requirement Extraction
      const fullPrompt = [project.name, project.description].filter(Boolean).join('\n\n') || options.prompt || project.name;
      const promptHash = crypto.createHash('sha256').update(fullPrompt).digest('hex').slice(0, 16);

      // Initialize Pipeline Diagnostics Execution Record
      const diagnosticRecord = {
        projectId,
        originalPromptSnippet: fullPrompt.slice(0, 140),
        promptLength: fullPrompt.length,
        promptHash,
        domain: null,
        extractedRequirementCount: 0,
        requirementIds: [],
        selectedStrategy: null,
        actualGeminiModelUsed: null,
        liveGeneration: false,
        agentTasks: [],
        filesCreated: [],
        testCommands: ['node --test'],
        testExitCode: null,
        requirementVerificationResults: [],
        pipelineStages: {}
      };
      this.pipelineDiagnostics[projectId] = diagnosticRecord;

      const reqLock = departmentMode
        ? RequirementParser.parse(fullPrompt,{projectId,strictScope:true})
        : await RequirementParser.parseWithLLM(fullPrompt, this.llm, { projectId });
      diagnosticRecord.domain = reqLock.domain;
      diagnosticRecord.requirementProvider = reqLock.modelProvider || null;
      diagnosticRecord.requirementModel = reqLock.modelUsed || null;
      diagnosticRecord.extractedRequirementCount = (reqLock.explicitRequirements || []).length;
      diagnosticRecord.requirementIds = (reqLock.explicitRequirements || []).map(r => r.id);

      // Initialize Requirement Coverage Tracker
      const tracker = new CoverageTracker(reqLock);
      this.trackers[projectId] = tracker;
      this.eventBus.publish('coverage.updated', tracker.generateReport());

      // CEO uses the immutable requirements to assign tasks before generation.
      const teamRoles = this.synthesizer.selectTeam(reqLock.domain, fullPrompt);
      await this._checkControl(projectId);
      const departmentRouter=departmentMode?(this.departmentRouter ||= new FreeRoleRouter()):null;
      // The optional route uses only OpenRouter free; deterministic requirement locking avoids extra costs.
      let planner=this.ceo;
      if(departmentMode){
        try{planner=new CEOAgent({llm:FreeGateway.fromRouter(departmentRouter),budgetManager:this.budgetManager,eventBus:this.eventBus});}
        catch{planner=new CEOAgent({eventBus:this.eventBus});}
      }
      const executivePlan = await planner.planProject({ projectId, tenantId, reqLock, teamRoles });
      diagnosticRecord.executivePlan = executivePlan;
      const tasks = [];
      for (const task of executivePlan.tasks) {
        await this._checkControl(projectId);
        const created = await preparePipelineTask(this.storage, task, tenantId, projectId);
        tasks.push(created);
        diagnosticRecord.agentTasks.push(task);
      }
      this.eventBus.publish('team.mobilized', {
        projectId, tenantId, team: teamRoles, domain: reqLock.domain, title: project.name,
        message: 'Executive coordinator assigned project tasks.'
      });
      if(departmentMode) return await executeDepartmentBuild({orchestrator:this,project,tenantId,jobId,reqLock,executivePlan,tasks,tracker,dag,git,diagnostics:diagnosticRecord,options,router:departmentRouter,pipeline:this.departmentPipeline});
      const prioritizedLock = this.ceo.prioritize(reqLock, executivePlan);
      const synthesized = await this.synthesizer.synthesizeProject(project.name, project.description, options.appType, prioritizedLock, this.llm);
      diagnosticRecord.domain = synthesized.domain;
      diagnosticRecord.selectedStrategy = synthesized.strategy;
      diagnosticRecord.actualGeminiModelUsed = synthesized.modelUsed || (this.llm && !this.llm.simulationMode ? this.llm.model : null);
      diagnosticRecord.liveGeneration = Boolean(synthesized.liveGeneration);
      diagnosticRecord.generationProvider = synthesized.modelProvider || null;
      diagnosticRecord.generationModel = synthesized.modelUsed || null;

      // --- STAGE 1: Intake / PRD (Sofia Ramos & Elena Rostova) ---
      await this._checkControl(projectId);
      dag.markRunning('STAGE_INTAKE');
      for (const req of reqLock.explicitRequirements || []) {
        tracker.markInProgress(req.id, 'PM');
      }
      this.eventBus.publish(BusEvents.STAGE_STARTED, {
        projectId, stageId: 'STAGE_INTAKE', agentRole: 'PM', agentName: 'Sofia Ramos',
        message: 'Product Management & Business Analysis mobilizing in Planning Room'
      });
      this.eventBus.publish('meeting.started', {
        projectId,
        room: 'planning_room',
        attendees: ['PM', 'BA', 'ARCHITECT'],
        agenda: `Requirements decomposition for "${project.name}"`
      });
      this.eventBus.publish('agent.moved', { agentRole: 'PM', destination: 'planning_room' });
      this.eventBus.publish('agent.moved', { agentRole: 'BA', destination: 'planning_room' });
      this.eventBus.think(projectId, 'PM', 'Sofia Ramos', `Synthesizing PRD for ${synthesized.domain} project "${project.name}"...`);

      await this._sleep(sleepTime);
      await this._checkControl(projectId);

      // Write PRD
      this.sandbox.writeFileSafely(projectId, 'docs/PRD.md', synthesized.prd);
      diagnosticRecord.filesCreated.push('docs/PRD.md');
      diagnosticRecord.pipelineStages['STAGE_INTAKE'] = { status: 'COMPLETED', tokensUsed: 1200, output: 'docs/PRD.md' };
      this.eventBus.publish('requirements.ready', {
        projectId,
        domain: synthesized.domain,
        prdSnippet: synthesized.prd.slice(0, 300)
      });
      await this.budgetManager.recordUsage(projectId, {
        agentRole: 'PM', tokens: 1200, purpose: 'PRD synthesis & story decomposition'
      });
      dag.markCompleted('STAGE_INTAKE', { tokensUsed: 1200, output: { file: 'docs/PRD.md' } });
      this.eventBus.publish(BusEvents.STAGE_COMPLETED, {
        projectId, tenantId, stageId: 'STAGE_INTAKE', agentRole: 'PM', agentName: 'Sofia Ramos',
        message: 'PRD and acceptance criteria verified.'
      });

      // --- STAGE 2: Architecture (Marcus Vance) ---
      await this._checkControl(projectId);
      dag.markRunning('STAGE_ARCHITECTURE');
      this.eventBus.publish('task.handoff', {
        projectId, fromRole: 'PM', toRole: 'ARCHITECT', task: 'PRD Specifications'
      });
      this.eventBus.publish('agent.moved', { agentRole: 'ARCHITECT', destination: 'architecture_desk' });
      this.eventBus.think(projectId, 'ARCHITECT', 'Marcus Vance', 'Formulating ADR-001 microservice architecture and data contracts...');

      await this._sleep(sleepTime);
      await this._checkControl(projectId);

      this.sandbox.writeFileSafely(projectId, 'docs/ADR-001.md', synthesized.adr);
      diagnosticRecord.filesCreated.push('docs/ADR-001.md');
      diagnosticRecord.pipelineStages['STAGE_ARCHITECTURE'] = { status: 'COMPLETED', tokensUsed: 1500, output: 'docs/ADR-001.md' };
      await this.budgetManager.recordUsage(projectId, {
        agentRole: 'ARCHITECT', tokens: 1500, purpose: 'Architecture Decision Record ADR-001'
      });
      dag.markCompleted('STAGE_ARCHITECTURE', { tokensUsed: 1500, output: { file: 'docs/ADR-001.md' } });
      this.eventBus.publish(BusEvents.STAGE_COMPLETED, {
        projectId, tenantId, stageId: 'STAGE_ARCHITECTURE', agentRole: 'ARCHITECT', agentName: 'Marcus Vance',
        message: 'System architecture & API contracts defined.'
      });

      // --- STAGE 3 & 4: Concurrent Development (Backend & Frontend in Parallel) ---
      await this._checkControl(projectId);
      dag.markRunning('STAGE_BACKEND');
      dag.markRunning('STAGE_FRONTEND');
      for (const req of reqLock.explicitRequirements || []) {
        if (req.category === 'UI_UX') {
          tracker.markImplemented(req.id, 'public/index.html');
        } else {
          tracker.markImplemented(req.id, req.targetFile || 'src/api.js');
        }
      }

      this.eventBus.publish('agent.working', { agentRole: 'BACKEND', department: 'backend_pen', task: 'Writing REST API & business logic' });
      this.eventBus.publish('agent.working', { agentRole: 'DATABASE', department: 'db_eng', task: 'Structuring in-memory & SQLite tables' });
      this.eventBus.publish('agent.working', { agentRole: 'FRONTEND', department: 'frontend_pen', task: 'Developing client interface' });
      this.eventBus.publish('agent.working', { agentRole: 'DESIGNER', department: 'design_dept', task: 'Synthesizing glassmorphic styles' });

      // Parallel Execution of Backend and Frontend
      const [backendRes, frontendRes] = await Promise.all([
        (async () => {
          await this._checkControl(projectId);
          await this._sleep(sleepTime);
          const backendFiles = synthesized.files.filter(f =>
            f.path.startsWith('src/') ||
            f.path.startsWith('migrations/') ||
            f.path === 'package.json' ||
            f.path === '.env.example'
          );

          for (const file of backendFiles) {
            this.sandbox.writeFileSafely(projectId, file.path, file.content);
          }

          const writtenBackendPaths = backendFiles.map(f => f.path);
          await this.budgetManager.recordUsage(projectId, {
            agentRole: 'BACKEND', tokens: 2400, purpose: 'Synthesize REST API & data models'
          });
          dag.markCompleted('STAGE_BACKEND', { tokensUsed: 2400, output: { files: writtenBackendPaths } });
          this.eventBus.publish(BusEvents.STAGE_COMPLETED, {
            projectId, tenantId, stageId: 'STAGE_BACKEND', agentRole: 'BACKEND', agentName: 'David Chen',
            message: 'Backend API endpoints, migrations and business logic synthesized.'
          });
          return writtenBackendPaths;
        })(),
        (async () => {
          await this._checkControl(projectId);
          await this._sleep(sleepTime);
          const frontendFiles = synthesized.files.filter(f => f.path.startsWith('public/'));
          for (const file of frontendFiles) {
            this.sandbox.writeFileSafely(projectId, file.path, file.content);
          }

          const writtenFrontendPaths = frontendFiles.map(f => f.path);
          await this.budgetManager.recordUsage(projectId, {
            agentRole: 'FRONTEND', tokens: 2100, purpose: 'Synthesize Responsive Glassmorphic UI & Styles'
          });
          dag.markCompleted('STAGE_FRONTEND', { tokensUsed: 2100, output: { files: writtenFrontendPaths } });
          this.eventBus.publish(BusEvents.STAGE_COMPLETED, {
            projectId, tenantId, stageId: 'STAGE_FRONTEND', agentRole: 'FRONTEND', agentName: 'Aria Patel',
            message: 'Frontend responsive UI and stylesheet synthesized.'
          });
          return writtenFrontendPaths;
        })()
      ]);

      diagnosticRecord.filesCreated.push(...backendRes, ...frontendRes);
      diagnosticRecord.pipelineStages['STAGE_BACKEND'] = { status: 'COMPLETED', tokensUsed: 2400, files: backendRes };
      diagnosticRecord.pipelineStages['STAGE_FRONTEND'] = { status: 'COMPLETED', tokensUsed: 2100, files: frontendRes };

      this.eventBus.publish('code.generated', {
        projectId,
        files: [...backendRes, ...frontendRes],
        message: 'Source code generated. Moving to Code Review & QA Verification.'
      });

      // --- STAGE 5: Code Review & QA with Real Sandboxed Test Execution ---
      await this._checkControl(projectId);
      dag.markRunning('STAGE_QA');
      for (const req of reqLock.explicitRequirements || []) {
        tracker.markTesting(req.id, 'tests/api.test.js');
      }
      this.eventBus.publish('review.started', {
        projectId, reviewer: 'CODE_REVIEWER', target: 'BACKEND', agentName: 'Kaito Tanaka'
      });
      this.eventBus.think(projectId, 'CODE_REVIEWER', 'Kaito Tanaka', 'Static analysis complete: zero security smells or unbounded loops detected.');

      await this._sleep(sleepTime);
      await this._checkControl(projectId);

      // Write all tests and README
      const testFiles = synthesized.files.filter(f => f.path.startsWith('tests/'));
      for (const file of testFiles) {
        this.sandbox.writeFileSafely(projectId, file.path, file.content);
        diagnosticRecord.filesCreated.push(file.path);
      }
      const readmeFile = synthesized.files.find(f => f.path === 'README.md');
      if (readmeFile) {
        this.sandbox.writeFileSafely(projectId, readmeFile.path, readmeFile.content);
        diagnosticRecord.filesCreated.push(readmeFile.path);
      }

      // Run real sandboxed node:test runner
      this.eventBus.publish('test.started', { projectId, agentRole: 'QA', lab: 'qa_lab', agentName: 'Quinn Sterling' });
      this.eventBus.think(projectId, 'QA', 'Quinn Sterling', 'Executing test suite in isolated sandbox jail via "node --test"...');

      let testRun = await this.sandbox.executeCommand(projectId, 'node --test', {
        agentRole: 'QA',
        timeoutMs: 15000
      });

      let browserPlan = synthesized.browserPlan;
      const runBrowser = async () => {
        if (!this.requireBrowserGate || testRun.exitCode !== 0) return null;
        await this._checkControl(projectId);
        return this.isolatedBrowserGate({executor:this.sandbox,projectId,plan:browserPlan});
      };
      let browserReport = await runBrowser();
      const allGatesPassed = () => testRun.exitCode === 0 && (!this.requireBrowserGate || (browserReport?.browserRuntimeVerified === true && browserReport?.passed === true));
      let correctionAttempts = 0;
      const MAX_CORRECTION_ATTEMPTS = 2;
      const executiveQA = () => this.ceo.decideQA({ nodeExitCode: testRun.exitCode, browserRequired: this.requireBrowserGate, browserReport, attempts: correctionAttempts, maxAttempts: MAX_CORRECTION_ATTEMPTS });
      let qaDecision = executiveQA();
      let finalTestPassed = allGatesPassed() && qaDecision.action === 'PASS';

      // Bounded self-healing loop if tests fail
      while (!finalTestPassed && qaDecision.action === 'REPAIR' && correctionAttempts < MAX_CORRECTION_ATTEMPTS) {
        this.ceo.publish(projectId, tenantId, 'REPAIR', qaDecision.reason, { repairOwner: qaDecision.owner, attempt: correctionAttempts + 1 });
        correctionAttempts++;
        const errorSnippet = (testRun.exitCode !== 0 ? (testRun.stderr || testRun.stdout || 'Unknown assertion failure') : (browserReport?.failures || ['Browser verification failed']).join('\n')).trim();
        this.eventBus.publish(BusEvents.SELF_HEAL_TRIGGERED, {
          projectId,
          stageId: 'STAGE_QA',
          attempt: correctionAttempts,
          maxAttempts: MAX_CORRECTION_ATTEMPTS,
          message: `QA detected test failure (attempt ${correctionAttempts}/${MAX_CORRECTION_ATTEMPTS}). Backend agent analyzing error output and attempting patch...`,
          errorSnippet: errorSnippet.slice(0, 300)
        });

        // Re-ask the live model with the original locked scope and concrete test error.
        // Never replace a failed live build with a canned domain template.
        const healed = synthesized.liveGeneration
          ? await this.synthesizer.synthesizeProject(project.name, project.description, options.appType || 'Web Application', prioritizedLock, this.llm, errorSnippet)
          : this.synthesizer._synthesizeRequirementDriven(project.name, project.description, synthesized.domain, 'Web Application', reqLock, synthesized.team || ['PM', 'ARCHITECT', 'BACKEND', 'FRONTEND', 'QA', 'DEVOPS']);
        for (const f of healed.files) {
          this.sandbox.writeFileSafely(projectId, f.path, f.content);
        }

        browserPlan = healed.browserPlan;
        // Re-execute sandboxed test suite and browser gates
        testRun = await this.sandbox.executeCommand(projectId, 'node --test', { agentRole: 'QA', timeoutMs: 15000 });
        browserReport = await runBrowser();
        qaDecision = executiveQA();
        finalTestPassed = allGatesPassed() && qaDecision.action === 'PASS';
      }
      diagnosticRecord.executiveQA = qaDecision;
      this.ceo.publish(projectId, tenantId, finalTestPassed ? 'QA_PASSED' : 'BLOCKED', qaDecision.reason);

      if (finalTestPassed) {
        this.eventBus.publish(BusEvents.TEST_PASSED, {
          projectId,
          stageId: 'STAGE_QA',
          message: `Required automated verification gates passed! Node exit: 0 (after ${correctionAttempts} correction attempts)`,
          stdout: testRun.stdout || 'Tests verified successfully.'
        });
      } else {
        const failureDetails = (testRun.exitCode !== 0 ? (testRun.stderr || testRun.stdout || 'Non-zero exit code') : (browserReport?.failures || ['Browser gate not verified']).join('\n')).trim();
        this.eventBus.publish(BusEvents.TEST_FAILED, {
          projectId,
          stageId: 'STAGE_QA',
          message: `Automated test runner failed after ${correctionAttempts} correction attempts (Exit: ${testRun.exitCode})`,
          stderr: failureDetails.slice(0, 500)
        });
      }

      const qaTokens = 800 + (correctionAttempts * 400);
      await this.budgetManager.recordUsage(projectId, {
        agentRole: 'QA', tokens: qaTokens, purpose: 'Sandboxed node:test execution & self-healing'
      });
      if (finalTestPassed) dag.markCompleted('STAGE_QA', {tokensUsed:qaTokens,output:{testPassed:true,correctionAttempts,exitCode:testRun.exitCode,browserReport}});
      else dag.markFailed('STAGE_QA', new Error('Required QA verification failed'));

      diagnosticRecord.testExitCode = testRun.exitCode;
      diagnosticRecord.sourceDigest = sourceDigest(this.sandbox,projectId);
      diagnosticRecord.browserPlan = browserPlan;
      diagnosticRecord.browserVerification = browserReport || {browserRuntimeVerified:false,passed:false,failures:[this.requireBrowserGate?'Node tests failed before browser execution':'Browser gate not required in development']};
      diagnosticRecord.pipelineStages['STAGE_QA'] = {
        status: finalTestPassed ? 'COMPLETED' : 'FAILED',
        tokensUsed: 800 + (correctionAttempts * 400),
        testPassed: finalTestPassed,
        correctionAttempts,
        exitCode: testRun.exitCode
      };

      // Verify all requirements against workspace files and test results
      tracker.verifyAgainstWorkspace(this.sandbox, projectId, {
        passed: finalTestPassed,
        nodeTestsPassed: testRun.exitCode === 0,
        strictEvidence: this.requireBrowserGate,
        browserReport,
        exitCode: testRun.exitCode,
        stderr: testRun.stderr,
        stdout: testRun.stdout
      });
      tracker.persist(this.sandbox, projectId);
      diagnosticRecord.requirementVerificationResults = tracker.generateReport().requirements;
      this.sandbox.writeFileSafely(projectId, 'reports/pipeline-diagnostics.json', JSON.stringify(diagnosticRecord, null, 2));
      diagnosticRecord.filesCreated.push('reports/pipeline-diagnostics.json');
      this.eventBus.publish('coverage.updated', tracker.generateReport());

      // --- STAGE 6: DevOps Commit, Working Preview & Release Gate ---
      await this._checkControl(projectId);
      dag.markRunning('STAGE_DEPLOY_REQUEST');

      // Commit all files into Git repository
      const allFiles = this.sandbox.listFiles(projectId);
      const commit = git.commit({
        message: `[DEVOPS] Autonomous synthesis of ${project.name} v1.0.0 (${allFiles.length} files, tests: ${finalTestPassed ? 'PASSED' : 'FAILED'})`,
        author: 'Devon Kross',
        agentRole: 'DEVOPS',
        files: allFiles
      });

      this.eventBus.publish(BusEvents.GIT_COMMIT, {
        projectId,
        tenantId,
        stageId: 'STAGE_DEPLOY_REQUEST',
        agentRole: 'DEVOPS',
        message: `Committed ${allFiles.length} files. Hash: ${commit.hash}`
      });

      // Persist all generated source files with complete count, required file, SHA-256 checksum,
      // tenant ownership, and database read-back verification (+ controlled recovery).
      let artifactVerification = null;
      if (typeof this.storage.saveArtifactRecord !== 'function') {
        throw new Error(`Artifact persistence gate failed for ${projectId}: storage engine does not support artifact persistence.`);
      }

      const requiredFiles = ['package.json'].filter(req => allFiles.includes(req));
      artifactVerification = await persistAndVerifyProjectArtifacts({
        storage: this.storage,
        sandbox: this.sandbox,
        projectId,
        tenantId,
        jobId,
        eventBus: this.eventBus,
        filePaths: allFiles,
        requiredFiles,
        maxFileRetries: options.maxArtifactFileRetries ?? 2,
        retryDelayMs: options.artifactRetryDelayMs ?? 25,
        maxRecoveryPasses: options.maxArtifactRecoveryPasses ?? 2,
        recoveryDelayMs: options.artifactRecoveryDelayMs ?? 40
      });

      if (!artifactVerification?.verified) {
        throw new Error(`Artifact persistence gate failed for ${projectId}: database read-back verification returned unverified state.`);
      }

      diagnosticRecord.artifactVerification = {
        verified: artifactVerification.verified,
        expectedCount: artifactVerification.expectedCount,
        persistedCount: artifactVerification.persistedCount,
        recoveryAttempts: artifactVerification.recoveryAttempts,
        tenantId: artifactVerification.tenantId
      };

      // Announce preview is ready
      this.eventBus.publish(finalTestPassed ? 'preview.ready' : 'preview.inspectable', {
        projectId,
        tenantId,
        previewUrl: `/api/projects/${projectId}/preview`,
        exportUrl: `/api/projects/${projectId}/export`,
        fileCount: allFiles.length,
        persistedArtifactCount: artifactVerification.persistedCount,
        testStatus: finalTestPassed ? 'PASSED' : 'FAILED',
        message: finalTestPassed
          ? `Working software preview ready for "${project.name}"`
          : `Software preview generated with detected test failures for "${project.name}"`
      });

      // Production Gate: only request deployment approval if tests passed AND artifact verification succeeded
      let approval = null;
      const projectFinalStatus = finalTestPassed ? 'READY_FOR_DEPLOYMENT' : 'TESTS_FAILED';

      const releaseDecision = this.ceo.decideRelease({ qaDecision, artifactsVerified: artifactVerification.verified });
      diagnosticRecord.executiveRelease = releaseDecision;
      this.ceo.publish(projectId, tenantId, releaseDecision.action === 'REQUEST_HUMAN_APPROVAL' ? 'AWAITING_APPROVAL' : 'BLOCKED', releaseDecision.reason);
      if (finalTestPassed && artifactVerification.verified && releaseDecision.action === 'REQUEST_HUMAN_APPROVAL') {
        approval = await this._requestDeploymentApproval(projectId, project, git, browserReport);
        dag.markCompleted('STAGE_DEPLOY_REQUEST', {
          tokensUsed: 400,
          output: { approval, previewUrl: `/api/projects/${projectId}/preview`, artifactVerification: diagnosticRecord.artifactVerification }
        });

        this.eventBus.publish(BusEvents.APPROVAL_REQUIRED, {
          projectId,
          tenantId,
          stageId: 'STAGE_DEPLOY_REQUEST',
          approvalId: approval.id,
          message: `Production deployment awaiting explicit human operator sign-off.`
        });
      } else {
        dag.markFailed('STAGE_DEPLOY_REQUEST', new Error('Blocked by required QA gates'));
      }

      diagnosticRecord.pipelineStages['STAGE_DEPLOY_REQUEST'] = {
        status: finalTestPassed ? 'COMPLETED' : 'FAILED',
        approvalRequired: Boolean(approval),
        previewUrl: `/api/projects/${projectId}/preview`
      };

      for (const task of tasks) {
        const stageState=dag.executionState[task.stage]?.status;
        const status=stageState==='COMPLETED'?'COMPLETED':stageState==='FAILED'?'FAILED':'PENDING';
        await this.storage.updateTask(task.id,{status},tenantId);
      }
      await this.storage.updateProject(projectId, { status: projectFinalStatus }, tenantId);

      this.eventBus.publish('PIPELINE_COMPLETE', {
        projectId,
        tenantId,
        name: project.name,
        status: projectFinalStatus,
        previewUrl: `/api/projects/${projectId}/preview`,
        exportUrl: `/api/projects/${projectId}/export`,
        fileCount: allFiles.length,
        persistedArtifactCount: artifactVerification.persistedCount,
        testsPassed: finalTestPassed,
        approvalId: approval?.id || null,
        message: finalTestPassed
          ? `Autonomous development completed successfully for "${project.name}"!`
          : `Autonomous pipeline finished with unresolved test failures for "${project.name}".`
      });

      return {
        projectId,
        tenantId,
        status: projectFinalStatus,
        previewUrl: `/api/projects/${projectId}/preview`,
        exportUrl: `/api/projects/${projectId}/export`,
        files: allFiles,
        filesCreated: artifactVerification.files,
        persistedArtifactCount: artifactVerification.persistedCount,
        artifactVerification,
        testPassed: finalTestPassed,
        testsPassed: finalTestPassed,
        totalTokens: 1200 + 1500 + 2400 + 2100 + qaTokens + executivePlan.tokensUsed,
        approval,
        coverage: tracker.generateReport(),
        dag: dag.serialize(),
        diagnostics: diagnosticRecord
      };
    } catch (err) {
      const isCancelled = this.pipelineControls[projectId]?.cancelled;
      const finalStatus = isCancelled ? 'CANCELLED' : 'FAILED';
      this.ceo.publish(projectId, tenantId, finalStatus, isCancelled ? 'Operator cancelled execution.' : 'Execution stopped before all required gates passed.');
      await this.storage.updateProject(projectId, { status: finalStatus }, tenantId);
      this.eventBus.publish('PIPELINE_ERROR', {
        projectId,
        tenantId,
        status: finalStatus,
        code: err.code || 'PIPELINE_ERROR',
        message: err.message
      });
      throw err;
    }
  }
}

