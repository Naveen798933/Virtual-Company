/**
 * FreeTierGuard
 * Enforces strictly free-tier service usage and pauses execution cleanly
 * whenever any configured quota (requests/min, requests/day, tokens/day, runtime) is exhausted.
 */

export const DEFAULT_FREE_TIER_ALLOWLIST = Object.freeze([
  'local-static-analysis',
  'local-docker-sandbox',
  'local-chrome-headless',
  'local-ollama',
  'gemini-free-tier',
  'github-actions-free',
  'render-free',
  'supabase-free'
]);

export const DEFAULT_QUOTAS = Object.freeze({
  'local-static-analysis': { maxPerMinute: 120, maxPerDay: 50000, maxTokensPerDay: 0, tier: 'FREE_LOCAL' },
  'local-docker-sandbox': { maxPerMinute: 30, maxPerDay: 2000, maxTokensPerDay: 0, tier: 'FREE_LOCAL' },
  'local-chrome-headless': { maxPerMinute: 20, maxPerDay: 500, maxTokensPerDay: 0, tier: 'FREE_LOCAL' },
  'local-ollama': { maxPerMinute: 30, maxPerDay: 5000, maxTokensPerDay: 2000000, tier: 'FREE_LOCAL' },
  'gemini-free-tier': { maxPerMinute: 14, maxPerDay: 1500, maxTokensPerDay: 500000, tier: 'FREE_CLOUD' },
  'github-actions-free': { maxPerMinute: 10, maxPerDay: 100, maxTokensPerDay: 0, tier: 'FREE_CLOUD' },
  'render-free': { maxPerMinute: 10, maxPerDay: 50, maxTokensPerDay: 0, tier: 'FREE_CLOUD' },
  'supabase-free': { maxPerMinute: 60, maxPerDay: 5000, maxTokensPerDay: 0, tier: 'FREE_CLOUD' }
});

export class PaidServiceBlockedError extends Error {
  constructor(service, reason = 'Paid services are prohibited by free-tier policy') {
    super(`[FreeTierGuard] Blocked non-free-tier service "${service}": ${reason}`);
    this.name = 'PaidServiceBlockedError';
    this.code = 'PAID_SERVICE_BLOCKED';
    this.service = service;
  }
}

export class QuotaExhaustedError extends Error {
  constructor(service, detail) {
    super(`[FreeTierGuard] Quota exhausted for "${service}" (${detail}). Execution PAUSED until quota resets.`);
    this.name = 'QuotaExhaustedError';
    this.code = 'QUOTA_EXHAUSTED';
    this.service = service;
    this.detail = detail;
    this.paused = true;
  }
}

export class FreeTierGuard {
  /**
   * @param {Object} [options]
   * @param {string[]} [options.allowedServices]
   * @param {Object} [options.quotas] Map of service -> { maxPerMinute, maxPerDay, maxTokensPerDay }
   * @param {Function} [options.nowFn] Injectable clock for deterministic testing
   */
  constructor(options = {}) {
    this.allowlist = new Set(options.allowedServices || DEFAULT_FREE_TIER_ALLOWLIST);
    this.quotas = {};
    for (const [k, v] of Object.entries(DEFAULT_QUOTAS)) {
      this.quotas[k] = { ...v };
    }
    if (options.quotas) {
      for (const [k, v] of Object.entries(options.quotas)) {
        this.quotas[k] = { ...(this.quotas[k] || { tier: 'FREE_CUSTOM' }), ...v };
      }
    }
    this.nowFn = options.nowFn || (() => Date.now());
    this.usage = new Map(); // service -> { dayKey, dayCount, tokensToday, minuteTimestamps: [] }
    this.paused = false;
    this.pauseReason = null;
    this.pausedAt = null;
    this.pausedService = null;
  }

  _getDayKey(ts) {
    return new Date(ts).toISOString().slice(0, 10);
  }

  _getBucket(service, now) {
    const dayKey = this._getDayKey(now);
    let bucket = this.usage.get(service);
    if (!bucket) {
      bucket = { dayKey, dayCount: 0, tokensToday: 0, minuteTimestamps: [] };
      this.usage.set(service, bucket);
    }
    if (bucket.dayKey !== dayKey) {
      bucket.dayKey = dayKey;
      bucket.dayCount = 0;
      bucket.tokensToday = 0;
    }
    bucket.minuteTimestamps = bucket.minuteTimestamps.filter(t => now - t < 60000);
    return bucket;
  }

  assertAllowed(service) {
    if (!service || !this.allowlist.has(service)) {
      throw new PaidServiceBlockedError(service || 'unknown');
    }
  }

  /**
   * Reserves quota units for a free-tier service. Throws QuotaExhaustedError & enters PAUSED state when exhausted.
   */
  consume(service, { requests = 1, tokens = 0 } = {}) {
    this.assertAllowed(service);

    if (this.paused) {
      throw new QuotaExhaustedError(this.pausedService || service, this.pauseReason || 'Department is paused due to quota exhaustion');
    }

    const now = this.nowFn();
    const limit = this.quotas[service] || { maxPerMinute: 60, maxPerDay: 1000, maxTokensPerDay: 0 };
    const bucket = this._getBucket(service, now);

    if (limit.maxPerMinute > 0 && bucket.minuteTimestamps.length + requests > limit.maxPerMinute) {
      return this._triggerPause(service, `per-minute limit reached (${bucket.minuteTimestamps.length}/${limit.maxPerMinute})`);
    }
    if (limit.maxPerDay > 0 && bucket.dayCount + requests > limit.maxPerDay) {
      return this._triggerPause(service, `daily request limit reached (${bucket.dayCount}/${limit.maxPerDay})`);
    }
    if (limit.maxTokensPerDay > 0 && tokens > 0 && bucket.tokensToday + tokens > limit.maxTokensPerDay) {
      return this._triggerPause(service, `daily token limit reached (${bucket.tokensToday + tokens}/${limit.maxTokensPerDay})`);
    }

    for (let i = 0; i < requests; i++) bucket.minuteTimestamps.push(now);
    bucket.dayCount += requests;
    bucket.tokensToday += tokens;

    return {
      allowed: true,
      service,
      remainingMinute: limit.maxPerMinute > 0 ? Math.max(0, limit.maxPerMinute - bucket.minuteTimestamps.length) : null,
      remainingDay: limit.maxPerDay > 0 ? Math.max(0, limit.maxPerDay - bucket.dayCount) : null,
      remainingTokens: limit.maxTokensPerDay > 0 ? Math.max(0, limit.maxTokensPerDay - bucket.tokensToday) : null
    };
  }

  _triggerPause(service, detail) {
    this.paused = true;
    this.pausedService = service;
    this.pauseReason = detail;
    this.pausedAt = new Date(this.nowFn()).toISOString();
    throw new QuotaExhaustedError(service, detail);
  }

  resume({ resetUsage = false } = {}) {
    this.paused = false;
    this.pauseReason = null;
    this.pausedAt = null;
    this.pausedService = null;
    if (resetUsage) this.usage.clear();
  }

  /**
   * Executes an async operation only if free-tier policy & quota permit it.
   */
  async execute(service, cost, fn) {
    this.consume(service, cost);
    try {
      return await fn();
    } catch (err) {
      // Detect HTTP 429 / upstream quota exhaustion automatically and pause
      const msg = String(err?.message || '');
      if (err?.statusCode === 429 || err?.status === 429 || /\b429\b|quota|rate.?limit|resource_exhausted/i.test(msg)) {
        this._triggerPause(service, `upstream rate-limit/quota response: ${msg.slice(0, 160)}`);
      }
      throw err;
    }
  }

  getStatus() {
    const now = this.nowFn();
    const services = {};
    for (const svc of this.allowlist) {
      const limit = this.quotas[svc] || {};
      const bucket = this._getBucket(svc, now);
      services[svc] = {
        tier: limit.tier || 'FREE',
        requestsLastMinute: bucket.minuteTimestamps.length,
        maxPerMinute: limit.maxPerMinute ?? null,
        requestsToday: bucket.dayCount,
        maxPerDay: limit.maxPerDay ?? null,
        tokensToday: bucket.tokensToday,
        maxTokensPerDay: limit.maxTokensPerDay ?? null
      };
    }
    return {
      paused: this.paused,
      pausedService: this.pausedService,
      pauseReason: this.pauseReason,
      pausedAt: this.pausedAt,
      services
    };
  }
}
