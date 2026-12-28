import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { ExecutionStatus, normalizeRelativePath } from '../contracts.js';

export const SANDBOX_POLICY = Object.freeze({
  IMAGE: 'node:22-alpine',
  NETWORK: 'none',
  USER: '65534:65534', // nobody:nogroup
  MEMORY: '256m',
  MEMORY_SWAP: '256m',
  CPUS: '1.0',
  PIDS_LIMIT: 64,
  TIMEOUT_MS: 20000,
  MAX_TIMEOUT_MS: 45000,
  MAX_OUTPUT_BYTES: 512 * 1024
});

export class SandboxUnavailableError extends Error {
  constructor(reason) {
    super(`[IsolatedSandbox] Real container isolation is unavailable (${reason}). Refusing to execute untrusted code on the host.`);
    this.name = 'SandboxUnavailableError';
    this.code = 'SANDBOX_UNAVAILABLE';
    this.exitCode = 126;
    this.reason = reason;
  }
}

/**
 * IsolatedSandbox
 * Executes untrusted code strictly inside a hardened, ephemeral Docker container:
 *   --network=none, --read-only, --cap-drop=ALL, --security-opt=no-new-privileges,
 *   --pids-limit=64, --memory=256m, --memory-swap=256m, --cpus=1.0,
 *   --user=65534:65534, --tmpfs=/tmp:rw,noexec,nosuid,size=64m.
 * Fails closed when Docker isolation is unavailable — NEVER falls back to host execution.
 */
export class IsolatedSandbox {
  /**
   * @param {Object} [options]
   * @param {string} [options.image='node:22-alpine']
   * @param {number} [options.timeoutMs=20000]
   * @param {string} [options.memory='256m']
   * @param {string} [options.cpus='1.0']
   * @param {number} [options.pidsLimit=64]
   * @param {boolean} [options.forceUnavailable=false] Useful for fail-closed tests
   * @param {Function} [options.dockerRunner] Optional custom runner hook for unit testing
   */
  constructor(options = {}) {
    this.image = options.image || process.env.QUALITY_SANDBOX_IMAGE || SANDBOX_POLICY.IMAGE;
    this.timeoutMs = Math.min(options.timeoutMs || SANDBOX_POLICY.TIMEOUT_MS, SANDBOX_POLICY.MAX_TIMEOUT_MS);
    this.memory = options.memory || SANDBOX_POLICY.MEMORY;
    this.cpus = options.cpus || SANDBOX_POLICY.CPUS;
    this.pidsLimit = options.pidsLimit || SANDBOX_POLICY.PIDS_LIMIT;
    this.maxOutputBytes = options.maxOutputBytes || SANDBOX_POLICY.MAX_OUTPUT_BYTES;
    this.forceUnavailable = Boolean(options.forceUnavailable);
    this.freeTierGuard = options.freeTierGuard || null;
  }

  probeIsolation() {
    if (this.forceUnavailable) {
      return { available: false, backend: 'NONE', reason: 'Isolation explicitly disabled or unavailable' };
    }
    const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (info.error || info.status !== 0) {
      return {
        available: false,
        backend: 'NONE',
        reason: info.error?.message || (info.stderr || '').trim() || 'Docker daemon offline'
      };
    }

    const imageCheck = spawnSync('docker', ['image', 'inspect', this.image], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (imageCheck.error || imageCheck.status !== 0) {
      return {
        available: false,
        backend: 'NONE',
        reason: `Sandbox image "${this.image}" is not available locally`
      };
    }

    return {
      available: true,
      backend: 'DOCKER_ISOLATED',
      dockerVersion: info.stdout.trim(),
      image: this.image,
      policy: {
        network: SANDBOX_POLICY.NETWORK,
        readOnlyRoot: true,
        capDrop: ['ALL'],
        noNewPrivileges: true,
        user: SANDBOX_POLICY.USER,
        memory: this.memory,
        cpus: this.cpus,
        pidsLimit: this.pidsLimit
      }
    };
  }

  /**
   * Builds hardened docker run argv (no shell interpolation).
   */
  buildDockerArgs(workspaceDir, commandArgv, { writableWorkspace = false, containerName = null } = {}) {
    const name = containerName || `synapse-qa-${crypto.randomUUID().slice(0, 12)}`;
    const mountMode = writableWorkspace ? 'rw' : 'ro';
    return {
      containerName: name,
      args: [
        'run', '--rm',
        '--name', name,
        '--network', SANDBOX_POLICY.NETWORK,
        '--read-only',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--pids-limit', String(this.pidsLimit),
        '--memory', this.memory,
        '--memory-swap', this.memory,
        '--cpus', String(this.cpus),
        '--user', SANDBOX_POLICY.USER,
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
        '--env', 'HOME=/tmp',
        '--env', 'NODE_ENV=test',
        '--env', 'NO_COLOR=1',
        '--mount', `type=bind,source=${path.resolve(workspaceDir)},target=/workspace,${mountMode}`,
        '--workdir', '/workspace',
        this.image,
        ...commandArgv
      ]
    };
  }

  /**
   * Stages project artifacts into a private ephemeral temp directory (mode 0755 for uid 65534 read access).
   */
  stageArtifacts(artifacts) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-qa-sbx-'));
    // Container runs as 65534:65534 read-only bind mount; grant traverse/read only to temp staging dir
    fs.chmodSync(tmpRoot, 0o755);
    for (const art of artifacts) {
      const cleanRel = normalizeRelativePath(art.path);
      const dest = path.resolve(tmpRoot, cleanRel);
      if (!dest.startsWith(tmpRoot + path.sep)) {
        throw new Error(`Staging path escape prevented: ${art.path}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
      fs.writeFileSync(dest, art.content ?? '', { encoding: 'utf8', mode: 0o644 });
    }
    return tmpRoot;
  }

  cleanupDir(dirPath) {
    if (!dirPath) return;
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch (_) {}
  }

  /**
   * Executes commandArgv inside an isolated ephemeral Docker container against staged artifacts.
   * Fails closed if Docker isolation is unavailable.
   */
  async execute(artifacts, commandArgv, options = {}) {
    if (!Array.isArray(commandArgv) || commandArgv.length === 0) {
      throw new Error('commandArgv must be a non-empty array of strings');
    }

    if (this.freeTierGuard) {
      this.freeTierGuard.consume('local-docker-sandbox', { requests: 1 });
    }

    const probe = this.probeIsolation();
    if (!probe.available) {
      return {
        status: ExecutionStatus.SANDBOX_UNAVAILABLE,
        backendUsed: 'NONE',
        isolated: false,
        exitCode: 126,
        stdout: '',
        stderr: `Isolated sandbox unavailable: ${probe.reason}. Host fallback is disabled by security policy.`,
        durationMs: 0,
        timedOut: false,
        command: commandArgv.join(' ')
      };
    }

    const stagedDir = this.stageArtifacts(artifacts);
    const timeoutMs = Math.min(options.timeoutMs || this.timeoutMs, SANDBOX_POLICY.MAX_TIMEOUT_MS);
    const { containerName, args } = this.buildDockerArgs(stagedDir, commandArgv, {
      writableWorkspace: Boolean(options.writableWorkspace)
    });
    const startTime = Date.now();

    try {
      return await new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const proc = spawn('docker', args, {
          stdio: ['ignore', 'pipe', 'pipe']
        });

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            spawnSync('docker', ['kill', containerName], { stdio: 'ignore', timeout: 3000 });
          } catch (_) {}
          try { proc.kill('SIGKILL'); } catch (_) {}
        }, timeoutMs);

        proc.stdout.on('data', (chunk) => {
          if (stdout.length < this.maxOutputBytes) {
            stdout += chunk.toString('utf8').slice(0, this.maxOutputBytes - stdout.length);
          }
        });
        proc.stderr.on('data', (chunk) => {
          if (stderr.length < this.maxOutputBytes) {
            stderr += chunk.toString('utf8').slice(0, this.maxOutputBytes - stderr.length);
          }
        });

        proc.on('error', (err) => {
          clearTimeout(timer);
          resolve({
            status: ExecutionStatus.SANDBOX_UNAVAILABLE,
            backendUsed: 'NONE',
            isolated: false,
            exitCode: 126,
            stdout: '',
            stderr: err.message,
            durationMs: Date.now() - startTime,
            timedOut: false,
            command: commandArgv.join(' ')
          });
        });

        proc.on('close', (code) => {
          clearTimeout(timer);
          const durationMs = Date.now() - startTime;
          const exitCode = timedOut ? 124 : (code ?? 1);
          resolve({
            status: exitCode === 0 ? ExecutionStatus.PASSED : ExecutionStatus.FAILED,
            backendUsed: 'DOCKER_ISOLATED',
            isolated: true,
            containerName,
            policy: probe.policy,
            exitCode,
            stdout: stdout.trim(),
            stderr: timedOut ? `${stderr.trim()}\n[Killed after ${timeoutMs}ms timeout]` : stderr.trim(),
            durationMs,
            timedOut,
            command: commandArgv.join(' ')
          });
        });
      });
    } finally {
      this.cleanupDir(stagedDir);
    }
  }
}
