/**
 * FreeTierLlmAdapter
 * Strictly free-tier-only LLM hook (e.g., gemini-free-tier or local-ollama).
 * Every call passes through FreeTierGuard — paid providers are rejected and quota
 * exhaustion pauses execution cleanly.
 */
export class FreeTierLlmAdapter {
  /**
   * @param {Object} options
   * @param {import('../core/freeTierGuard.js').FreeTierGuard} options.freeTierGuard
   * @param {string} [options.service='local-ollama'] Must be on FreeTierGuard allowlist
   * @param {Function} [options.generateFn] Optional async ({ prompt, maxTokens }) => { text, tokensUsed }
   */
  constructor(options = {}) {
    this.freeTierGuard = options.freeTierGuard;
    this.service = options.service || 'local-ollama';
    this.generateFn = options.generateFn || null;
  }

  isEnabled() {
    return typeof this.generateFn === 'function';
  }

  async summarizeReview(projectName, bugs = []) {
    if (!this.isEnabled()) return null;
    if (!this.freeTierGuard) {
      throw new Error('FreeTierLlmAdapter requires a FreeTierGuard instance to enforce free-tier policy');
    }
    const prompt = `Summarize ${bugs.length} quality review findings for project "${projectName}".`;
    const estimatedTokens = Math.min(2000, Math.max(120, Math.ceil(prompt.length / 4) + bugs.length * 40));

    return this.freeTierGuard.execute(this.service, { requests: 1, tokens: estimatedTokens }, async () => {
      const res = await this.generateFn({ prompt, maxTokens: 512 });
      return typeof res === 'string' ? res : (res?.text || null);
    });
  }
}
