import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { ExecutionStatus } from '../contracts.js';

export const VIEWPORTS = Object.freeze({
  MOBILE: { name: 'mobile', width: 375, height: 812, deviceScaleFactor: 2, mobile: true },
  DESKTOP: { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }
});

/**
 * Finds an installed Chromium / Google Chrome executable on the host.
 */
export function findChromeBinary() {
  const envBin = process.env.QUALITY_CHROME_BIN || process.env.CHROME_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;

  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    const res = spawnSync('which', [cmd], { encoding: 'utf8', timeout: 2000 });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  return null;
}

/**
 * Strict loopback guard preventing SSRF in headless browser verification.
 */
export function assertLoopbackUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Forbidden protocol "${parsed.protocol}" in browser verification`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopback) {
    throw new Error(`SSRF Guard: BrowserVerifier only allows loopback targets, got "${host}"`);
  }
  return parsed.toString();
}

function httpGetJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('CDP HTTP timeout')); });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
  }

  async connect(timeoutMs = 5000) {
    if (typeof WebSocket !== 'function') {
      throw new Error('Global WebSocket unavailable (requires Node.js >= 22)');
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch (_) {}
        reject(new Error('CDP WebSocket connection timeout'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message || 'failed'}`));
      });
      ws.addEventListener('message', (evt) => {
        let msg;
        try { msg = JSON.parse(String(evt.data)); } catch (_) { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: resP, reject: rejP, timer: t } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(t);
          if (msg.error) rejP(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resP(msg.result);
        } else if (msg.method && this.eventHandlers.has(msg.method)) {
          for (const fn of this.eventHandlers.get(msg.method)) {
            try { fn(msg.params || {}); } catch (_) {}
          }
        }
      });
    });
  }

  on(method, handler) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(handler);
  }

  send(method, params = {}, timeoutMs = 8000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('CDP client closed'));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch (_) {}
  }
}

/**
 * BrowserVerifier
 * Launches an isolated headless Chrome instance via Chrome DevTools Protocol (CDP)
 * with zero external dependencies, verifying:
 * - Page load, JS console errors, uncaught page exceptions
 * - Mobile (375x812) & Desktop (1280x800) responsiveness and horizontal overflow
 * - Viewport meta tag presence & basic accessibility checks
 * - Functional DOM/text/interaction assertions
 */
export class BrowserVerifier {
  constructor(options = {}) {
    // Host browsers are disabled in Synapse; use the platform isolated browser adapter.
    this.chromeBinary = null;
    this.freeTierGuard = options.freeTierGuard || null;
    this.timeoutMs = options.timeoutMs || 15000;
  }

  isAvailable() {
    return Boolean(this.chromeBinary && typeof WebSocket === 'function');
  }

  async verify({ targetUrl, assertions = [], checkMobile = true, checkDesktop = true }) {
    const safeUrl = assertLoopbackUrl(targetUrl);

    if (this.freeTierGuard) {
      this.freeTierGuard.consume('local-chrome-headless', { requests: 1 });
    }

    if (!this.isAvailable()) {
      return {
        status: ExecutionStatus.INCONCLUSIVE,
        browserAvailable: false,
        reason: 'Headless Chrome/Chromium binary or WebSocket runtime is unavailable.',
        executedAssertions: 0,
        passedAssertions: 0,
        failedAssertions: 0,
        viewports: [],
        consoleErrors: [],
        pageExceptions: [],
        assertionResults: []
      };
    }

    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-qa-chrome-'));
    const debugPort = 42000 + Math.floor(Math.random() * 15000);
    const chromeArgs = [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      'about:blank'
    ];

    const proc = spawn(this.chromeBinary, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    let cdp = null;
    const startTime = Date.now();

    try {
      // Wait for CDP endpoint
      let targetWsUrl = null;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          const list = await httpGetJson(`http://127.0.0.1:${debugPort}/json/list`, 1000);
          const page = Array.isArray(list) ? list.find(t => t.type === 'page' && t.webSocketDebuggerUrl) : null;
          if (page) {
            targetWsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch (_) {}
        await new Promise(r => setTimeout(r, 120));
      }
      if (!targetWsUrl) {
        throw new Error('Timed out waiting for headless Chrome DevTools endpoint');
      }

      cdp = new CDPClient(targetWsUrl);
      await cdp.connect();

      const consoleErrors = [];
      const pageExceptions = [];
      let loadResolver = null;

      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Network.enable');

      // Block external network requests (only allow loopback target origin and data/blob URLs)
      const targetOrigin = new URL(safeUrl).origin;
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }).catch(() => {});
      cdp.on('Fetch.requestPaused', (params) => {
        const reqUrl = params.request?.url || '';
        const allowed = reqUrl.startsWith(targetOrigin) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank';
        if (allowed) {
          cdp.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
        } else {
          cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        }
      });

      cdp.on('Runtime.exceptionThrown', (params) => {
        const desc = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Uncaught exception';
        pageExceptions.push(String(desc).slice(0, 400));
      });
      cdp.on('Runtime.consoleAPICalled', (params) => {
        if (params.type === 'error') {
          const text = (params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
          if (text.trim()) consoleErrors.push(text.slice(0, 400));
        }
      });
      cdp.on('Page.loadEventFired', () => {
        if (loadResolver) { loadResolver(); loadResolver = null; }
      });

      const viewportsToTest = [];
      if (checkMobile) viewportsToTest.push(VIEWPORTS.MOBILE);
      if (checkDesktop) viewportsToTest.push(VIEWPORTS.DESKTOP);

      const viewportResults = [];
      let assertionResults = [];

      for (const vp of viewportsToTest) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: vp.deviceScaleFactor,
          mobile: vp.mobile
        });

        const loaded = new Promise(res => {
          loadResolver = res;
          setTimeout(res, 5000);
        });
        await cdp.send('Page.navigate', { url: safeUrl });
        await loaded;
        await new Promise(r => setTimeout(r, 200));

        const evalRes = await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const doc = document.documentElement;
            const metaVp = document.querySelector('meta[name="viewport"]');
            const imgsMissingAlt = Array.from(document.querySelectorAll('img')).filter(img => !img.hasAttribute('alt')).length;
            const h1Count = document.querySelectorAll('h1').length;
            const effectiveWidth = Math.min(window.innerWidth || ${vp.width}, ${vp.width});
            const scrollWidth = doc ? doc.scrollWidth : 0;
            return {
              title: document.title || '',
              innerWidth: window.innerWidth,
              targetWidth: ${vp.width},
              scrollWidth,
              overflowPx: Math.max(0, scrollWidth - effectiveWidth),
              hasViewportMeta: Boolean(metaVp && /width=device-width/i.test(metaVp.content || '')),
              bodyTextLen: (document.body?.innerText || '').trim().length,
              imgsMissingAlt,
              h1Count
            };
          })()`,
          returnByValue: true
        });
        const metrics = evalRes?.result?.value || {};
        const passed = metrics.overflowPx <= 2 && (!vp.mobile || metrics.hasViewportMeta);
        viewportResults.push({
          viewport: vp.name,
          width: vp.width,
          height: vp.height,
          ...metrics,
          passed,
          issues: [
            ...(metrics.overflowPx > 2 ? [`Horizontal overflow detected: ${metrics.overflowPx}px (scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth})`] : []),
            ...(vp.mobile && !metrics.hasViewportMeta ? ['Missing <meta name="viewport" content="width=device-width, initial-scale=1">'] : [])
          ]
        });

        // Run functional assertions on desktop viewport (or mobile if desktop disabled)
        if (vp.name === 'desktop' || (!checkDesktop && vp.name === 'mobile')) {
          for (const asrt of assertions) {
            const r = await this._runAssertion(cdp, asrt);
            assertionResults.push(r);
          }
        }
      }

      const totalViewportChecks = viewportResults.length;
      const failedViewports = viewportResults.filter(v => !v.passed).length;
      const failedAssertions = assertionResults.filter(a => !a.passed).length;
      const totalChecks = totalViewportChecks + assertionResults.length;
      const passedChecks = (totalViewportChecks - failedViewports) + (assertionResults.length - failedAssertions);

      const overallPassed = totalChecks > 0 && failedViewports === 0 && failedAssertions === 0 && pageExceptions.length === 0;

      return {
        status: totalChecks === 0 ? ExecutionStatus.NO_TESTS_EXECUTED : (overallPassed ? ExecutionStatus.PASSED : ExecutionStatus.FAILED),
        browserAvailable: true,
        browserBinary: path.basename(this.chromeBinary),
        targetUrl: safeUrl,
        executedAssertions: totalChecks,
        passedAssertions: passedChecks,
        failedAssertions: failedViewports + failedAssertions + (pageExceptions.length > 0 ? 1 : 0),
        viewports: viewportResults,
        assertionResults,
        consoleErrors,
        pageExceptions,
        durationMs: Date.now() - startTime
      };
    } catch (err) {
      return {
        status: ExecutionStatus.FAILED,
        browserAvailable: true,
        targetUrl: safeUrl,
        error: err.message,
        executedAssertions: 0,
        passedAssertions: 0,
        failedAssertions: 1,
        viewports: [],
        assertionResults: [],
        consoleErrors: [],
        pageExceptions: [err.message],
        durationMs: Date.now() - startTime
      };
    } finally {
      try { cdp?.close(); } catch (_) {}
      try { proc.kill('SIGKILL'); } catch (_) {}
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  async _runAssertion(cdp, asrt) {
    const label = asrt.label || asrt.type || asrt.selector || 'assertion';
    try {
      const sel = JSON.stringify(asrt.selector || 'body');
      const expected = JSON.stringify(asrt.expected ?? '');
      let expr = 'false';

      if (asrt.type === 'exists') {
        expr = `Boolean(document.querySelector(${sel}))`;
      } else if (asrt.type === 'textContains') {
        expr = `((document.querySelector(${sel})?.innerText || document.body?.innerText || '').toLowerCase().includes(${expected}.toLowerCase()))`;
      } else if (asrt.type === 'click') {
        expr = `(() => { const el = document.querySelector(${sel}); if (!el) return false; el.click(); return true; })()`;
      } else if (asrt.type === 'type') {
        expr = `(() => { const el = document.querySelector(${sel}); if (!el) return false; el.value = ${expected}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
      } else if (asrt.type === 'visible') {
        expr = `(() => { const el = document.querySelector(${sel}); if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; })()`;
      } else {
        expr = `Boolean(document.querySelector(${sel}))`;
      }

      const out = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
      const ok = Boolean(out?.result?.value);
      return { label, type: asrt.type || 'exists', selector: asrt.selector || 'body', passed: ok, error: ok ? null : `Assertion failed for ${label}` };
    } catch (err) {
      return { label, type: asrt.type || 'exists', selector: asrt.selector || 'body', passed: false, error: err.message };
    }
  }
}
