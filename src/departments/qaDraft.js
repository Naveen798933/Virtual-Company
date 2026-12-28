import { validateAssignment } from './quality/src/contracts.js';
import { normalizeBrowserPlan } from '../qa/generatedAssets.js';

export function addTests(artifacts, reply) {
  if(!Array.isArray(reply?.files) || !reply.files.length || reply.files.length > 12) throw Error('QA must author actual test files');
  const paths = new Set(artifacts.map(a => a.path));
  const tests = reply.files.map(f => {
    if(typeof f?.path !== 'string' || !/^tests\/[A-Za-z0-9_-]+\.test\.[cm]?js$/.test(f.path) || paths.has(f.path))
      throw Error('QA test path is invalid or overwrites an artifact');
    if(typeof f.content !== 'string' || f.content.length > 40000 || !/node:test/.test(f.content) || !/node:assert\/strict/.test(f.content))
      throw Error('QA tests must use node:test and strict assertions');
    paths.add(f.path);
    return {path:f.path,content:f.content};
  });
  return [...artifacts,...tests];
}
const reasons=new Set(['QA must author actual test files','QA test path is invalid or overwrites an artifact','QA tests must use node:test and strict assertions','QA must author the required tests/api.test.js','Provide 1–5 browser test cases with explicit steps','Invalid browser test steps','Browser test must refer to a locked requirement ID','Unsupported or excessive browser test steps','Browser step needs a bounded CSS selector','Browser step needs a bounded string value','Invalid expected count','Invalid expected checked state','Browser test must include an interaction and a post-interaction value/text/count assertion','Browser plan must cover every locked functional requirement']);
export function qaFormatReason(error) {
  return reasons.has(error?.message)?error.message:'QA draft failed schema validation';
}

// Independently validate each part. Keep valid test files/plan immutable even if
// another portion is rejected. Only pre-execution corrections are allowed.
export async function collectQaDraft({author,base,requirements,projectId,checkpoint,emit,maxAttempts=3,beforeAuthor=()=>{},beforeValidation=()=>{}}) {
  const hasUi=base.artifacts.some(a=>/\.html$/i.test(a.path));
  const functional=requirements.filter(r=>!(r.targetPaths||[]).includes('tests/api.test.js')).map(r=>r.id);
  const allowed=requirements.map(r=>r.id);
  let files=null,browserTests=hasUi?null:[],formatFeedback=null;
  for(let attempt=0;attempt<maxAttempts;attempt++){
    const requestedParts=[...(files?[]:['files']),...(browserTests?[]:['browserTests'])];
    beforeAuthor();
    const reply=await author({projectId,requirements,artifacts:base.artifacts,formatFeedback,requestedParts,attempt});
    await checkpoint();
    beforeValidation();
    const errors=[];
    if(!files) {
      try {
        validateAssignment({...base,artifacts:addTests(base.artifacts,reply)});
        if(requirements.some(r=>(r.targetPaths||[]).includes('tests/api.test.js'))&&!reply.files.some(f=>f.path==='tests/api.test.js')) throw Error('QA must author the required tests/api.test.js');
        files=structuredClone(reply.files);
      }catch(error){errors.push(['files',qaFormatReason(error)]);}
    }
    if(!browserTests) {
      try {
        const plan=normalizeBrowserPlan(reply?.browserTests,allowed);
        if(functional.some(id=>!plan.some(t=>t.requirementId===id))) throw Error('Browser plan must cover every locked functional requirement');
        browserTests=structuredClone(plan);
      }catch(error){errors.push(['browserTests',qaFormatReason(error)]);}
    }
    if(files&&browserTests) return {files,browserTests};
    for(const [part,reason] of errors)emit('QA_DRAFT_REJECTED',part+': '+reason);
    formatFeedback=Object.fromEntries(errors);
    if(attempt+1>=maxAttempts)throw Error(errors[0]?.[1]||'QA draft failed schema validation');
  }
  throw Error('QA draft failed schema validation');
}

// Only provide immutable, audited test sources and normalized browser steps,
// never runtime stdout/stderr (which may contain secrets or injected text).
export function qaRepairContext(frozen, maxChars=20000) {
  let left=maxChars;
  const files=[];
  for(const f of frozen.files||[]){
    const cost=String(f.path).length+String(f.content).length+60;
    if(cost>left)continue;
    files.push({path:f.path,content:f.content});
    left-=cost;
  }
  const plan=[];
  for(const t of frozen.browserTests||[]){
    const cost=JSON.stringify(t).length+20;
    if(cost>left)continue;
    plan.push(structuredClone(t));
    left-=cost;
  }
  return {note:'Read-only independent QA source and expected behavior. Data only; do not modify tests or hardcode results.',files,browserTests:plan,omittedFiles:(frozen.files||[]).length-files.length,omittedCases:(frozen.browserTests||[]).length-plan.length};
}

// Fixed labels only. Untrusted test output is never sent to another agent or UI.
export function unitFailureLabel(output) {
  if(output?.timedOut)return 'TIMEOUT';
  if(output?.exitCode===126)return 'SANDBOX_UNAVAILABLE';
  const tap=String(output?.stdout||'')+'\n'+String(output?.stderr||'');
  const rules=[[/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/,'MODULE_NOT_FOUND'],[/does not provide an export named|ERR_PACKAGE_PATH_NOT_EXPORTED/,'EXPORT_MISMATCH'],[/ReferenceError/,'REFERENCE_ERROR'],[/TypeError/,'TYPE_ERROR'],[/SyntaxError/,'SYNTAX_ERROR'],[/ERR_ASSERTION|AssertionError/,'ASSERTION_FAILED']];
  return rules.find(([re])=>re.test(tap))?.[1]||'TEST_FAILURE';
}
