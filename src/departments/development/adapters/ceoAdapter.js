// Converts the existing CEOAgent.planProject() output into department tasks.
const ROLE_TO_AGENT = { DESIGNER: 'designer', FRONTEND: 'frontend', BACKEND: 'backend', DATABASE: 'database' };

export function tasksFromCeoPlan(plan, reqLock, project, constraints = {}) {
  const byId = new Map((reqLock?.explicitRequirements || []).map(r => [r.id, r]));
  const skip = agent => (agent === 'backend' && (constraints.backend || 'none') === 'none') || (agent === 'database' && (constraints.database || 'none') === 'none');
  const picked = (plan?.tasks || []).filter(t => ROLE_TO_AGENT[t.role] && !skip(ROLE_TO_AGENT[t.role]));
  // Requirements assigned to a skipped role move to the frontend so nothing is lost.
  const orphaned = (plan?.tasks || []).filter(t => ROLE_TO_AGENT[t.role] && skip(ROLE_TO_AGENT[t.role])).flatMap(t => t.requirementIds || []);
  return picked.map(t => ({
    id: t.id, agent: ROLE_TO_AGENT[t.role],
    title: `${t.title}. Project: ${project.name}. ${project.description || ''}`.slice(0, 3000),
    requirements: [...(t.requirementIds || []), ...(t.role === 'FRONTEND' ? orphaned : [])]
      .map(id => byId.get(id)).filter(Boolean)
      .map(r => ({ id: r.id, text: r.text, acceptance: r.acceptanceCriteria }))
  }));
}

export function constraintsFromProject(project, reqLock) {
  const text = `${project.description || ''} ${(reqLock?.explicitRequirements || []).map(r => r.text).join(' ')}`;
  const excluded = (reqLock?.explicitExclusions || []).map(String);
  const no = word => new RegExp(`\\b(?:no|without|do not use|don't use)\\s+(?:an?\\s+|any\\s+)?${word}`, 'i').test(text) || excluded.some(e => new RegExp(word, 'i').test(e));
  const database = /\bpostgres(?:ql)?\b/i.test(text) && !no('postgres') ? 'postgresql' : /\bsqlite\b/i.test(text) && !no('sqlite') ? 'sqlite' : 'none';
  const backend = /\bexpress\b/i.test(text) && !no('express') ? 'express'
    : database !== 'none' || (/\b(node(?:\.js)?|backend|rest api|server)\b/i.test(text) && !no('(?:backend|server)')) ? 'node' : 'none';
  const frontend = /\breact\b/i.test(text) && !no('react') ? 'react' : 'vanilla';
  return { frontend, backend, database, forbidden: excluded, notes: excluded.join('; ') };
}
