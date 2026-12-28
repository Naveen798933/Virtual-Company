import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateAssignment} from '../src/departments/quality/src/contracts.js';
import {normalizeBrowserPlan} from '../src/qa/generatedAssets.js';
const src=readFileSync(new URL('../src/departments/departmentPipeline.js',import.meta.url),'utf8');
const helpers=src.slice(src.indexOf('function addTests('),src.indexOf('/** CEO handoff'));
const loop=src.slice(src.indexOf('    let fixedTests,formatFeedback;'),src.indexOf('    const repairHistory=[];'));
const execute=new (Object.getPrototypeOf(async function(){}).constructor)('author','testAuthor','base','requirements','projectId','checkpoint','emit','validateAssignment','normalizeBrowserPlan',helpers+'\nlet phase;\n'+loop+'\nreturn fixedTests;');
const base=validateAssignment({projectId:'qa-guard',projectName:'Notes',tenantId:'tenant-a',requirements:[{id:'R1',description:'Add note',mandatory:true}],artifacts:[{path:'public/index.html',content:'<input id="note"><button id="add">Add</button><ul id="list"></ul>'}]});
const requirements=base.requirements;
const good={files:[{path:'tests/api.test.js',content:'import {test} from "node:test"; import assert from "node:assert/strict"; test("fixture",()=>assert.equal(1,1));'}],browserTests:[{requirementId:'R1',name:'Add',steps:[{action:'fill',selector:'#note',value:'hello'},{action:'click',selector:'#add'},{action:'assertText',selector:'#list',value:'hello'}]}]};
async function run(author,testAuthor=null,events=[]){return execute(author,testAuthor,base,requirements,base.projectId,async()=>{},(phase,msg)=>events.push({phase,msg}),validateAssignment,normalizeBrowserPlan)}
test('QA format correction is bounded and valid draft is preserved',async()=>{
 let calls=0;const events=[];const result=await run(async args=>{calls++;if(calls===1)return {...good,files:[{path:'public/index.html',content:'malicious'}]};assert.equal(args.formatFeedback,'QA test path is invalid or overwrites an artifact');return good},null,events);
 assert.equal(calls,2);assert.deepEqual(result,good);assert.notEqual(result,good);assert.equal(events[0].phase,'QA_DRAFT_REJECTED');
});
test('invalid plan never freezes or executes; at most two author attempts',async()=>{
 let calls=0;await assert.rejects(run(async()=>{calls++;return {...good,browserTests:[{requirementId:'R1',steps:[{action:'click',selector:'#add'},{action:'assertVisible',selector:'#list'}]}]}}),/post-interaction/);assert.equal(calls,2);
});
test('injected author is not retried and arbitrary errors are not published',async()=>{
 const events=[];let calls=0;await assert.rejects(run(async()=>{calls++;return null},true,events));assert.equal(calls,1);assert.match(events[0].msg,/QA must author/);
});
