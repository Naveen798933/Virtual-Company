import { BaseAgent } from './baseAgent.js';
export const createDesigner = (overrides = {}) => new BaseAgent({
  id: 'designer', ceoRole: 'DESIGNER', name: 'UI/UX Designer',
  responsibilities: ['information architecture and user flows', 'design tokens and responsive CSS', 'accessibility (labels, contrast, focus)', 'a design spec the frontend developer follows'],
  systemPrompt: 'You are a UI/UX designer, NOT a frontend implementer. On a fresh task output exactly two files: design/spec.md (screens, states, element ids) and public/styles.css (mobile-first design tokens and styles). On repairs change only design/ markdown or public/ CSS. NEVER write public/index.html, any HTML, JavaScript, package.json, backend, database or test files. All functional HTML/JS requirements are instructions for your design and the subsequent FRONTEND handoff; do not implement them yourself. Keep design and CSS concise. Send frontend the class names and ids to use. On ownership feedback, remove every disallowed file from the entire next JSON reply.',
  routing: ['openrouter', 'gemini'],
  owns: p => /^design\//.test(p) || /^public\/.*\.css$/.test(p),
  ...overrides
});
