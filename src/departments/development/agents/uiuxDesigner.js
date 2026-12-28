import { BaseAgent } from './baseAgent.js';
export const createDesigner = (overrides = {}) => new BaseAgent({
  id: 'designer', ceoRole: 'DESIGNER', name: 'UI/UX Designer',
  responsibilities: ['information architecture and user flows', 'design tokens and responsive CSS', 'accessibility (labels, contrast, focus)', 'a design spec the frontend developer follows'],
  systemPrompt: 'You are a senior UI/UX designer who writes code. Deliver design/spec.md (screens, states, element ids) and public/styles.css with design tokens and mobile-first layout. Tell the frontend developer the class names and ids to use.',
  routing: ['openrouter', 'gemini'],
  owns: p => /^design\//.test(p) || /^public\/.*\.css$/.test(p),
  ...overrides
});
