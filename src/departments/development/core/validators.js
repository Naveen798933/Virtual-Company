// Static validation only. Generated JavaScript is parsed, never executed.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { allowedPackages } from './constraints.js';

const run = promisify(execFile);
const BUILTIN = new Set(builtinModules);
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"\n]+)['"]/gm;
const pkgName = s => s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0];

async function syntaxError(file, content) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'devdept-'));
  try {
    const esm = !/\.cjs$/.test(file) && !(/\brequire\s*\(|module\.exports/.test(content) && !/^\s*(import|export)\s/m.test(content));
    const target = path.join(dir, esm ? 'check.mjs' : 'check.cjs');
    await writeFile(target, content);
    await run(process.execPath, ['--check', target], { timeout: 10000 });
    return null;
  } catch (err) {
    return (String(err.stderr || err.message).match(/SyntaxError[^\n]*/) || ['Syntax check failed'])[0];
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// Model-generated SQL is not executed inside the control-center process.
function checkSqlPolicy(files) {
  return files.flatMap(f =>
    /\b(ATTACH|DETACH|load_extension|readfile|writefile|COPY|PROGRAM)\b|\bVACUUM\b[\s\S]*\bINTO\b/i.test(f.content)
      ? [{ file: f.path, message: 'Forbidden SQL statement or host access operation' }] : []);
}

/** @returns {Promise<{errors: {file:string,message:string}[], warnings: string[]}>} */
export async function validateProject(artifacts, constraints) {
  const errors = [], warnings = [];
  const files = artifacts.list();
  const paths = new Set(files.map(f => f.path));
  const allowed = allowedPackages(constraints);
  const imported = new Set();
  let manifest = null;
  const fail = (file, message) => errors.push({ file, message });

  const resolveLocal = (from, spec) => {
    const base = spec.startsWith('/') ? path.posix.join('public', spec) : path.posix.join(path.posix.dirname(from), spec);
    return [base, base + '.js', base + '.jsx', base + '/index.js', base + '/index.jsx'].some(p => paths.has(p));
  };

  for (const f of files) {
    if (/\.(js|jsx|mjs|cjs)$/.test(f.path)) {
      if (f.path.endsWith('.jsx')) {
        if (constraints.frontend !== 'react') fail(f.path, 'JSX is not allowed for a vanilla frontend');
        warnings.push(f.path + ': JSX syntax is not verified (no JSX parser in this module).');
      } else {
        const e = await syntaxError(f.path, f.content);
        if (e) fail(f.path, e);
      }
      for (const [, spec] of f.content.matchAll(IMPORT)) {
        if (spec.startsWith('.') || spec.startsWith('/')) { if (!resolveLocal(f.path, spec)) fail(f.path, 'Unresolved local import: ' + spec); }
        else if (spec.startsWith('node:') || BUILTIN.has(spec.split('/')[0])) { if (f.path.startsWith('public/')) fail(f.path, 'Browser code imports a Node module: ' + spec); }
        else if (/^https?:/.test(spec)) fail(f.path, 'Remote imports are not allowed: ' + spec);
        else { imported.add(pkgName(spec)); if (!allowed.has(pkgName(spec))) fail(f.path, 'Package not allowed for this stack: ' + pkgName(spec)); }
      }
      if (/(api[_-]?key|secret|password)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i.test(f.content)) fail(f.path, 'Possible hard-coded secret');
    } else if (f.path.endsWith('.html')) {
      for (const [, ref] of f.content.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"'#?]+)/gi)) {
        if (/^(https?:)?\/\//i.test(ref)) { fail(f.path, 'External assets are not allowed: ' + ref); continue; }
        if (ref.startsWith('data:')) continue;
        if (!resolveLocal(f.path, ref.startsWith('/') || ref.startsWith('.') ? ref : './' + ref)) fail(f.path, 'Missing referenced asset: ' + ref);
      }
    } else if (f.path.endsWith('.json')) {
      try { const j = JSON.parse(f.content); if (f.path === 'package.json') manifest = j; } catch (e) { fail(f.path, 'Invalid JSON: ' + e.message); }
    }
  }

  if (manifest) {
    const declared = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const name of Object.keys(declared)) if (!allowed.has(name)) fail('package.json', 'Dependency not allowed for this stack: ' + name);
    for (const name of imported) if (allowed.has(name) && !declared[name]) fail('package.json', 'Imported package is not declared: ' + name);
  } else if (imported.size) fail('package.json', 'package.json is required because packages are imported: ' + [...imported].join(', '));

  const sql = files.filter(f => f.path.endsWith('.sql'));
  if (sql.length && constraints.database !== 'none') {
    errors.push(...checkSqlPolicy(sql));
    warnings.push((constraints.database === 'sqlite' ? 'SQLite' : 'PostgreSQL') + ' schema runtime NOT verified; execute only in isolated QA.');
  }
  if (constraints.database === 'none' && sql.length) fail(sql[0].path, 'SQL files are not allowed when the project has no database');
  return { errors, warnings };
}
