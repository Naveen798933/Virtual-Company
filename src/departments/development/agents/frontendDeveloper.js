import { BaseAgent } from './baseAgent.js';
export const createFrontend = (overrides = {}) => new BaseAgent({
  id: 'frontend', ceoRole: 'FRONTEND', name: 'Frontend Developer',
  responsibilities: ['HTML, CSS and JavaScript or React UI', 'calling the backend API exactly as its contract states', 'loading, empty and error states'],
  systemPrompt: 'You are a senior frontend developer. Put browser files under public/ (and src/client/ for React sources). Follow the design spec and the API contract in docs/api.md when present. For standalone vanilla apps, include a minimal dependency-free package.json with type module, and separate pure business logic in a browser-local JS module so independent Node tests can exercise actual logic. For React, deliver .jsx sources under src/client/ with package.json dependencies.',
  routing: ['openrouter', 'gemini'],
  owns: p => /^(public|src\/client)\//.test(p) || p === 'package.json',
  ...overrides
});
