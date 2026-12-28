import path from 'node:path';
import { DepartmentError } from './errors.js';

const ALLOWED = /\.(html|css|js|jsx|mjs|cjs|json|sql|md)$|(^|\/)\.env\.example$/;
const MAX_BYTES = 400_000;
const MAX_FILES = 100;
const MAX_TOTAL_BYTES = 2_000_000;

export function safePath(p) {
  const raw = String(p || '').replace(/\\/g, '/');
  if (raw.split('/').some(part => part === '..') || /^[A-Za-z]:/.test(raw)) throw new DepartmentError('UNSAFE_PATH', 'Rejected artifact path: ' + p);
  const clean = path.posix.normalize(raw);
  if (!clean || clean === '.' || clean.startsWith('..') || path.posix.isAbsolute(clean) || clean.includes('\0') ||
      /(^|\/)(node_modules|\.git)(\/|$)/.test(clean) || !ALLOWED.test(clean)) throw new DepartmentError('UNSAFE_PATH', 'Rejected artifact path: ' + p);
  return clean;
}

export class ArtifactStore {
  constructor(initial = []) { this.map = new Map(initial.map(a => [a.path, { ...a }])); }
  get(p) { return this.map.get(p); }
  list() { return [...this.map.values()].sort((a, b) => a.path.localeCompare(b.path)); }
  toObject() { return Object.fromEntries(this.list().map(a => [a.path, a.content])); }

  /** Apply full files and targeted edits atomically: any invalid change rejects the whole set. */
  apply(agentId, { files = [], edits = [] }, mayWrite) {
    const next = new Map(this.map);
    const touched = new Set();
    const put = (p, content) => {
      if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_BYTES) throw new DepartmentError('BAD_FILE', 'Missing or oversized content: ' + p);
      if (!mayWrite(p)) throw new DepartmentError('OWNERSHIP', agentId + ' may not write ' + p);
      const old = next.get(p);
      next.set(p, { path: p, content, owner: agentId, version: (this.map.get(p)?.version || 0) + 1, previousOwner: old?.owner });
      touched.add(p);
    };
    for (const f of files) put(safePath(f.path), f.content);
    for (const e of edits) {
      const p = safePath(e.path);
      const current = next.get(p);
      if (!current) throw new DepartmentError('EDIT_TARGET', 'Cannot edit a file that does not exist: ' + p);
      const count = e.find ? current.content.split(e.find).length - 1 : 0;
      if (count !== 1) throw new DepartmentError('EDIT_MATCH', `Edit text must match exactly once in ${p} (matched ${count})`);
      put(p, current.content.replace(e.find, () => String(e.replace ?? '')));
    }
    if (next.size > MAX_FILES || [...next.values()].reduce((sum, f) => sum + Buffer.byteLength(f.content), 0) > MAX_TOTAL_BYTES) throw new DepartmentError('ARTIFACT_LIMIT', 'Artifact budget exceeded');
    this.map = next;
    return [...touched];
  }
}
