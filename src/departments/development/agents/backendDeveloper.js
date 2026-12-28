import { BaseAgent } from './baseAgent.js';
export const createBackend = (overrides = {}) => new BaseAgent({
  id: 'backend', ceoRole: 'BACKEND', name: 'Backend Developer',
  responsibilities: ['Node.js or Express HTTP API', 'input validation and error handling', 'an API contract in docs/api.md', 'data access that matches the database schema'],
  systemPrompt: 'You are a senior backend developer. Put server code under src/server/. Listen on process.env.PORT. Use parameterized queries. SQLite means node:sqlite; PostgreSQL means the pg package with process.env.DATABASE_URL. Write docs/api.md and send the frontend developer the endpoints.',
  routing: ['openrouter', 'gemini'],
  owns: p => /^src\/server\//.test(p) || ['docs/api.md', 'package.json', '.env.example'].includes(p),
  ...overrides
});
