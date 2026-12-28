import { CloudflareFreeClient, PollinationsFreeClient, OllamaLocalClient, extraFreeProviders } from './additionalFreeProviders.js';
import { GeminiClient } from './geminiClient.js';
import { telemetry } from '../observability/telemetry.js';

const OPENROUTER_ROLES = new Set(['PM', 'BA', 'BACKEND', 'FRONTEND', 'DESIGNER', 'CODE_REVIEWER', 'QA']);
const OPENROUTER_MODEL = 'openrouter/free';
const DEEPSEEK_PM_MODEL = 'deepseek/deepseek-v4-flash-0731:free';

// No configurable model IDs or paid fallback arrays: the request must stay free.
export class OpenRouterFreeClient {
  constructor({ apiKey = process.env.OPENROUTER_API_KEY, fetchImpl = globalThis.fetch } = {}) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timestamps = [];
    this.cooldownUntil = 0;
  }

  async generate(params) {
    const isPM = String(params.role || '').toUpperCase() === 'PM';
    if (!isPM) return this._generate(params, OPENROUTER_MODEL);
    try {
      return await this._generate(params, DEEPSEEK_PM_MODEL);
    } catch (err) {
      // A shared quota or invalid credential cannot be fixed by changing models.
      if (/quota|HTTP (?:401|402|403|429)|not configured|nonzero cost/i.test(err.message)) throw err;
      const result = await this._generate(params, OPENROUTER_MODEL);
      return { ...result, fallbackTriggered: true };
    }
  }

  async _generate({ systemPrompt, userMessage, temperature = 0.7, timeoutMs = 30000, maxOutputTokens = 8192, responseMimeType, responseJsonSchema }, model) {
    if (![OPENROUTER_MODEL, DEEPSEEK_PM_MODEL].includes(model)) throw new Error('Unapproved OpenRouter model');
    if (!this.apiKey) throw new Error('OpenRouter is not configured');
    const start = Date.now();
    this.timestamps = this.timestamps.filter(t => t > start - 86400000);
    if (start < this.cooldownUntil || this.timestamps.length >= 50 || this.timestamps.filter(t => t > start - 60000).length >= 20) {
      throw new Error('OpenRouter free quota temporarily unavailable');
    }
    this.timestamps.push(start); // Failed calls also consume free quota.
    const body = {
      model,
      messages: [{ role: 'system', content: systemPrompt || '' }, { role: 'user', content: userMessage || '' }],
      temperature,
      max_tokens: maxOutputTokens,
      ...(responseJsonSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'project_response', schema: responseJsonSchema } } }
        : responseMimeType === 'application/json' ? { response_format: { type: 'json_object' } } : {}),
      provider: { require_parameters: true, max_price: { prompt: 0, completion: 0 } }
    };
    let res;
    try {
      res = await this.fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + this.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
      });
    } catch { throw new Error('OpenRouter network request failed'); }
    if (!res.ok) {
      if (res.status === 429) this.cooldownUntil = Date.now() + 60000;
      throw new Error('OpenRouter HTTP ' + res.status);
    }
    const data = await res.json();
    const choice = data.choices?.[0];
    const text = choice?.message?.content;
    if (typeof text !== 'string' || !text.trim() || choice.finish_reason !== 'stop') throw new Error('OpenRouter incomplete response');
    if (responseMimeType === 'application/json' || responseJsonSchema) JSON.parse(text);
    if (Number(data.usage?.cost || 0) > 0) throw new Error('OpenRouter returned unexpected nonzero cost');
    const promptTokens = data.usage?.prompt_tokens || 0;
    const completionTokens = data.usage?.completion_tokens || 0;
    const tokensUsed = data.usage?.total_tokens || promptTokens + completionTokens;
    const modelUsed = data.model || model;
    const durationMs = Date.now() - start;
    telemetry.recordLlmGeneration({ model: modelUsed, provider: 'openrouter', promptTokens, completionTokens, totalTokens: tokensUsed, durationSeconds: durationMs / 1000 });
    return { text, tokensUsed, promptTokens, completionTokens, modelUsed, provider: 'openrouter', costUsd: 0, simulated: false, durationMs };
  }
}

export class FreeRoleRouter {
  constructor({ gemini, openrouter, cloudflare, pollinations, ollama, simulationMode } = {}) {
    this.gemini = gemini || new GeminiClient();
    this.openrouter = openrouter || new OpenRouterFreeClient();
    this.cloudflare = cloudflare || new CloudflareFreeClient();
    this.pollinations = pollinations || new PollinationsFreeClient();
    this.ollama = ollama || new OllamaLocalClient();
    this.simulationMode = simulationMode ?? (process.env.SIMULATION_MODE === 'true' || (!this.openrouter.apiKey && this.gemini.simulationMode && !extraFreeProviders.some(p=>this[p].apiKey)));
    this.model = 'role-routed-gemini-openrouter';
  }

  getRoutingStatus() {
    return { mode: this.simulationMode ? 'SIMULATION' : 'LIVE', openrouter: { configured: Boolean(this.openrouter.apiKey), model: OPENROUTER_MODEL, roleModels: { PM: DEEPSEEK_PM_MODEL }, preferredRoles: [...OPENROUTER_ROLES] }, gemini: { configured: Boolean(this.gemini.apiKey), model: this.gemini.model, preferredRoles: ['ARCHITECT', 'DEVOPS'] }, ...Object.fromEntries(extraFreeProviders.map(p=>[p,{configured:Boolean(this[p].apiKey),model:this[p].model||null}])) };
  }

  async generate(params) {
    if (this.simulationMode) return new GeminiClient({ simulationMode: true }).generate(params);
    const role = String(params.role || '').toUpperCase();
    const order = OPENROUTER_ROLES.has(role) ? ['openrouter', ...extraFreeProviders, 'gemini'] : ['gemini', ...extraFreeProviders, 'openrouter'];
    const errors = [];
    for (const provider of order) {
      const client = this[provider];
      if (!client.apiKey || client.simulationMode) continue;
      try {
        const result = await client.generate(params);
        if (result.simulated || /simulation/i.test(result.provider || '') || !result.text?.trim()) throw new Error('No live response');
        return { ...result, providerKey: provider, fallbackTriggered: Boolean(result.fallbackTriggered || provider !== order[0]) };
      } catch {
        errors.push(provider);
      }
    }
    throw new Error('Live AI providers unavailable: ' + (errors.join(', ') || 'none configured'));
  }
}

