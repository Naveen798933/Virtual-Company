import { ExecutionStatus, sha256Hex } from '../contracts.js';
import { buildZipBuffer } from '../core/zipPackager.js';
import { HumanApprovalGate, HumanApprovalRequiredError } from '../core/approvalGate.js';

const DEFAULT_DOCKERIGNORE = `node_modules
.git
.env
.env.*
*.log
*.pem
*.key
data
tmp
coverage
`;

/**
 * Generates a hardened multi-stage non-root Alpine Dockerfile for Node.js projects.
 */
export function generateHardenedDockerfile(projectName = 'synapse-app', entrypoint = 'src/server.js', port = 3000) {
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3000;
  return `# Hardened multi-stage Dockerfile for ${projectName}
FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; elif [ -f package.json ] && grep -q '"dependencies"' package.json; then npm install --omit=dev; fi

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
ENV PORT=${safePort}
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules 2>/dev/null || true
COPY . .
RUN chown -R node:node /app
USER node
EXPOSE ${safePort}
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||${safePort})+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "${entrypoint}"]
`;
}

/**
 * DevOpsEngineerAgent (Independent Agent #4)
 * Prepares release artifacts, hardened Dockerfiles/.dockerignore, SHA-256 manifest,
 * secret-scrubbed PKZIP exports, and enforces explicit human approval before any external deployment.
 */
export class DevOpsEngineerAgent {
  constructor(options = {}) {
    this.role = 'DEVOPS_ENGINEER';
    this.name = options.name || 'Devon Kross (DevOps Engineer)';
    this.approvalGate = options.approvalGate || new HumanApprovalGate();
    this.freeTierGuard = options.freeTierGuard || null;
  }

  /**
   * Builds a release package (Dockerfile, .dockerignore, ARTIFACT_MANIFEST.json, and PKZIP buffer).
   * Does NOT deploy externally.
   */
  preparePackage(assignment, { evidenceReport = null } = {}) {
    const startTime = Date.now();
    const filesToPack = assignment.artifacts.map(a => ({ path: a.path, content: a.content }));
    const existingPaths = new Set(filesToPack.map(f => f.path));

    const pkgArt = assignment.artifacts.find(a => a.path === 'package.json');
    let entrypoint = assignment.serverEntrypoint || 'src/index.js';
    if (!assignment.serverEntrypoint && pkgArt) {
      try {
        const parsed = JSON.parse(pkgArt.content);
        if (parsed.main) entrypoint = parsed.main;
      } catch (_) {}
    }
    const generatedFiles = [];

    if (!existingPaths.has('Dockerfile')) {
      const dockerfile = generateHardenedDockerfile(assignment.projectName, entrypoint, assignment.serverPort || 3000);
      filesToPack.push({ path: 'Dockerfile', content: dockerfile });
      generatedFiles.push('Dockerfile');
    }
    if (!existingPaths.has('.dockerignore')) {
      filesToPack.push({ path: '.dockerignore', content: DEFAULT_DOCKERIGNORE });
      generatedFiles.push('.dockerignore');
    }

    const zipResult = buildZipBuffer(filesToPack, { excludeSensitive: true });

    const manifestEntries = zipResult.includedFiles
      .slice()
      .sort()
      .map(p => {
        const f = filesToPack.find(x => x.path === p);
        const buf = Buffer.isBuffer(f?.content) ? f.content : Buffer.from(f?.content ?? '', 'utf8');
        return {
          path: p,
          sizeBytes: buf.length,
          sha256: sha256Hex(buf)
        };
      });

    const manifest = {
      manifestVersion: '1.0.0',
      projectId: assignment.projectId,
      projectName: assignment.projectName,
      targetEnvironment: assignment.targetEnvironment || 'staging',
      createdAt: new Date().toISOString(),
      createdBy: this.name,
      generatedFiles,
      excludedSensitiveFiles: zipResult.excludedFiles,
      fileCount: manifestEntries.length,
      files: manifestEntries,
      qualityReportDigest: evidenceReport?.reportDigestSha256 || null,
      releaseReady: Boolean(evidenceReport?.releaseReady)
    };
    const manifestJson = JSON.stringify(manifest, null, 2);
    const manifestSha256 = sha256Hex(manifestJson);

    // Final ZIP includes ARTIFACT_MANIFEST.json
    const finalZip = buildZipBuffer(
      [...filesToPack, { path: 'ARTIFACT_MANIFEST.json', content: manifestJson }],
      { excludeSensitive: true }
    );

    return {
      agent: this.role,
      name: this.name,
      status: ExecutionStatus.PASSED,
      projectId: assignment.projectId,
      generatedFiles,
      excludedSensitiveFiles: finalZip.excludedFiles,
      includedFiles: finalZip.includedFiles,
      manifest,
      manifestSha256,
      zipBuffer: finalZip.buffer,
      zipBytes: finalZip.buffer.length,
      zipSha256: sha256Hex(finalZip.buffer),
      durationMs: Date.now() - startTime
    };
  }

  /**
   * Registers a pending human deployment approval bound to the exact artifact manifest SHA-256.
   */
  requestHumanDeploymentApproval({ projectId, targetEnvironment = 'production', packageResult, evidenceReport, reason }) {
    if (!packageResult?.manifestSha256) {
      throw new Error('Prepared release package with manifestSha256 is required before requesting deployment approval');
    }
    if (evidenceReport && !evidenceReport.releaseReady) {
      throw new Error(`Cannot request deployment approval: build is not release-ready (decision: ${evidenceReport.decision})`);
    }
    return this.approvalGate.requestDeploymentApproval({
      projectId,
      targetEnvironment,
      manifestSha256: packageResult.manifestSha256,
      reason: reason || `Deploy ${projectId} to ${targetEnvironment} after passing Code Review, Security Audit, and QA verification.`,
      requestedBy: this.role,
      summary: {
        zipSha256: packageResult.zipSha256,
        fileCount: packageResult.includedFiles.length,
        totalTestsExecuted: evidenceReport?.executionEvidence?.totalTestsExecuted ?? 0,
        decision: evidenceReport?.decision || null
      }
    });
  }

  /**
   * Executes an external deployment adapter ONLY AFTER verifying and consuming a valid signed human approval
   * and enforcing free-tier quota guardrails.
   */
  async deployExternal({ projectId, targetEnvironment = 'production', packageResult, approvalId, approvalSignature, providerService = 'render-free', deployFn }) {
    if (typeof deployFn !== 'function') {
      throw new Error('A deployFn callback is required for external deployment execution');
    }

    // 1. Non-bypassable cryptographic human approval check
    const approvalReceipt = this.approvalGate.verifyAndConsume({
      approvalId,
      signature: approvalSignature,
      projectId,
      targetEnvironment,
      manifestSha256: packageResult?.manifestSha256
    });

    // 2. Enforce strictly free-tier deployment service & pause if quota exhausted
    if (this.freeTierGuard) {
      this.freeTierGuard.consume(providerService, { requests: 1 });
    }

    const deployOutcome = await deployFn({
      projectId,
      targetEnvironment,
      manifestSha256: packageResult.manifestSha256,
      zipSha256: packageResult.zipSha256,
      approvalReceipt
    });

    return {
      status: 'DEPLOYED',
      providerService,
      targetEnvironment,
      approvalReceipt,
      deployOutcome,
      deployedAt: new Date().toISOString()
    };
  }
}

export { HumanApprovalRequiredError };
