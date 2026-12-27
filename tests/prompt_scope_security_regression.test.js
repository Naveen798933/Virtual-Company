import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequirementParser } from '../src/audit/requirementParser.js';
import { SoftwareSynthesizer } from '../src/core/softwareSynthesizer.js';
import { AuthMiddleware } from '../src/auth/authMiddleware.js';
import { hasSystemPermission, Permissions, SystemRoles } from '../src/auth/rbac.js';

const prompt = 'Build a simple offline expense tracker using HTML, CSS and vanilla JavaScript. Allow adding expenses with description and positive INR amount, list entries, display the exact total to two decimals, delete a row and recalculate, and preserve expenses after browser reload using localStorage. Reject blank descriptions, zero and negative amounts. No login, no external API, no payments.';

test('failed AI parser preserves all explicit requirements and exclusions instead of a template', async () => {
  const llm = { simulationMode: false, async generate() { return { text: '{"broken":' }; } };
  const lock = await RequirementParser.parseWithLLM(prompt, llm);
  assert.equal(lock.source, 'PROMPT_SCOPED_FALLBACK');
  const reqs = lock.explicitRequirements.map(r => r.text).join(' ');
  for (const feature of ['localStorage', 'two decimals', 'delete a row', 'positive INR amount', 'blank descriptions', 'negative amounts']) assert.ok(reqs.includes(feature));
  assert.ok(lock.explicitExclusions.some(e => e.includes('No login, no external API, no payments')));
  assert.doesNotMatch(reqs, /PostgreSQL|authentication|charts|payment methods/);
});

test('JSON parsing repairs literal newlines in quoted strings, rejects truncation', () => {
  assert.deepEqual(RequirementParser.parseJsonObject('{"text":"line 1\nline 2"}'), {text:'line 1\nline 2'});
  assert.throws(() => RequirementParser.parseJsonObject('{"text":"unfinished'));
});

test('valid structured model analysis cannot override explicit user scope', async () => {
  const llm = { simulationMode: false, async generate(options) {
    assert.equal(options.responseMimeType, 'application/json');
    return { text: JSON.stringify({requirements:[{text:'Invent PostgreSQL and login'}]}) };
  }};
  const lock = await RequirementParser.parseWithLLM(prompt,llm);
  assert.equal(lock.source,'GEMINI_ANALYSIS_PROMPT_LOCK');
  assert.ok(lock.explicitRequirements.some(r=>r.text.includes('localStorage')));
  assert.ok(!lock.explicitRequirements.some(r=>r.text.includes('Invent PostgreSQL')));
});

test('live code synthesis rejects simulation and incomplete generated files', async () => {
  const synth = new SoftwareSynthesizer();
  const lock = RequirementParser.parse(prompt);
  await assert.rejects(()=>synth.synthesizeProject('Offline tracker',prompt,'Web App',lock,{simulationMode:false,async generate(){return {simulated:true,text:'{}'};}}),/Live generation failed/);
  await assert.rejects(()=>synth.synthesizeProject('Offline tracker',prompt,'Web App',lock,{simulationMode:false,async generate(){return {text:'{"apiJs":"export const x=1"}'};}}),/missing testJs/);
});

test('developers may create projects but do not gain platform admin', () => {
  assert.equal(hasSystemPermission(SystemRoles.DEVELOPER,Permissions.PROJECT_CREATE),true);
  assert.equal(hasSystemPermission(SystemRoles.DEVELOPER,Permissions.PLATFORM_ADMIN),false);
});

test('async project lookup enforces tenant boundary before project permission', async () => {
  const middleware = new AuthMiddleware({ storage:{ async getProject(){return {id:'p1',tenant_id:'tenant-a',owner_id:'owner-a'};}, async getProjectMember(){throw Error('cross-tenant must not query membership');} } });
  let status;
  const res={writeHead(code){status=code;},end(){}};
  const allowed=await middleware.requireProjectAccess({user:{id:'owner-b',tenantId:'tenant-b',role:SystemRoles.DEVELOPER}},res,'p1',Permissions.PROJECT_READ);
  assert.equal(allowed,false);assert.equal(status,403);
});


test('live synthesis retries missing browser persistence with actionable feedback', async () => {
  const synth = new SoftwareSynthesizer();
  const lock = RequirementParser.parse(prompt);
  let attempts = 0;
  const response = {
    apiJs: 'export const total = () => 0;',
    testJs: "import { test } from 'node:test'; test('fixture', () => {});",
    indexHtml: '<html><script type="module" src="./app.js"></script></html>',
    styleCss: 'body {}',
    appJs: ''
  };
  const llm = { simulationMode: false, async generate(options) {
    attempts++;
    if (attempts > 1) {
      assert.match(options.userMessage, /missing requested browser persistence/);
      response.appJs = 'const read = () => localStorage.getItem("entries"); const write = v => localStorage.setItem("entries", v);';
    }
    return {text:JSON.stringify(response),modelUsed:'test-model'};
  }};
  const result = await synth.synthesizeProject('Offline tracker', prompt, 'Web App', lock, llm);
  assert.equal(attempts, 2);
  assert.equal(result.generationAttempts, 2);
  assert.ok(result.files.some(f=>f.path==='public/app.js' && f.content.includes('localStorage.setItem')));
});
