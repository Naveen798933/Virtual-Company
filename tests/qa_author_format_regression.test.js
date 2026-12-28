import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateAssignment} from '../src/departments/quality/src/contracts.js';
import {collectQaDraft} from '../src/departments/qaDraft.js';
const base=validateAssignment({projectId:'qa-guard',projectName:'Notes',tenantId:'tenant-a',requirements:[{id:'R1',description:'Add note',mandatory:true}],artifacts:[{path:'public/index.html',content:'<input id="note"><button id="add">Add</button><ul id="list"></ul>'}]});
const good={files:[{path:'tests/api.test.js',content:'import {test} from "node:test"; import assert from "node:assert/strict"; test("fixture",()=>assert.equal(1,1));'}],browserTests:[{requirementId:'R1',name:'Add',steps:[{action:'fill',selector:'#note',value:'hello'},{action:'click',selector:'#add'},{action:'assertText',selector:'#list',value:'hello'}]}]};
const badPlan=[{requirementId:'R1',steps:[{action:'click',selector:'#add'},{action:'assertVisible',selector:'#list'}]}];
const execute=(author,options={})=>collectQaDraft({author,base,requirements:base.requirements,projectId:base.projectId,checkpoint:async()=>{},emit:()=>{},...options});
test('valid browser plan retained when test files rejected, only invalid component requested',async()=>{
 let calls=0;const events=[];const result=await execute(async args=>{calls++;if(calls===1)return {...good,files:[{path:'public/index.html',content:'malicious'}]};assert.deepEqual(args.requestedParts,['files']);assert.equal(args.formatFeedback.files,'QA test path is invalid or overwrites an artifact');return {...good,browserTests:badPlan};},{emit:(phase,msg)=>events.push({phase,msg})});
 assert.equal(calls,2);assert.deepEqual(result,good);assert.notEqual(result.browserTests,good.browserTests);assert.equal(events[0].phase,'QA_DRAFT_REJECTED');
});
test('valid unit tests retained when browser plan rejected',async()=>{
 let calls=0;const result=await execute(async args=>{calls++;if(calls===1)return {...good,browserTests:badPlan};assert.deepEqual(args.requestedParts,['browserTests']);return {...good,files:[{path:'public/index.html',content:'malicious'}]};});
 assert.equal(calls,2);assert.deepEqual(result,good);
});
test('two invalid components can be corrected in separate calls without losing valid work',async()=>{
 let calls=0;const result=await execute(async args=>{calls++;if(calls===1)return {files:[],browserTests:badPlan};if(calls===2)return {files:good.files,browserTests:badPlan};assert.deepEqual(args.requestedParts,['browserTests']);return {browserTests:good.browserTests};});
 assert.equal(calls,3);assert.deepEqual(result,good);
});
test('invalid plan never freezes or executes; at most three author attempts',async()=>{
 let calls=0;await assert.rejects(execute(async()=>{calls++;return {...good,browserTests:badPlan}}),/post-interaction/);assert.equal(calls,3);
});
test('injected author is not retried and arbitrary errors are not published',async()=>{
 const events=[];let calls=0;await assert.rejects(execute(async()=>{calls++;return null},{maxAttempts:1,emit:(phase,msg)=>events.push({phase,msg})}));assert.equal(calls,1);assert.match(events[0].msg,/QA must author/);
});
test('every functional requirement must have its own browser case before freeze',async()=>{
 const requirements=[...base.requirements,{id:'R2',description:'Second locked feature',mandatory:true}];
 await assert.rejects(execute(async()=>good,{requirements,maxAttempts:1}),/cover every locked functional/);
});
test('runner-only requirement exact unit test path enforced, not forced into browser plan',async()=>{
 const requirements=[...base.requirements,{id:'QA',description:'Execute suite',mandatory:true,targetPaths:['tests/api.test.js']}];
 await assert.rejects(execute(async()=>({...good,files:[{...good.files[0],path:'tests/other.test.js'}]}),{requirements,maxAttempts:1}),/required tests\/api/);
 assert.deepEqual(await execute(async()=>good,{requirements,maxAttempts:1}),good);
});

test('repair context includes immutable frozen tests and plans, bounded without partial test source',async()=>{
 const {qaRepairContext}=await import('../src/departments/qaDraft.js');
 const original=structuredClone(good);
 const context=qaRepairContext(good);
 assert.deepEqual(context.files,good.files);assert.deepEqual(context.browserTests,good.browserTests);
 context.files[0].content='changed';context.browserTests[0].steps[0].value='changed';
 assert.deepEqual(good,original);
 const short=qaRepairContext(good,10);
 assert.equal(short.omittedFiles,1);assert.equal(short.omittedCases,1);assert.deepEqual(short.files,[]);
});

test('unit failure label reports only known classification, never raw output',async()=>{
 const {unitFailureLabel}=await import('../src/departments/qaDraft.js');
 assert.equal(unitFailureLabel({stdout:'SyntaxError: module does not provide an export named secret'}),'EXPORT_MISMATCH');
 assert.equal(unitFailureLabel({stdout:'ReferenceError: protectedValue'}),'REFERENCE_ERROR');
 assert.equal(unitFailureLabel({stderr:'token=private'}),'TEST_FAILURE');
});
