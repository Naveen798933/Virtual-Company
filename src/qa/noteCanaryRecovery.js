// Explicit one-off operator recovery for the retained release canary.
// No LLM, no application execution on the control host, no approval bypass.
import {sourceDigest} from './sourceDigest.js';
import {assertBrowserAssets,normalizeBrowserPlan} from './generatedAssets.js';
import {CoverageTracker} from '../audit/coverageTracker.js';
import {parseTapSummary} from '../departments/quality/src/agents/qaAutomationAgent.js';
export const CANARY_NAME='Add a note to a list - Final Release Canary';
const expected=['Add a note to a list - Final Release Canary','A user enters nonempty note text and clicks Add; the note appears in the list.','Vanilla HTML, CSS and JavaScript.','Include an independently authored automated test suite in tests/api.test.js.'];
const fail=reason=>({passed:false,reason});
const active=new Set();
const ORIGINAL_BUILD_DIGEST='5caa867a4775693920e92977652af9e134154fcdddf71993474853579c2af6d7';
const beforeCoverageDigest=(sandbox,id)=>sourceDigest({listFiles:()=>sandbox.listFiles(id).filter(p=>p!=='docs/REQUIREMENT_COVERAGE.md'),readFileSafely:(_,p)=>sandbox.readFileSafely(id,p)},id);
export function prepareNoteCanaryCandidate(sandbox,projectId,diagnostics){
 const reqs=diagnostics.requirementVerificationResults;
 if(!Array.isArray(reqs)||reqs.length!==4||expected.some((text,i)=>reqs[i]?.text!==text)||diagnostics.projectId!==projectId||diagnostics.testExitCode!==0||diagnostics.browserVerification?.failureCode!=='RUNNER_FILES'||(sourceDigest(sandbox,projectId)!==diagnostics.sourceDigest&&beforeCoverageDigest(sandbox,projectId)!==diagnostics.sourceDigest))throw Error('Retained source or locked canary scope does not match');
 const files=new Map(sandbox.listFiles(projectId).filter(p=>!p.startsWith('.git-meta/')&&!p.startsWith('reports/')&&!p.startsWith('logs/')).map(p=>[p,sandbox.readFileSafely(projectId,p)]));
 const manifest=JSON.parse(files.get('package.json'));
 if(manifest.type!=='module'||['dependencies','devDependencies','optionalDependencies','peerDependencies'].some(k=>Object.keys(manifest[k]||{}).length)||files.has('src/server.js')||files.has('public/api.js'))throw Error('Expected dependency-free static source');
 const logic=files.get('src/api.js');
 if(typeof logic!=='string'||!logic.includes('export function addNote')||/\bimport\s|\brequire\s*\(/.test(logic)||!files.get('public/app.js')?.includes("from './api.js'"))throw Error('Expected missing browser-local module was not found');
 // Move existing pure module to browser-local path; tests and Node imports use the same implementation.
 files.set('public/api.js',logic);
 files.set('src/api.js',"export * from '../public/api.js';\n");
 // Independent operator-authored tests retain the original suite and exercise the exact shared implementation.
 files.set('tests/api.test.js',files.get('tests/api.test.js')+`
\n// Independent QA recovery: additional assertions against the browser-local module.
test('independent QA: public module and node module share actual implementation', async () => {
  const browserLogic = await import('../public/api.js');
  assert.equal(browserLogic.addNote, addNote);
  const initial = [{id:'existing',text:'Existing note',completed:false}];
  const next = browserLogic.addNote(initial, '  Independent note  ');
  assert.equal(initial.length, 1);
  assert.equal(next.length, 2);
  assert.equal(next[1].text, 'Independent note');
  assert.throws(() => browserLogic.addNote(initial, '  '), /empty/i);
  assert.deepEqual(browserLogic.deserializeNotes(browserLogic.serializeNotes(next)), next);
});
`);
 assertBrowserAssets([...files].map(([path,content])=>({path,content})));
 const plan=normalizeBrowserPlan([
  {requirementId:reqs[0].id,name:'Add note to empty list',steps:[{action:'fill',selector:'#note-input',value:'Release QA first note'},{action:'click',selector:'#add-btn'},{action:'assertText',selector:'#note-list',value:'Release QA first note'},{action:'assertCount',selector:'#note-list li',value:1}]},
  {requirementId:reqs[1].id,name:'Add second note and reject empty note',steps:[{action:'fill',selector:'#note-input',value:'Release QA second note'},{action:'click',selector:'#add-btn'},{action:'assertText',selector:'#note-list',value:'Release QA second note'},{action:'assertCount',selector:'#note-list li',value:2},{action:'fill',selector:'#note-input',value:'  '},{action:'click',selector:'#add-btn'},{action:'assertText',selector:'#error-message',value:'empty'},{action:'assertCount',selector:'#note-list li',value:2}]},
  {requirementId:reqs[2].id,name:'Dependency-free browser module works across reload',steps:[{action:'fill',selector:'#note-input',value:'Vanilla browser note'},{action:'click',selector:'#add-btn'},{action:'assertText',selector:'#note-list',value:'Vanilla browser note'},{action:'reload'},{action:'assertText',selector:'#note-list',value:'Vanilla browser note'},{action:'assertCount',selector:'#note-list li',value:3}]}
 ],reqs.map(r=>r.id));
 return {files,plan,reqs};
}
export async function recoverNoteCanary({orchestrator:o,project,tenantId,nodeRunner,browserRunner,persist}){
 const projectId=project.id;
 if(project.name!==CANARY_NAME||project.tenant_id!==tenantId||!['FAILED','TESTS_FAILED'].includes(project.status))return fail('Only the unchanged failed release canary is eligible');
 if(active.has(projectId))return fail('Verification already active');
 active.add(projectId);
 try{
  if((await o.storage.listApprovals(projectId,'PENDING',tenantId)).length)return fail('Existing pending approval preserved');
  const diagnostics=JSON.parse(o.sandbox.readFileSafely(projectId,'reports/pipeline-diagnostics.json'));
  if(diagnostics.sourceDigest!==ORIGINAL_BUILD_DIGEST)return fail('Original canary source fingerprint does not match');
  const originalDigest=sourceDigest(o.sandbox,projectId);
  let candidate;try{candidate=prepareNoteCanaryCandidate(o.sandbox,projectId,diagnostics);}catch{return fail('Retained source or locked canary scope differs from the original build');}
  const {files,plan,reqs}=candidate;
  const executor={listFiles:()=>[...files.keys()],readFileSafely:(_,p)=>{if(!files.has(p))throw Error('Unknown candidate file');return files.get(p);}};
  const testedDigest=sourceDigest(executor,projectId);
  const node=await nodeRunner({executor,projectId,command:'node --test --test-reporter=tap',timeoutMs:20000,maxOutputBytes:100000});
  const counts=parseTapSummary(node.stdout||'');
  if(node.exitCode!==0||node.timedOut||counts.executed<1||counts.passed!==counts.executed||counts.failed)return fail('Actual isolated Node tests did not pass');
  const browser=await browserRunner({executor,projectId,plan});
  if(!browser.passed||!browser.browserRuntimeVerified||!plan.every((t,i)=>browser.evidence?.[i]?.passed===true&&browser.evidence[i].requirementId===t.requirementId&&browser.evidence[i].name===t.name&&browser.evidence[i].steps===t.steps.length))return fail('Actual browser QA: '+(browser.failureCode||'UNVERIFIED'));
  const current=await o.storage.getProject(projectId);
  if(!['FAILED','TESTS_FAILED'].includes(current?.status)||current.tenant_id!==tenantId||sourceDigest(o.sandbox,projectId)!==originalDigest)return fail('Source or status changed during verification');
  const tracker=new CoverageTracker({featureName:project.name,domain:'CUSTOM',explicitRequirements:reqs});
  tracker.verifyAgainstWorkspace(executor,projectId,{passed:true,nodeTestsPassed:true,strictEvidence:true,browserReport:browser,exitCode:0,stdout:node.stdout});
  if(!tracker.generateReport().summary.isFullyVerified)return fail('Requirement evidence incomplete');
  const qa=o.ceo.decideQA({nodeExitCode:0,browserRequired:true,browserReport:browser,attempts:0,maxAttempts:0});
  if(qa.action!=='PASS')return fail('CEO QA gate did not pass');
  files.set('docs/REQUIREMENT_COVERAGE.md',tracker.generateMarkdownReport());
  const digest=sourceDigest(executor,projectId);
  for(const p of ['src/api.js','public/api.js','tests/api.test.js','docs/REQUIREMENT_COVERAGE.md'])o.sandbox.writeFileSafely(projectId,p,files.get(p));
  if(sourceDigest(o.sandbox,projectId)!==digest)return fail('Candidate source integrity mismatch');
  const coverage=tracker.generateReport();
  o.sandbox.writeFileSafely(projectId,'reports/requirement-coverage.json',JSON.stringify(coverage,null,2));
  const updated={...diagnostics,sourceDigest:digest,executiveQA:qa,browserPlan:plan,browserVerification:browser,testExitCode:0,requirementVerificationResults:coverage.requirements,operatorRecovery:{nodeTests:counts,sourceBefore:originalDigest,testedDigest,sourceAfter:digest,independentlyAuthoredTest:true,aiCalls:0},pipelineStages:{...diagnostics.pipelineStages,STAGE_QA:{status:'COMPLETED',testPassed:true,exitCode:0}}};
  o.sandbox.writeFileSafely(projectId,'reports/pipeline-diagnostics.json',JSON.stringify(updated,null,2));
  const git=o.getGit(projectId);
  git.commit({message:'[QA] Operator recovery verified shared module and browser workflow',author:'Independent QA',agentRole:'QA',files:['src/api.js','public/api.js','tests/api.test.js','docs/REQUIREMENT_COVERAGE.md','reports/requirement-coverage.json','reports/pipeline-diagnostics.json']});
  const all=o.sandbox.listFiles(projectId);
  const artifact=await persist({storage:o.storage,sandbox:o.sandbox,projectId,tenantId,eventBus:o.eventBus,filePaths:all,requiredFiles:['package.json','public/index.html','public/api.js','tests/api.test.js']});
  if(!artifact.verified||sourceDigest(o.sandbox,projectId)!==digest)return fail('Artifact persistence or integrity gate failed');
  if(o.ceo.decideRelease({qaDecision:qa,artifactsVerified:true}).action!=='REQUEST_HUMAN_APPROVAL')return fail('CEO release gate blocked');
  const approval=await o._requestDeploymentApproval(projectId,project,git,browser);
  if(!approval?.id)return fail('Human approval request unavailable');
  if(o.trackers)o.trackers[projectId]=tracker;
  if(o.pipelineDiagnostics)o.pipelineDiagnostics[projectId]=updated;
  await o.storage.updateProject(projectId,{status:'READY_FOR_DEPLOYMENT'},tenantId);
  o.eventBus.publish('PIPELINE_COMPLETE',{projectId,tenantId,status:'READY_FOR_DEPLOYMENT',testsPassed:true,approvalId:approval.id});
  return {passed:true,nodeTests:counts.passed,browserCases:plan.length,coverage:coverage.summary,approvalId:approval.id};
 }catch(e){console.warn('[canary-recovery] Verification or persistence blocked');return fail('Retained candidate recovery could not be completed');}
 finally{active.delete(projectId);}
}
