import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isExcludedPath, resolveSafePath, validateRelativePath } from './pathValidator.js';

export const ArtifactVerificationCodes = {
  ZERO_PERSISTED: 'ARTIFACT_ZERO_PERSISTED',
  EMPTY_MANIFEST: 'ARTIFACT_EMPTY_MANIFEST',
  PARTIAL_PERSISTENCE: 'ARTIFACT_PARTIAL_PERSISTENCE',
  MISSING_REQUIRED: 'ARTIFACT_REQUIRED_MISSING',
  CHECKSUM_MISMATCH: 'ARTIFACT_CHECKSUM_MISMATCH',
  TENANT_MISMATCH: 'ARTIFACT_TENANT_MISMATCH',
  DB_ERROR: 'ARTIFACT_DB_ERROR',
  RESTORE_EMPTY: 'ARTIFACT_RESTORE_EMPTY'
};

export class ArtifactPersistenceError extends Error {
  /**
   * @param {string} message
   * @param {object} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'ArtifactPersistenceError';
    this.code = options.code || ArtifactVerificationCodes.PARTIAL_PERSISTENCE;
    this.isTransient = Boolean(options.isTransient);
    this.details = options.details || {};
    if (options.cause) this.cause = options.cause;
  }
}

/**
 * Compute hex SHA-256 digest of a UTF-8 string or Buffer.
 */
export function computeSha256(content) {
  const input = Buffer.isBuffer(content) ? content : String(content ?? '');
  return crypto.createHash('sha256').update(input, Buffer.isBuffer(input) ? undefined : 'utf8').digest('hex');
}

/**
 * Classify database / storage errors into transient vs permanent.
 */
export function isTransientPersistenceError(error) {
  if (!error) return false;
  if (typeof error.isTransient === 'boolean') return error.isTransient;
  const code = String(error.code || '').toUpperCase();
  if ([
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH',
    'SQLITE_BUSY', 'SQLITE_LOCKED',
    '40001', '40P01', '57P01', '57P02', '57P03', '08000', '08003', '08006', '53300'
  ].includes(code)) {
    return true;
  }
  const msg = String(error.message || '').toLowerCase();
  if (
    msg.includes('tenant ownership mismatch') ||
    msg.includes('checksum') ||
    msg.includes('required') ||
    msg.includes('syntax') ||
    msg.includes('violates check constraint') ||
    msg.includes('violates not-null constraint') ||
    msg.includes('violates foreign key constraint') ||
    msg.includes('sqlite_readonly') ||
    msg.includes('permission denied')
  ) {
    return false;
  }
  return (
    msg.includes('transient') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('sqlite_busy') ||
    msg.includes('database is locked') ||
    msg.includes('connection terminated') ||
    msg.includes('deadlock') ||
    msg.includes('temporarily unavailable')
  );
}

/**
 * Collect expected non-excluded files and compute exact SHA-256 digests from the workspace.
 * Uses explicit `node:fs` (never relies on REPL/eval globals).
 *
 * @param {object} sandbox SandboxExecutor instance
 * @param {string} projectId
 * @param {object} [options]
 * @returns {Array<{filePath: string, content: string, sha256: string, sizeBytes: number, fileType: string}>}
 */
export function collectWorkspaceArtifactManifest(sandbox, projectId, options = {}) {
  const workspaceDir = sandbox.getProjectWorkspace(projectId);
  const rawFiles = Array.isArray(options.filePaths) && options.filePaths.length > 0
    ? options.filePaths
    : sandbox.listFiles(projectId);

  const seen = new Set();
  const manifest = [];

  for (const rawRelPath of rawFiles) {
    const normalized = String(rawRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);

    if (
      normalized.includes('node_modules/') ||
      normalized.startsWith('.git/') ||
      path.basename(normalized).startsWith('.env') ||
      isExcludedPath(normalized)
    ) {
      continue;
    }

    const safeRel = validateRelativePath(normalized);
    const fullPath = resolveSafePath(workspaceDir, safeRel);
    if (!fs.existsSync(fullPath)) {
      throw new ArtifactPersistenceError(
        `Expected workspace artifact missing on disk before persistence: ${safeRel}`,
        {
          code: ArtifactVerificationCodes.MISSING_REQUIRED,
          isTransient: false,
          details: { projectId, missingOnDisk: safeRel }
        }
      );
    }

    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;

    const content = fs.readFileSync(fullPath, 'utf8');
    const sha256 = computeSha256(content);
    const sizeBytes = Buffer.byteLength(content, 'utf8');

    manifest.push({
      filePath: safeRel,
      content,
      sha256,
      sizeBytes,
      fileType: options.fileType || 'CODE'
    });
  }

  manifest.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return manifest;
}

/**
 * Verify persisted database state against the expected workspace manifest via read-back.
 */
export async function verifyPersistedArtifacts({
  storage,
  projectId,
  tenantId = 'tenant-default',
  manifest,
  requiredFiles = []
}) {
  if (!storage || typeof storage.listArtifactRecords !== 'function') {
    throw new ArtifactPersistenceError('Storage engine does not support artifact read-back', {
      code: ArtifactVerificationCodes.DB_ERROR,
      isTransient: false,
      details: { projectId, tenantId }
    });
  }

  // Verify project tenant ownership when project row exists
  if (typeof storage.getProject === 'function') {
    const project = await storage.getProject(projectId);
    if (project && (project.tenant_id || 'tenant-default') !== tenantId) {
      return {
        verified: false,
        code: ArtifactVerificationCodes.TENANT_MISMATCH,
        expectedCount: manifest.length,
        persistedCount: 0,
        missingFiles: manifest.map(m => m.filePath),
        missingRequiredFiles: [...requiredFiles],
        checksumMismatches: [],
        tenantMismatches: [{
          scope: 'project',
          projectId,
          expectedTenantId: tenantId,
          actualTenantId: project.tenant_id
        }],
        extraFiles: []
      };
    }
  }

  // Query unconstrained by tenantId so any cross-tenant records are caught explicitly
  const readBackAll = await storage.listArtifactRecords(projectId, null, { fileType: 'CODE' });
  const records = Array.isArray(readBackAll) ? readBackAll : [];

  const tenantMismatches = [];
  const byPath = new Map();

  for (const rec of records) {
    const recTenant = rec.tenant_id || 'tenant-default';
    if (recTenant !== tenantId) {
      tenantMismatches.push({
        scope: 'artifact',
        artifactId: rec.id,
        filePath: rec.file_path,
        expectedTenantId: tenantId,
        actualTenantId: recTenant
      });
    }
    if (!byPath.has(rec.file_path)) {
      byPath.set(rec.file_path, rec);
    }
  }

  const expectedPaths = new Set(manifest.map(m => m.filePath));
  const missingFiles = [];
  const checksumMismatches = [];

  for (const item of manifest) {
    const rec = byPath.get(item.filePath);
    if (!rec) {
      missingFiles.push(item.filePath);
      continue;
    }

    const storedHash = String(rec.file_hash || '').toLowerCase();
    const hasContent = rec.content !== null && rec.content !== undefined;
    const readBackContentHash = hasContent ? computeSha256(rec.content) : null;
    const storedSize = Number(rec.file_size_bytes ?? -1);

    if (
      !storedHash ||
      storedHash !== item.sha256 ||
      !hasContent ||
      readBackContentHash !== item.sha256 ||
      storedSize !== item.sizeBytes
    ) {
      checksumMismatches.push({
        filePath: item.filePath,
        expectedHash: item.sha256,
        storedHash,
        readBackContentHash,
        expectedSizeBytes: item.sizeBytes,
        storedSizeBytes: storedSize
      });
    }
  }

  const missingRequiredFiles = [];
  for (const reqPath of requiredFiles) {
    const normalizedReq = String(reqPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const rec = byPath.get(normalizedReq);
    if (!rec || rec.content === null || rec.content === undefined) {
      missingRequiredFiles.push(normalizedReq);
    }
  }

  const extraFiles = [];
  for (const rec of records) {
    if (!expectedPaths.has(rec.file_path)) {
      extraFiles.push(rec.file_path);
    }
  }

  const persistedCount = records.length;
  const expectedCount = manifest.length;
  const countMatches = persistedCount === expectedCount && expectedCount > 0;

  let code = null;
  if (tenantMismatches.length > 0) {
    code = ArtifactVerificationCodes.TENANT_MISMATCH;
  } else if (persistedCount === 0) {
    code = ArtifactVerificationCodes.ZERO_PERSISTED;
  } else if (missingRequiredFiles.length > 0) {
    code = ArtifactVerificationCodes.MISSING_REQUIRED;
  } else if (checksumMismatches.length > 0) {
    code = ArtifactVerificationCodes.CHECKSUM_MISMATCH;
  } else if (!countMatches || missingFiles.length > 0) {
    code = ArtifactVerificationCodes.PARTIAL_PERSISTENCE;
  }

  const verified = Boolean(
    expectedCount > 0 &&
    countMatches &&
    missingFiles.length === 0 &&
    missingRequiredFiles.length === 0 &&
    checksumMismatches.length === 0 &&
    tenantMismatches.length === 0 &&
    extraFiles.length === 0
  );

  return {
    verified,
    code,
    projectId,
    tenantId,
    expectedCount,
    persistedCount,
    missingFiles,
    missingRequiredFiles,
    checksumMismatches,
    tenantMismatches,
    extraFiles,
    manifestHashes: Object.fromEntries(manifest.map(m => [m.filePath, m.sha256]))
  };
}

function sleep(ms) {
  return ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
}

async function saveSingleArtifactWithRetry({
  storage,
  projectId,
  tenantId,
  jobId,
  item,
  maxRetries,
  retryDelayMs
}) {
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await storage.saveArtifactRecord({
        tenantId,
        projectId,
        jobId,
        filePath: item.filePath,
        fileType: item.fileType || 'CODE',
        fileHash: item.sha256,
        fileSizeBytes: item.sizeBytes,
        content: item.content,
        storageBackend: storage.isPostgres ? 'POSTGRES_DB' : 'LOCAL',
        storageKey: `${tenantId}/${projectId}/${item.filePath}`,
        retentionPolicy: 'PROJECT_LIFETIME'
      });
      return { ok: true, filePath: item.filePath };
    } catch (err) {
      lastError = err;
      if (!isTransientPersistenceError(err) || attempt >= maxRetries) {
        break;
      }
      await sleep(retryDelayMs * (attempt + 1));
    }
  }
  return {
    ok: false,
    filePath: item.filePath,
    error: lastError?.message || 'Unknown persistence error',
    transient: isTransientPersistenceError(lastError)
  };
}

async function rollbackPartialAttemptArtifacts({ storage, projectId, tenantId, jobId }) {
  try {
    if (jobId && typeof storage.markJobArtifactsDeleted === 'function') {
      await storage.markJobArtifactsDeleted(projectId, jobId, tenantId);
      return;
    }
    if (typeof storage.listArtifactRecords === 'function' && typeof storage.markArtifactDeleted === 'function') {
      const partial = await storage.listArtifactRecords(projectId, tenantId, { fileType: 'CODE' });
      for (const rec of (partial || [])) {
        await storage.markArtifactDeleted(rec.id);
      }
    }
  } catch (_) {
    // Best-effort cleanup so failed run does not leave half-persisted artifacts active
  }
}

/**
 * Persist all project workspace artifacts, run full DB read-back verification,
 * perform controlled recovery on partial/transient/corrupted writes, and fail cleanly if unrecoverable.
 */
export async function persistAndVerifyProjectArtifacts({
  storage,
  sandbox,
  projectId,
  tenantId = 'tenant-default',
  jobId = null,
  eventBus = null,
  filePaths = null,
  requiredFiles = null,
  maxFileRetries = 2,
  retryDelayMs = 25,
  maxRecoveryPasses = 2,
  recoveryDelayMs = 40
}) {
  const manifest = collectWorkspaceArtifactManifest(sandbox, projectId, { filePaths });
  if (manifest.length === 0) {
    throw new ArtifactPersistenceError(
      `Artifact verification failed for ${projectId}: workspace manifest contains 0 persistable files.`,
      {
        code: ArtifactVerificationCodes.EMPTY_MANIFEST,
        isTransient: false,
        details: { projectId, tenantId, expectedCount: 0, persistedCount: 0 }
      }
    );
  }

  const effectiveRequired = Array.isArray(requiredFiles) && requiredFiles.length > 0
    ? requiredFiles
    : (manifest.some(m => m.filePath === 'package.json') ? ['package.json'] : [manifest[0].filePath]);

  const manifestMap = new Map(manifest.map(m => [m.filePath, m]));
  const failedWrites = [];

  for (const item of manifest) {
    const outcome = await saveSingleArtifactWithRetry({
      storage,
      projectId,
      tenantId,
      jobId,
      item,
      maxRetries: maxFileRetries,
      retryDelayMs
    });
    if (!outcome.ok) {
      failedWrites.push(outcome);
    }
  }

  let verification = await verifyPersistedArtifacts({
    storage,
    projectId,
    tenantId,
    manifest,
    requiredFiles: effectiveRequired
  });

  let recoveryAttempts = 0;

  // Controlled recovery loop for partial persistence or corrupted/missing read-backs
  while (!verification.verified && recoveryAttempts < maxRecoveryPasses) {
    // Do not attempt to overwrite or repair across a tenant security violation
    if (verification.tenantMismatches.length > 0) {
      break;
    }

    const repairPaths = new Set([
      ...verification.missingFiles,
      ...verification.missingRequiredFiles,
      ...verification.checksumMismatches.map(c => c.filePath),
      ...failedWrites.map(f => f.filePath)
    ]);

    if (repairPaths.size === 0) {
      break;
    }

    recoveryAttempts++;
    eventBus?.publish('ARTIFACT_RECOVERY_STARTED', {
      projectId,
      tenantId,
      jobId,
      attempt: recoveryAttempts,
      repairCount: repairPaths.size,
      missingFiles: verification.missingFiles,
      checksumMismatches: verification.checksumMismatches.map(c => c.filePath),
      message: `Starting controlled artifact recovery pass ${recoveryAttempts}/${maxRecoveryPasses} for ${repairPaths.size} file(s)`
    });

    await sleep(recoveryDelayMs * recoveryAttempts);

    // Clear stale unexpected/corrupt records only if extra files from failed writes exist
    if (verification.extraFiles.length > 0 && typeof storage.listArtifactRecords === 'function' && typeof storage.markArtifactDeleted === 'function') {
      const allActive = await storage.listArtifactRecords(projectId, tenantId, { fileType: 'CODE' });
      const extraSet = new Set(verification.extraFiles);
      for (const rec of (allActive || [])) {
        if (extraSet.has(rec.file_path)) {
          await storage.markArtifactDeleted(rec.id);
        }
      }
    }

    failedWrites.length = 0;
    for (const relPath of repairPaths) {
      const item = manifestMap.get(relPath);
      if (!item) continue;
      const outcome = await saveSingleArtifactWithRetry({
        storage,
        projectId,
        tenantId,
        jobId,
        item,
        maxRetries: maxFileRetries,
        retryDelayMs
      });
      if (!outcome.ok) {
        failedWrites.push(outcome);
      }
    }

    verification = await verifyPersistedArtifacts({
      storage,
      projectId,
      tenantId,
      manifest,
      requiredFiles: effectiveRequired
    });

    if (verification.verified) {
      eventBus?.publish('ARTIFACT_RECOVERY_SUCCEEDED', {
        projectId,
        tenantId,
        jobId,
        attempt: recoveryAttempts,
        persistedCount: verification.persistedCount,
        message: `Controlled artifact recovery succeeded on pass ${recoveryAttempts} (${verification.persistedCount}/${verification.expectedCount} verified)`
      });
      break;
    }
  }

  if (!verification.verified) {
    await rollbackPartialAttemptArtifacts({ storage, projectId, tenantId, jobId });

    const allFailedTransient = failedWrites.length > 0 &&
      failedWrites.every(f => f.transient) &&
      verification.tenantMismatches.length === 0 &&
      verification.checksumMismatches.length === 0;

    const code = verification.code || (failedWrites.length > 0 ? ArtifactVerificationCodes.DB_ERROR : ArtifactVerificationCodes.PARTIAL_PERSISTENCE);

    const failureDetails = {
      ...verification,
      failedWrites,
      recoveryAttempts,
      rolledBack: true
    };

    eventBus?.publish('ARTIFACT_RECOVERY_FAILED', {
      projectId,
      tenantId,
      jobId,
      code,
      recoveryAttempts,
      expectedCount: verification.expectedCount,
      persistedCount: verification.persistedCount,
      missingFiles: verification.missingFiles,
      checksumMismatches: verification.checksumMismatches.length,
      tenantMismatches: verification.tenantMismatches.length,
      message: `Artifact persistence verification failed (${code}): persisted ${verification.persistedCount}/${verification.expectedCount} files after ${recoveryAttempts} recovery pass(es)`
    });

    throw new ArtifactPersistenceError(
      `Artifact persistence gate failed for ${projectId} (${code}): persisted ${verification.persistedCount}/${verification.expectedCount}, missing=${verification.missingFiles.length}, checksumMismatches=${verification.checksumMismatches.length}, tenantMismatches=${verification.tenantMismatches.length}`,
      {
        code,
        isTransient: allFailedTransient,
        details: failureDetails
      }
    );
  }

  eventBus?.publish('ARTIFACTS_VERIFIED', {
    projectId,
    tenantId,
    jobId,
    expectedCount: verification.expectedCount,
    persistedCount: verification.persistedCount,
    recoveryAttempts,
    message: `Verified ${verification.persistedCount}/${verification.expectedCount} artifacts in database with matching SHA-256 checksums and tenant ownership`
  });

  return {
    ...verification,
    recoveryAttempts,
    files: manifest.map(m => m.filePath)
  };
}

/**
 * Restore a project workspace onto ephemeral local disk from verified database artifacts.
 */
export async function restoreProjectWorkspace({
  storage,
  sandbox,
  artifactService = null,
  projectId,
  tenantId = 'tenant-default',
  eventBus = null,
  verifyChecksums = true
}) {
  if (typeof storage.getProject === 'function') {
    const project = await storage.getProject(projectId);
    if (project && (project.tenant_id || 'tenant-default') !== tenantId) {
      throw new ArtifactPersistenceError(
        `Tenant ownership mismatch restoring workspace for ${projectId}: expected ${project.tenant_id}, got ${tenantId}`,
        {
          code: ArtifactVerificationCodes.TENANT_MISMATCH,
          isTransient: false,
          details: { projectId, expectedTenantId: project.tenant_id, actualTenantId: tenantId }
        }
      );
    }
  }

  const allRecords = await storage.listArtifactRecords(projectId, null, { fileType: 'CODE' });
  const records = Array.isArray(allRecords) ? allRecords : [];
  if (records.length === 0) {
    throw new ArtifactPersistenceError(
      `No persisted artifacts found to restore workspace for ${projectId}`,
      {
        code: ArtifactVerificationCodes.RESTORE_EMPTY,
        isTransient: false,
        details: { projectId, tenantId }
      }
    );
  }

  const mismatchedTenant = records.filter(r => (r.tenant_id || 'tenant-default') !== tenantId);
  if (mismatchedTenant.length > 0) {
    throw new ArtifactPersistenceError(
      `Tenant ownership mismatch on ${mismatchedTenant.length} persisted artifact(s) for ${projectId}`,
      {
        code: ArtifactVerificationCodes.TENANT_MISMATCH,
        isTransient: false,
        details: {
          projectId,
          tenantId,
          mismatchedFiles: mismatchedTenant.map(r => ({ filePath: r.file_path, actualTenantId: r.tenant_id }))
        }
      }
    );
  }

  const workspaceDir = sandbox.getProjectWorkspace(projectId);
  if (!fs.existsSync(workspaceDir)) {
    fs.mkdirSync(workspaceDir, { recursive: true });
  }

  const restoredFiles = [];

  for (const record of records) {
    let rawContent = record.content;
    if ((rawContent === null || rawContent === undefined) && artifactService?.storageProvider && record.storage_key) {
      const buf = await artifactService.storageProvider.downloadObject(record.storage_key);
      rawContent = buf.toString('utf8');
    }

    if (rawContent === null || rawContent === undefined) {
      throw new ArtifactPersistenceError(
        `Persisted artifact ${record.file_path} has no content available for restoration`,
        {
          code: ArtifactVerificationCodes.CHECKSUM_MISMATCH,
          isTransient: false,
          details: { projectId, filePath: record.file_path }
        }
      );
    }

    const expectedHash = String(record.file_hash || '').toLowerCase();
    const contentHash = computeSha256(rawContent);
    if (verifyChecksums && expectedHash && contentHash !== expectedHash) {
      throw new ArtifactPersistenceError(
        `Checksum mismatch before restoring ${record.file_path}: expected ${expectedHash}, got ${contentHash}`,
        {
          code: ArtifactVerificationCodes.CHECKSUM_MISMATCH,
          isTransient: false,
          details: { projectId, filePath: record.file_path, expectedHash, actualHash: contentHash }
        }
      );
    }

    const safeTarget = resolveSafePath(workspaceDir, record.file_path);
    const parentDir = path.dirname(safeTarget);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    fs.writeFileSync(safeTarget, rawContent, 'utf8');

    const diskContent = fs.readFileSync(safeTarget, 'utf8');
    const diskHash = computeSha256(diskContent);
    if (verifyChecksums && expectedHash && diskHash !== expectedHash) {
      throw new ArtifactPersistenceError(
        `Checksum mismatch after writing restored file ${record.file_path}: expected ${expectedHash}, got ${diskHash}`,
        {
          code: ArtifactVerificationCodes.CHECKSUM_MISMATCH,
          isTransient: false,
          details: { projectId, filePath: record.file_path, expectedHash, actualHash: diskHash }
        }
      );
    }

    restoredFiles.push({
      filePath: record.file_path,
      sha256: diskHash,
      sizeBytes: Buffer.byteLength(diskContent, 'utf8')
    });
  }

  restoredFiles.sort((a, b) => a.filePath.localeCompare(b.filePath));

  eventBus?.publish('WORKSPACE_RESTORED', {
    projectId,
    tenantId,
    restoredCount: restoredFiles.length,
    message: `Restored ${restoredFiles.length} verified artifacts into ephemeral workspace`
  });

  return {
    projectId,
    tenantId,
    workspaceDir,
    restoredCount: restoredFiles.length,
    files: restoredFiles.map(f => f.filePath),
    checksumVerified: verifyChecksums
  };
}
