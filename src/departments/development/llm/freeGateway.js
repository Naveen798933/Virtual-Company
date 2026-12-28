// Wraps the existing FreeRoleRouter clients. Keys stay inside those clients:
// this module never reads, stores or logs them.
import { ProviderPausedError } from '../core/errors.js';

export const FREE_PROVIDERS = Object.freeze(['cloudflare', 'pollinations', 'ollama', 'openrouter', 'gemini']);
const QUOTA = /quota|HTTP (?:402|429)|resource.?exhausted|rate.?limit/i;
const redact = text => String(text || '').replace(/(sk-[\w-]{8,}|AIza[\w-]{20,}|Bearer\s+\S+|key=[^&\s]+)/g, '[REDACTED]').slice(0, 300);

export class FreeGateway {
  /** @param {{clients: Record<string, {generate: Function}>, quotaPauseMs?: number, outagePauseMs?: number}} options */
  constructor({ clients, quotaPauseMs = 60 * 60 * 1000, outagePauseMs = 60 * 1000 } = {}) {
    const names = Object.keys(clients || {});
    if (!names.length || names.some(n => !FREE_PROVIDERS.includes(n))) throw new TypeError('Only free providers are allowed: ' + FREE_PROVIDERS.join(', '));
    this.clients = clients; this.quotaPauseMs = quotaPauseMs; this.outagePauseMs = outagePauseMs;
  }

  static fromRouter(router, { allowGeminiFreeTier = false, ...options } = {}) {
    if (router.simulationMode) throw new ProviderPausedError('NOT_CONFIGURED', 'Simulation mode is not permitted for development runs.');
    const clients = {};
    for (const name of FREE_PROVIDERS) {
      if (name === 'gemini' && !allowGeminiFreeTier) continue;
      const c = router[name];
      if (c?.apiKey && !c.simulationMode) clients[name] = c;
    }
    if (!Object.keys(clients).length) throw new ProviderPausedError('NOT_CONFIGURED', 'No live free provider is configured. Simulated output is never used.');
    return new FreeGateway({ clients, ...options });
  }

  async generate({ providers = FREE_PROVIDERS, ...params }) {
    const failures = [];
    const order = [...new Set([...FREE_PROVIDERS.filter(p=>!['openrouter','gemini'].includes(p)), ...providers])];
    for (const name of order.filter(p => this.clients[p])) {
      try {
        const r = await this.clients[name].generate(params);
        if (!r?.text?.trim() || r.simulated || /simulation/i.test(r.provider || '')) throw new Error('No live response');
        if (Number(r.costUsd || 0) > 0) throw new Error('Unexpected nonzero cost');
        return { text: r.text, tokensUsed: Number(r.tokensUsed) || 0, provider: name, modelUsed: r.modelUsed || null };
      } catch (err) { failures.push({ provider: name, error: redact(err.message) }); }
    }
    if (!failures.length) throw new ProviderPausedError('NOT_CONFIGURED', 'None of the routed providers is configured: ' + providers.join(', '));
    const quota = failures.every(f => QUOTA.test(f.error));
    const err = new ProviderPausedError(quota ? 'QUOTA_EXHAUSTED' : 'PROVIDERS_UNAVAILABLE',
      (quota ? 'Free quota exhausted' : 'Free providers unavailable') + ': ' + failures.map(f => f.provider + ' (' + f.error + ')').join('; '),
      quota ? this.quotaPauseMs : this.outagePauseMs);
    err.details.failures = failures;
    throw err;
  }
}
