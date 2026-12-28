import crypto from 'node:crypto';
import { sha256Hex } from '../contracts.js';

export class HumanApprovalRequiredError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'HumanApprovalRequiredError';
    this.code = 'HUMAN_APPROVAL_REQUIRED';
    this.details = details;
  }
}

/**
 * HumanApprovalGate
 * Cryptographically signed, payload-bound, single-use, TTL-limited human sign-off
 * barrier required before ANY external deployment action.
 */
export class HumanApprovalGate {
  /**
   * @param {Object} [options]
   * @param {string} [options.signingSecret] HMAC-SHA256 secret key (ephemeral random key generated if unset)
   * @param {number} [options.defaultTtlMs=86400000] 24h TTL
   */
  constructor(options = {}) {
    this.signingSecret = options.signingSecret || process.env.QUALITY_APPROVAL_SECRET || crypto.randomBytes(32).toString('hex');
    this.defaultTtlMs = options.defaultTtlMs || 24 * 60 * 60 * 1000;
    this.requests = new Map(); // approvalId -> ApprovalRequest
    this.consumedIds = new Set();
  }

  _sign({ approvalId, projectId, targetEnvironment, manifestSha256, decision, approverId, decidedAt, nonce }) {
    const canonical = [approvalId, projectId, targetEnvironment, manifestSha256, decision, approverId, decidedAt, nonce].join('|');
    return crypto.createHmac('sha256', this.signingSecret).update(canonical).digest('hex');
  }

  requestDeploymentApproval({
    projectId,
    targetEnvironment = 'production',
    manifestSha256,
    reason = 'External deployment requested after QA & Security verification',
    requestedBy = 'DEVOPS_ENGINEER_AGENT',
    summary = {}
  }) {
    if (!projectId || !manifestSha256) {
      throw new Error('projectId and manifestSha256 are required to request deployment approval');
    }
    const approvalId = `qappr_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const record = {
      approvalId,
      projectId,
      targetEnvironment,
      manifestSha256,
      actionType: 'EXTERNAL_DEPLOYMENT',
      status: 'PENDING',
      reason,
      requestedBy,
      summary,
      createdAt: now,
      expiresAt: new Date(Date.now() + this.defaultTtlMs).toISOString(),
      decidedAt: null,
      approverId: null,
      notes: null,
      nonce: crypto.randomBytes(12).toString('hex'),
      signature: null
    };
    this.requests.set(approvalId, record);
    return { ...record };
  }

  /**
   * Human operator explicitly approves or rejects a pending deployment request.
   * Agent role IDs are rejected to prevent self-approval bypass.
   */
  recordHumanDecision(approvalId, { decision, approverId, notes = '', isHumanOperator = true }) {
    const record = this.requests.get(approvalId);
    if (!record) {
      throw new Error(`Approval request "${approvalId}" not found`);
    }
    if (record.status !== 'PENDING') {
      throw new Error(`Approval "${approvalId}" is already resolved as "${record.status}"`);
    }
    if (!isHumanOperator || !approverId || /_agent$/i.test(approverId) || /^agent:/i.test(approverId)) {
      throw new HumanApprovalRequiredError('Automated agents are strictly prohibited from self-approving external deployments.', {
        approvalId,
        approverId
      });
    }
    if (!['APPROVE', 'REJECT'].includes(decision)) {
      throw new Error('Decision must be "APPROVE" or "REJECT"');
    }
    if (Date.now() > new Date(record.expiresAt).getTime()) {
      record.status = 'EXPIRED';
      throw new HumanApprovalRequiredError(`Approval request "${approvalId}" has expired`, { approvalId, status: 'EXPIRED' });
    }

    const decidedAt = new Date().toISOString();
    record.status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    record.approverId = approverId;
    record.notes = notes;
    record.decidedAt = decidedAt;
    record.signature = this._sign({
      approvalId: record.approvalId,
      projectId: record.projectId,
      targetEnvironment: record.targetEnvironment,
      manifestSha256: record.manifestSha256,
      decision: record.status,
      approverId: record.approverId,
      decidedAt: record.decidedAt,
      nonce: record.nonce
    });
    return { ...record };
  }

  /**
   * Verifies and atomically consumes a signed human approval matching exact project, environment, and manifest hash.
   */
  verifyAndConsume({ approvalId, signature, projectId, targetEnvironment, manifestSha256 }) {
    if (!approvalId) {
      throw new HumanApprovalRequiredError('Missing human approvalId for external deployment');
    }
    const record = this.requests.get(approvalId);
    if (!record) {
      throw new HumanApprovalRequiredError(`Unknown approvalId "${approvalId}"`);
    }
    if (this.consumedIds.has(approvalId)) {
      throw new HumanApprovalRequiredError(`Approval "${approvalId}" was already consumed (single-use enforcement)`);
    }
    if (record.status !== 'APPROVED') {
      throw new HumanApprovalRequiredError(`Deployment blocked: approval "${approvalId}" status is "${record.status}"`, {
        approvalId,
        status: record.status
      });
    }
    if (Date.now() > new Date(record.expiresAt).getTime()) {
      throw new HumanApprovalRequiredError(`Deployment blocked: approval "${approvalId}" expired`);
    }
    if (record.projectId !== projectId || record.targetEnvironment !== targetEnvironment || record.manifestSha256 !== manifestSha256) {
      throw new HumanApprovalRequiredError('Deployment blocked: approval does not match target project, environment, or artifact manifest SHA-256');
    }

    const expectedSig = this._sign({
      approvalId: record.approvalId,
      projectId: record.projectId,
      targetEnvironment: record.targetEnvironment,
      manifestSha256: record.manifestSha256,
      decision: 'APPROVED',
      approverId: record.approverId,
      decidedAt: record.decidedAt,
      nonce: record.nonce
    });
    const supplied = signature || '';
    if (supplied.length !== expectedSig.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expectedSig))) {
      throw new HumanApprovalRequiredError('Deployment blocked: invalid or missing cryptographic human approval signature');
    }

    this.consumedIds.add(approvalId);
    return {
      verified: true,
      approvalId,
      approverId: record.approverId,
      decidedAt: record.decidedAt,
      receiptHash: sha256Hex(`${approvalId}:${manifestSha256}:${record.decidedAt}`)
    };
  }
}
