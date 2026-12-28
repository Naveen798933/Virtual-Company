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
