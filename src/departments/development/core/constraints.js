import { DepartmentError } from './errors.js';

export const SUPPORTED = Object.freeze({ frontend: ['vanilla', 'react'], backend: ['none', 'node', 'express'], database: ['none', 'sqlite', 'postgresql'] });

export function normalizeConstraints(input = {}) {
  const c = {
    frontend: input.frontend || 'vanilla', backend: input.backend || 'none', database: input.database || 'none',
    forbidden: [...new Set((input.forbidden || []).map(s => String(s).toLowerCase()))],
    notes: String(input.notes || '').slice(0, 2000)
  };
  for (const key of Object.keys(SUPPORTED)) if (!SUPPORTED[key].includes(c[key])) throw new DepartmentError('UNSUPPORTED_STACK', `Unsupported ${key}: ${c[key]}`);
  if (c.database !== 'none' && c.backend === 'none') throw new DepartmentError('CONSTRAINT_CONFLICT', 'A server database needs a backend (node or express).');
  const clash = [c.frontend, c.backend, c.database].find(v => c.forbidden.includes(v));
  if (clash) throw new DepartmentError('CONSTRAINT_CONFLICT', 'Selected technology is also forbidden: ' + clash);
  return c;
}

/** npm packages that generated code may import for the chosen stack. */
export function allowedPackages(c) {
  return new Set([
    ...(c.frontend === 'react' ? ['react', 'react-dom'] : []),
    ...(c.backend === 'express' ? ['express'] : []),
    ...(c.database === 'postgresql' ? ['pg'] : [])
  ]);
}
