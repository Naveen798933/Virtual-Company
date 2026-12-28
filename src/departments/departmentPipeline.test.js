import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runDepartmentPipeline} from './departmentPipeline.js';
import {buildRequirementCoverage} from './quality/src/core/reportBuilder.js';
import {parseTapSummary} from './quality/src/agents/qaAutomationAgent.js';

const project={id:'test-project',name:'Task tracker',description:'Static website'};
const reqLock={explicitRequirements:[{id:'R1',text:'Add an item',acceptanceCriteria:['Shows item']}],explicitExclusions:[]};
const executivePlan={tasks:[{id:'t1',role:'FRONTEND',title:'Build UI',requirementIds:['R1']}]};
const files={'package.json':'{"name":"fixture","type":"module"}','public/index.html':'<!doctype html><html lang="en"><head><title>Tasks</title></head><body><label for="item">Item</label><input id="item"><button id="add">Add</button><p id="list"></p><script type="module" src="./app.js"></script></body></html>','public/app.js':'document.querySelector("#add").addEventListener("click",()=>{ document.querySelector("#list").textContent=document.querySelector("#item").value; });'};
const reply={files:[{path:'tests/app.test.js',content:'import {test} from "node:test"; import assert from "node:assert/strict"; test("fixture",()=>assert.equal(2+3,5));'}],browserTests:[{requirementId:'R1',name:'Add item',steps:[{action:'fill',selector:'#item',value:'hello'},{action:'click',selector:'#add'},{action:'assertText',selector:'#list',value:'hello'}]}]};
function setup(overrides={}){
  const calls=[];
  const options={project,reqLock,executivePlan,
    department:{createRun(o){assert.equal(o.tasks[0].requirements[0].id,'R1');return 'run-1';},async execute(){return {status:'COMPLETED'};},artifacts(){return files;}},
    testAuthor:async()=>reply,
    // Explicit test doubles, not real isolated runtime evidence.
    nodeRunner:async ({command,executor})=>{calls.push(command);assert.ok(executor.listFiles().includes('tests/app.test.js'));return command.startsWith("'node'") ? {exitCode:0,stdout:'{"checked":2,"errors":[]}'}:{exitCode:0,stdout:'# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n'};},
    browserRunner:async ({plan})=>{calls.push('browser');return {passed:true,browserRuntimeVerified:true,evidence:plan.map(t=>({requirementId:t.requirementId,name:t.name,steps:t.steps.length,passed:true}))};},
    ...overrides};
  return {options,calls};
}
test('CEO handoff connects independent QA and binds approval candidate to artifact digest (mock runners)',async()=>{
  const {options,calls}=setup();
  const r=await runDepartmentPipeline(options);
  assert.equal(r.status,'READY_FOR_HUMAN_APPROVAL',JSON.stringify(r));
  assert.equal(r.requiresPlatformApproval,true);
  assert.match(r.sourceDigest,/^[a-f0-9]{64}$/);
  assert.equal(r.report.requirementCoverage.verifiedCount,1);
  assert.equal(calls.length,3);
});
test('missing real browser evidence blocks approval',async()=>{
  const {options}=setup({browserRunner:async()=>({passed:false,browserRuntimeVerified:false,evidence:[]})});
  assert.equal((await runDepartmentPipeline(options)).releaseReady,false);
});
test('QA cannot overwrite developer artifacts',async()=>{
  const {options,calls}=setup({testAuthor:async()=>({...reply,files:[{path:'public/app.js',content:'bad'}]})});
  assert.equal((await runDepartmentPipeline(options)).releaseReady,false);assert.equal(calls.length,0);
});
test('unit test summary alone cannot attest every requirement',()=>{
  const r=buildRequirementCoverage([{id:'R1'},{id:'R2'}],{unitResult:{status:'PASSED',executed:1,passed:1,isolated:true}});
  assert.equal(r.verifiedCount,0);assert.equal(parseTapSummary('ok 1 - fake').executed,0);
});
test('development quota pause never starts QA',async()=>{
  const {options,calls}=setup();options.department.execute=async()=>({status:'PAUSED'});options.testAuthor=async()=>assert.fail('QA called');
  const r=await runDepartmentPipeline(options);assert.equal(r.status,'PAUSED');assert.equal(calls.length,0);
});
test('isolated runner outage never starts browser',async()=>{
  const {options,calls}=setup({nodeRunner:async()=>({exitCode:126,stdout:'',stderr:'Unavailable'})});
  const r=await runDepartmentPipeline(options);assert.equal(r.releaseReady,false);assert.equal(calls.length,0);
});
test('secret blocks independent author',async()=>{
  const {options}=setup();
  options.department.artifacts=()=>({...files,'.env':'KEY=test'});
  options.testAuthor=async()=>assert.fail('QA author called');
  assert.equal((await runDepartmentPipeline(options)).status,'REJECTED_SECURITY');
});
