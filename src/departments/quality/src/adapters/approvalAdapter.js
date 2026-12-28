/**
 * ApprovalAdapter
 * Non-invasive bridge synchronizing Quality Department deployment approval requests
 * with Synapse's existing ApprovalManager (src/approval/approvalManager.js) when provided.
 * Existing ApprovalManager is NOT modified.
 */
export class ApprovalAdapter {
  /**
   * @param {Object} options
   * @param {import('../core/approvalGate.js').HumanApprovalGate} options.qualityGate
   * @param {Object} [options.synapseApprovalManager] Existing ApprovalManager instance (optional)
   */
  constructor({ qualityGate, synapseApprovalManager = null }) {
    if (!qualityGate) throw new Error('ApprovalAdapter requires a HumanApprovalGate instance');
    this.qualityGate = qualityGate;
    this.synapseApprovalManager = synapseApprovalManager;
  }

  async syncPendingRequest(qualityApprovalRequest, tenantId = 'tenant-default') {
    if (!this.synapseApprovalManager || typeof this.synapseApprovalManager.requestApproval !== 'function') {
      return { synced: false, qualityApprovalId: qualityApprovalRequest.approvalId, synapseApprovalId: null };
    }
    const created = await this.synapseApprovalManager.requestApproval({
      projectId: qualityApprovalRequest.projectId,
      tenantId,
      actionType: 'PRODUCTION_DEPLOYMENT',
      payload: {
        qualityApprovalId: qualityApprovalRequest.approvalId,
        targetEnvironment: qualityApprovalRequest.targetEnvironment,
        manifestSha256: qualityApprovalRequest.manifestSha256,
        summary: qualityApprovalRequest.summary
      },
      riskLevel: 'CRITICAL',
      reason: qualityApprovalRequest.reason,
      requestedBy: 'DEVOPS_ENGINEER_AGENT'
    });
    return {
      synced: true,
      qualityApprovalId: qualityApprovalRequest.approvalId,
      synapseApprovalId: created?.id || null
    };
  }
}
