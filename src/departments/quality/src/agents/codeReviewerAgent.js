import path from 'node:path';
import { builtinModules, isBuiltin } from 'node:module';
import {
  DefectCategory,
  DeveloperRoles,
  ExecutionStatus,
  Severity,
  createBugReport,
  isBlockingSeverity
} from '../contracts.js';

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(m => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
  'node:test', 'node:sqlite', 'node:sea'
]);

/**
 * CodeReviewerAgent (Independent Agent #1)
 * Performs syntax checks (JSON.parse + real `node --check` in IsolatedSandbox),
 * missing dependency detection, broken API/route contract checks, and static code quality review.
 */
export class CodeReviewerAgent {
  constructor(options = {}) {
    this.role = 'CODE_REVIEWER';
    this.name = options.name || 'Kaito Tanaka (Code Reviewer)';
    this.sandbox = options.sandbox || null;
    this.freeTierGuard = options.freeTierGuard || null;
    this.llmAdapter = options.llmAdapter || null;
  }

  async review(assignment) {
    const startTime = Date.now();
    const bugs = [];
    const artifacts = assignment.artifacts || [];
    const fileSet = new Set(artifacts.map(a => a.path));
    let syntaxStatus = ExecutionStatus.PASSED;
    let syntaxChecksRun = 0;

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

    // 1. Parse package.json (if present) for declared dependencies
    const pkgArt = artifacts.find(a => a.path === 'package.json');
    let pkgJson = null;
    if (pkgArt) {
      try {
        pkgJson = JSON.parse(pkgArt.content);
        syntaxChecksRun++;
      } catch (err) {
        bugs.push(createBugReport({
          sourceAgent: this.role,
          category: DefectCategory.SYNTAX_ERROR,
          severity: Severity.CRITICAL,
          title: 'Invalid package.json syntax',
          description: `package.json could not be parsed: ${err.message}`,
          filePath: 'package.json',
          recommendation: 'Fix JSON syntax errors in package.json.',
          responsibleAgent: DeveloperRoles.DEVOPS
        }));
      }
    }
    const declaredDeps = new Set([
      ...Object.keys(pkgJson?.dependencies || {}),
      ...Object.keys(pkgJson?.devDependencies || {}),
      ...Object.keys(pkgJson?.optionalDependencies || {})
    ]);

    // 2. Validate all JSON files
    for (const art of artifacts) {
      if (art.path.endsWith('.json') && art.path !== 'package.json') {
        syntaxChecksRun++;
        try {
          JSON.parse(art.content);
        } catch (err) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.SYNTAX_ERROR,
            severity: Severity.HIGH,
            title: `Invalid JSON in ${art.path}`,
            description: err.message,
            filePath: art.path,
            recommendation: 'Correct malformed JSON syntax.'
          }));
        }
      }
    }

    // 3. Syntax check JS/MJS/CJS strictly inside IsolatedSandbox (`node --check`)
    const jsFiles = artifacts.filter(a => /\.(m?js|cjs)$/.test(a.path));
    if (jsFiles.length > 0 && !this.sandbox) syntaxStatus = ExecutionStatus.SANDBOX_UNAVAILABLE;
    if (jsFiles.length > 0 && this.sandbox) {
      const checkScript = `
        const { spawnSync } = require('node:child_process');
        const files = ${JSON.stringify(jsFiles.map(f => f.path))};
        const errors = [];
        for (const f of files) {
          const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
          if (r.status !== 0) {
            errors.push({ file: f, stderr: (r.stderr || r.stdout || 'SyntaxError').slice(0, 500) });
          }
        }
        process.stdout.write(JSON.stringify({ checked: files.length, errors }));
        process.exit(errors.length > 0 ? 1 : 0);
      `;
      let res;
      try {
        res = await this.sandbox.execute(artifacts, ['node', '-e', checkScript], { timeoutMs: 20000 });
      } catch (err) {
        if (err.code === 'QUOTA_EXHAUSTED') {
          return {
            agent: this.role,
            name: this.name,
            status: ExecutionStatus.QUOTA_EXHAUSTED,
            passed: false,
            bugs,
            summary: err.message,
            durationMs: Date.now() - startTime
          };
        }
        throw err;
      }

      if (res.status === ExecutionStatus.SANDBOX_UNAVAILABLE) {
        syntaxStatus = ExecutionStatus.SANDBOX_UNAVAILABLE;
      } else {
        try {
          const parsed = JSON.parse(res.stdout || '{}');
          syntaxChecksRun += parsed.checked || jsFiles.length;
          for (const e of parsed.errors || []) {
            const lineMatch = String(e.stderr || '').match(/:(\d+)/);
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.SYNTAX_ERROR,
              severity: Severity.CRITICAL,
              title: `JavaScript syntax error in ${e.file}`,
              description: e.stderr,
              filePath: e.file,
              lineNumber: lineMatch ? Number(lineMatch[1]) : null,
              evidence: e.stderr,
              recommendation: 'Fix syntax error reported by `node --check` before testing or deployment.'
            }));
          }
        } catch (_) {
          if (res.exitCode !== 0) {
            syntaxStatus = ExecutionStatus.FAILED;
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.SYNTAX_ERROR,
              severity: Severity.HIGH,
              title: 'Sandbox syntax check failed',
              description: res.stderr || res.stdout || 'Unknown syntax check error',
              recommendation: 'Inspect JS files for syntax or ESM/CommonJS module errors.'
            }));
          }
        }
      }
    }

    // 4. Missing dependency & broken relative import checks
    const definedBackendRoutes = new Set();
    const frontendApiCalls = [];

    for (const art of jsFiles) {
      const lines = art.content.split(/\r?\n/);
      const isPkgMissingNotice = (spec) => {
        if (!spec || spec.startsWith('http://') || spec.startsWith('https://') || spec.startsWith('data:')) return null;
        if (NODE_BUILTINS.has(spec) || (typeof isBuiltin === 'function' && isBuiltin(spec))) return null;
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const baseDir = path.posix.dirname(art.path);
          const resolved = path.posix.normalize(path.posix.join(baseDir, spec));
          const candidates = [
            resolved,
            `${resolved}.js`,
            `${resolved}.mjs`,
            `${resolved}.cjs`,
            `${resolved}/index.js`
          ];
          if (!candidates.some(c => fileSet.has(c))) {
            return { kind: 'LOCAL_FILE', target: resolved };
          }
          return null;
        }
        // Bare package specifier (support scoped @scope/pkg)
        const parts = spec.split('/');
        const pkgName = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (!declaredDeps.has(pkgName)) {
          return { kind: 'NPM_PACKAGE', target: pkgName };
        }
        return null;
      };

      lines.forEach((line, idx) => {
        const lineNum = idx + 1;
        // Skip full-line comments
        if (/^\s*\/\//.test(line)) return;

        // Collect static import / export from / require specs
        const importMatches = [
          ...line.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g),
          ...line.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)
        ];
        for (const m of importMatches) {
          const spec = m[1];
          const issue = isPkgMissingNotice(spec);
          if (issue) {
            bugs.push(createBugReport({
              sourceAgent: this.role,
              category: DefectCategory.MISSING_DEPENDENCY,
              severity: Severity.HIGH,
              title: issue.kind === 'NPM_PACKAGE'
                ? `Missing npm dependency "${issue.target}"`
                : `Broken relative import "${spec}"`,
              description: issue.kind === 'NPM_PACKAGE'
                ? `${art.path}:${lineNum} imports "${issue.target}", which is not declared in package.json.`
                : `${art.path}:${lineNum} imports "${spec}" (resolved: ${issue.target}), which does not exist in artifacts.`,
              filePath: art.path,
              lineNumber: lineNum,
              evidence: line.trim(),
              recommendation: issue.kind === 'NPM_PACKAGE'
                ? `Add "${issue.target}" to package.json dependencies or remove the unused import.`
                : `Create "${issue.target}" or fix the relative import path in ${art.path}.`
            }));
          }
        }

        // Collect backend route definitions (Express/Fastify/raw http)
        for (const rm of line.matchAll(/\.(?:get|post|put|patch|delete|all)\s*\(\s*['"`](\/api\/[^'"`?]+)/gi)) {
          definedBackendRoutes.add(normalizeRoutePattern(rm[1]));
        }
        for (const hm of line.matchAll(/pathname\s*===\s*['"`](\/api\/[^'"`?]+)/gi)) {
          definedBackendRoutes.add(normalizeRoutePattern(hm[1]));
        }
        for (const rx of line.matchAll(/pathname\.match\(\s*\/\^\\(\/api\\\/[^$)]+)/gi)) {
          const cleaned = rx[1].replace(/\\\//g, '/').replace(/\([^)]+\)/g, ':param').replace(/\\.*$/, '');
          definedBackendRoutes.add(normalizeRoutePattern(cleaned));
        }

        // Collect frontend fetch calls to /api/*
        for (const fm of line.matchAll(/fetch\s*\(\s*['"`](\/api\/[^'"`?$]+)/g)) {
          frontendApiCalls.push({ filePath: art.path, lineNumber: lineNum, route: normalizeRoutePattern(fm[1]), snippet: line.trim() });
        }

        // Static code quality checks
        if (/\bdebugger\s*;/.test(line)) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.CODE_QUALITY,
            severity: Severity.LOW,
            title: 'Leftover debugger statement',
            description: `Debugger statement found in ${art.path}:${lineNum}.`,
            filePath: art.path,
            lineNumber: lineNum,
            evidence: line.trim(),
            recommendation: 'Remove debugger statements before release.'
          }));
        }
        if (/while\s*\(\s*true\s*\)/.test(line) && !art.content.slice(art.content.indexOf(line), art.content.indexOf(line) + 300).includes('break')) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.CODE_QUALITY,
            severity: Severity.MEDIUM,
            title: 'Potential unbounded loop (while true without break)',
            description: `${art.path}:${lineNum} contains a while(true) loop with no obvious break nearby.`,
            filePath: art.path,
            lineNumber: lineNum,
            evidence: line.trim(),
            recommendation: 'Add a deterministic exit condition or iteration bound.'
          }));
        }
      });
    }

    // 5. Broken API cross-reference: frontend calls /api/* not found in backend routes
    if (definedBackendRoutes.size > 0 && frontendApiCalls.length > 0) {
      for (const call of frontendApiCalls) {
        if (!routeMatchesAny(call.route, definedBackendRoutes)) {
          bugs.push(createBugReport({
            sourceAgent: this.role,
            category: DefectCategory.BROKEN_API,
            severity: Severity.HIGH,
            title: `Broken API endpoint reference: ${call.route}`,
            description: `${call.filePath}:${call.lineNumber} calls "${call.route}", which has no matching backend handler in the project artifacts.`,
            filePath: call.filePath,
            lineNumber: call.lineNumber,
            evidence: call.snippet,
            recommendation: `Implement the "${call.route}" route in the backend or update the frontend URL.`,
            responsibleAgent: DeveloperRoles.BACKEND
          }));
        }
      }
    }

    // 6. Optional free-tier LLM commentary (strictly additive, never fabricates pass/fail)
    let llmNotes = null;
    if (this.llmAdapter && this.llmAdapter.isEnabled()) {
      try {
        llmNotes = await this.llmAdapter.summarizeReview(assignment.projectName, bugs);
      } catch (err) {
        if (err.code === 'QUOTA_EXHAUSTED') {
          return {
            agent: this.role,
            name: this.name,
            status: ExecutionStatus.QUOTA_EXHAUSTED,
            passed: false,
            bugs,
            summary: err.message,
            durationMs: Date.now() - startTime
          };
        }
      }
    }

    const blockingCount = bugs.filter(b => isBlockingSeverity(b.severity)).length;
    const status = syntaxStatus === ExecutionStatus.SANDBOX_UNAVAILABLE
      ? ExecutionStatus.SANDBOX_UNAVAILABLE
      : (blockingCount > 0 ? ExecutionStatus.FAILED : ExecutionStatus.PASSED);

    return {
      agent: this.role,
      name: this.name,
      status,
      passed: status === ExecutionStatus.PASSED,
      filesReviewed: artifacts.length,
      syntaxChecksRun,
      declaredDependencyCount: declaredDeps.size,
      backendRoutesDetected: Array.from(definedBackendRoutes),
      bugs,
      llmNotes,
      summary: status === ExecutionStatus.SANDBOX_UNAVAILABLE
        ? 'Syntax execution blocked: isolated Docker sandbox unavailable.'
        : `Reviewed ${artifacts.length} file(s), ran ${syntaxChecksRun} syntax check(s), found ${bugs.length} issue(s) (${blockingCount} blocking).`,
      durationMs: Date.now() - startTime
    };
  }
}

function normalizeRoutePattern(route) {
  return String(route || '').replace(/\/+$/, '').replace(/:\w+/g, ':param').replace(/\$\{[^}]+\}/g, ':param') || '/';
}

function routeMatchesAny(called, definedSet) {
  if (definedSet.has(called)) return true;
  const calledParts = called.split('/');
  for (const def of definedSet) {
    const defParts = def.split('/');
    if (defParts.length !== calledParts.length) continue;
    if (defParts.every((p, i) => p === ':param' || p === calledParts[i])) return true;
  }
  return false;
}
