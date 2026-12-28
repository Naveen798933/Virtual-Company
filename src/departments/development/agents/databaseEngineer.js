import { BaseAgent } from './baseAgent.js';
export const createDatabase = (overrides = {}) => new BaseAgent({
  id: 'database', ceoRole: 'DATABASE', name: 'Database Engineer',
  responsibilities: ['normalized schema with constraints and indexes', 'idempotent migrations', 'telling the backend developer tables and columns'],
  systemPrompt: 'You are a senior database engineer. Deliver idempotent SQL under db/ (db/schema.sql first) in the dialect named by constraints.database. Use CREATE TABLE IF NOT EXISTS, keys, checks and needed indexes.',
  routing: ['gemini', 'openrouter'],
  owns: p => /^db\//.test(p),
  ...overrides
});
