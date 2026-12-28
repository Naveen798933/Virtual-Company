import {
  DefectCategory,
  DeveloperRoles,
  ExecutionStatus,
  Severity,
  createBugReport,
  isBlockingSeverity,
  redactSecret
} from '../contracts.js';

const SECRET_RULES = [
  { name: 'OpenRouter API Key', regex: /\b(sk-or-v1-[a-fA-F0-9]{40,})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'Cloudflare API Token', regex: /\b(cfut_[A-Za-z0-9_-]{25,})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'AWS Access Key ID', regex: /\b(AKIA[0-9A-Z]{16})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'GitHub Personal Access Token', regex: /\b(gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'Google API Key', regex: /\b(AIza[0-9A-Za-z\-_]{35})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'Stripe Live Secret Key', regex: /\b(sk_live_[0-9A-Za-z]{16,})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'Slack Token', regex: /\b(xox[baprs]-[0-9A-Za-z-]{16,})\b/g, severity: Severity.CRITICAL, cwe: 'CWE-798' },
  { name: 'Private Key Material', regex: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----)/g, severity: Severity.CRITICAL, cwe: 'CWE-321' },
  { name: 'Hardcoded Secret / Password Literal', regex: /\b(?:api[_-]?key|secret|password|jwt[_-]?secret|client[_-]?secret)\s*[:=]\s*['"`]([^'"`\s]{10,})['"`]/gi, severity: Severity.HIGH, cwe: 'CWE-798' }
];

const PLACEHOLDER_SECRET_RE = /^(your[_-]|replace[_-]|example|placeholder|test[_-]secret|changeme|dummy|<|\$\{)/i;

/**
 * SecurityAuditorAgent (Independent Agent #3)
 * Scans project artifacts for XSS, authentication vulnerabilities, exposed secrets,
 * command/SQL injection, path traversal, SSRF, and insecure container/runtime configs.
 * All discovered secret values are automatically redacted in bug reports.
 */
export class SecurityAuditorAgent {
  constructor(options = {}) {
    this.role = 'SECURITY_AUDITOR';
    this.name = options.name || 'Valerie Vance (Security Auditor)';
    this.freeTierGuard = options.freeTierGuard || null;
  }

  async audit(assignment) {
    const startTime = Date.now();
    const bugs = [];
    const artifacts = assignment.artifacts || [];

    if (this.freeTierGuard) {
      try {
        this.freeTierGuard.consume('local-static-analysis', { requests: 1 });
      } catch (err) {
        return {
          agent: this.role,
          name: this.name,
          status: ExecutionStatus.QUOTA_EXHAUSTED,
          passed: false,
          bugs: [],
          summary: err.message,
          durationMs: Date.now() - startTime
        };
      }
    }

    for (const art of artifacts) {
      const lowerPath = art.path.toLowerCase();
      const lines = art.content.split(/\r?\n/);

      // 1. Committed secret files (.env, private keys)
      if (/(^|\/)\.env(\.(?!example$|sample$|template$).+)?$/i.test(art.path) || /\.(pem|key|pfx|p12)$/i.test(art.path)) {
        bugs.push(createBugReport({
          sourceAgent: this.role,
          category: DefectCategory.EXPOSED_SECRET,
          severity: Severity.CRITICAL,
          title: `Sensitive file included in artifacts: ${art.path}`,
          description: `File "${art.path}" may contain live credentials or private keys and must not be packaged or committed.`,
          filePath: art.path,
          recommendation: 'Remove sensitive files from artifacts, rotate any exposed credentials, and use .env.example placeholders.',
          responsibleAgent: DeveloperRoles.DEVOPS,
          cwe: 'CWE-538',
          owasp: 'A05:2021-Security Misconfiguration'
        }));
      }

      // Skip test fixtures for non-secret heuristics? No, still scan secrets everywhere!
      const isTestFile = /(^|\/)(tests?|__tests__|spec)\//i.test(art.path) || /\.(test|spec)\.[cm]?js$/i.test(art.path);

      // 2. Exposed secrets scan (always redacted!)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;
        for (const rule of SECRET_RULES) {
          rule.regex.lastIndex = 0;
          let m;
          while ((m = rule.regex.exec(line)) !== null) {
            const secretVal = m[1] || m[0];
            if (rule.name.startsWith('Hardcoded Secret') && (PLACEHOLDER_SECRET_RE.test(secretVal) || /process\.env/i.test(line))) {
              continue;
            }
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.EXPOSED_SECRET,
              severity: rule.severity,
              title: `${rule.name} exposed in ${art.path}`,
              description: `Detected potential ${rule.name} at line ${lineNum}. Value redacted for safety.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: `Redacted match: ${redactSecret(secretVal)}`,
              recommendation: 'Move secret into environment variables / secret manager and rotate immediately.',
              cwe: rule.cwe,
              owasp: 'A02:2021-Cryptographic Failures'
            }));
          }
        }
      }

      if (isTestFile) continue;

      // 3. Code & HTML security scans
      const isCode = /\.(m?js|cjs|ts|jsx|tsx)$/.test(lowerPath);
      const isHtml = lowerPath.endsWith('.html');
      const isDockerfile = lowerPath.endsWith('dockerfile');

      if (isCode || isHtml) {
        lines.forEach((line, idx) => {
          const lineNum = idx + 1;
          if (/^\s*\/\//.test(line)) return;

          // XSS detections
          if (/\.innerHTML\s*=/.test(line) && !/escapeHtml|sanitize|DOMPurify/i.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.XSS,
              severity: Severity.HIGH,
              title: 'Potential DOM XSS via innerHTML assignment',
              description: `${art.path}:${lineNum} assigns directly to innerHTML without evident HTML escaping/sanitization.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Use textContent, createElement, or sanitize/escape all dynamic HTML values.',
              responsibleAgent: DeveloperRoles.FRONTEND,
              cwe: 'CWE-79',
              owasp: 'A03:2021-Injection'
            }));
          }
          if (/\b(?:outerHTML\s*=|document\.write\s*\(|insertAdjacentHTML\s*\()/.test(line) && !/escapeHtml|DOMPurify/i.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.XSS,
              severity: Severity.HIGH,
              title: 'Potential XSS sink detected',
              description: `${art.path}:${lineNum} uses an unsafe DOM HTML sink.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Avoid document.write/outerHTML/insertAdjacentHTML with untrusted data.',
              responsibleAgent: DeveloperRoles.FRONTEND,
              cwe: 'CWE-79',
              owasp: 'A03:2021-Injection'
            }));
          }
          if (/href\s*=\s*['"]?\s*javascript:/i.test(line) || /dangerouslySetInnerHTML/.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.XSS,
              severity: Severity.HIGH,
              title: 'Unsafe HTML/URL XSS pattern',
              description: `${art.path}:${lineNum} contains javascript: URI or dangerouslySetInnerHTML.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Validate URL protocols (http/https only) and avoid raw HTML injection.',
              responsibleAgent: DeveloperRoles.FRONTEND,
              cwe: 'CWE-79',
              owasp: 'A03:2021-Injection'
            }));
          }

          // Code execution / injection
          if (/\beval\s*\(|new\s+Function\s*\(/.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.INJECTION,
              severity: Severity.CRITICAL,
              title: 'Arbitrary code execution via eval/Function',
              description: `${art.path}:${lineNum} executes dynamic code using eval() or new Function().`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Eliminate eval()/new Function(); use safe JSON parsing or explicit dispatch maps.',
              cwe: 'CWE-95',
              owasp: 'A03:2021-Injection'
            }));
          }
          if (/\b(?:query|execute|prepare)\s*\(\s*`[^`]*\$\{/.test(line) || /\bSELECT\b.+\+\s*(?:req\.|params\.|query\.|body\.)/i.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.INJECTION,
              severity: Severity.CRITICAL,
              title: 'Potential SQL injection via string interpolation',
              description: `${art.path}:${lineNum} interpolates dynamic input directly into a SQL statement.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Use parameterized queries (? or $1 placeholders) instead of string interpolation.',
              responsibleAgent: DeveloperRoles.DATABASE,
              cwe: 'CWE-89',
              owasp: 'A03:2021-Injection'
            }));
          }
          if (/\bexec(?:Sync)?\s*\(\s*`[^`]*\$\{/.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.INJECTION,
              severity: Severity.CRITICAL,
              title: 'Potential command injection via exec template string',
              description: `${art.path}:${lineNum} passes an interpolated string to child_process.exec().`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Use spawn/execFile with an explicit argument array and strict input validation.',
              cwe: 'CWE-78',
              owasp: 'A03:2021-Injection'
            }));
          }

          // Authentication vulnerabilities
          if (/alg\s*['"]?\s*[:=]\s*['"]none['"]/i.test(line) || /verify\s*:\s*false/i.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.AUTH_VULNERABILITY,
              severity: Severity.CRITICAL,
              title: 'Disabled JWT signature verification',
              description: `${art.path}:${lineNum} allows JWT "none" algorithm or disables verification.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Pin allowed signing algorithms (e.g., HS256/RS256) and always verify signatures.',
              responsibleAgent: DeveloperRoles.AUTH,
              cwe: 'CWE-347',
              owasp: 'A07:2021-Identification and Authentication Failures'
            }));
          }
          if (/password\s*===?\s*(?:req\.body|body|user)\.password|storedPassword\s*===?\s*/i.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.AUTH_VULNERABILITY,
              severity: Severity.CRITICAL,
              title: 'Plaintext password comparison detected',
              description: `${art.path}:${lineNum} appears to compare passwords in plaintext.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Hash passwords with scrypt/argon2/bcrypt and compare with crypto.timingSafeEqual.',
              responsibleAgent: DeveloperRoles.AUTH,
              cwe: 'CWE-256',
              owasp: 'A07:2021-Identification and Authentication Failures'
            }));
          }
          if (/jwt\.decode\s*\(/.test(line) && !/jwt\.verify\s*\(/.test(art.content)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.AUTH_VULNERABILITY,
              severity: Severity.HIGH,
              title: 'JWT decoded without signature verification',
              description: `${art.path}:${lineNum} calls jwt.decode() without jwt.verify() present in the file.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Always verify JWT signatures, issuer, audience, and expiration before trusting claims.',
              responsibleAgent: DeveloperRoles.AUTH,
              cwe: 'CWE-347',
              owasp: 'A07:2021-Identification and Authentication Failures'
            }));
          }
          if (/rejectUnauthorized\s*:\s*false/.test(line)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.INSECURE_CONFIG,
              severity: Severity.HIGH,
              title: 'TLS certificate verification disabled',
              description: `${art.path}:${lineNum} disables TLS verification (rejectUnauthorized: false).`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Enable strict TLS certificate verification (rejectUnauthorized: true).',
              responsibleAgent: DeveloperRoles.DEVOPS,
              cwe: 'CWE-295',
              owasp: 'A02:2021-Cryptographic Failures'
            }));
          }
          if (/path\.(?:join|resolve)\s*\([^)]*(?:req\.query|req\.params|req\.body)/.test(line) && !/startsWith|realpath|normalize/.test(art.content)) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.PATH_TRAVERSAL,
              severity: Severity.HIGH,
              title: 'Potential path traversal with unvalidated request input',
              description: `${art.path}:${lineNum} joins request input into a filesystem path without apparent boundary check.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: 'Validate normalized realpath stays inside an allowed base directory.',
              cwe: 'CWE-22',
              owasp: 'A01:2021-Broken Access Control'
            }));
          }
        });

        // Cross-line CORS wildcard + credentials check
        if (/Access-Control-Allow-Origin['"`]\s*,\s*['"`]\*['"`]/i.test(art.content) &&
            /Access-Control-Allow-Credentials['"`]\s*,\s*['"`]true['"`]/i.test(art.content)) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.AUTH_VULNERABILITY,
            severity: Severity.HIGH,
            title: 'Insecure CORS: wildcard origin with credentials',
            description: `${art.path} sets Access-Control-Allow-Origin: * alongside Access-Control-Allow-Credentials: true.`,
            filePath: art.path,
            recommendation: 'Restrict Access-Control-Allow-Origin to an explicit allowlist when credentials are enabled.',
            responsibleAgent: DeveloperRoles.AUTH,
            cwe: 'CWE-942',
            owasp: 'A05:2021-Security Misconfiguration'
          }));
        }
      }

      // 4. Dockerfile checks
      if (isDockerfile) {
        if (!/^\s*USER\s+(?!root\b|0\b)\S+/im.test(art.content)) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.INSECURE_CONFIG,
            severity: Severity.MEDIUM,
            title: 'Dockerfile lacks non-root USER instruction',
            description: `${art.path} does not drop privileges to a non-root user.`,
            filePath: art.path,
            recommendation: 'Add a non-root USER instruction (e.g., USER node or USER appuser).',
            responsibleAgent: DeveloperRoles.DEVOPS,
            cwe: 'CWE-250'
          }));
        }
      }
    }

    const blockingCount = bugs.filter(b => isBlockingSeverity(b.severity)).length;
    const riskScore = Math.min(100, bugs.reduce((acc, b) => {
      if (b.severity === Severity.CRITICAL) return acc + 35;
      if (b.severity === Severity.HIGH) return acc + 20;
      if (b.severity === Severity.MEDIUM) return acc + 8;
      return acc + 2;
    }, 0));

    return {
      agent: this.role,
      name: this.name,
      status: blockingCount > 0 ? ExecutionStatus.FAILED : ExecutionStatus.PASSED,
      passed: blockingCount === 0,
      filesScanned: artifacts.length,
      riskScore,
      bugs,
      summary: blockingCount > 0
        ? `Security audit FAILED: ${blockingCount} blocking vulnerability/secret finding(s) (risk score ${riskScore}/100).`
        : `Security audit PASSED: 0 blocking issues across ${artifacts.length} file(s) (risk score ${riskScore}/100).`,
      durationMs: Date.now() - startTime
    };
  }
}
