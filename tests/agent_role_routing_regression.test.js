import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDesigner} from '../src/departments/development/agents/uiuxDesigner.js';
import {createFrontend} from '../src/departments/development/agents/frontendDeveloper.js';
import {ArtifactStore} from '../src/departments/development/core/artifacts.js';
const gemma='@cf/google/gemma-4-26b-a4b-it',qwen='@cf/qwen/qwen3.8-27b';
const input={task:{title:'Build a note list',requirements:[{text:'Build public/index.html with a note form'}]},constraints:{backend:'none',database:'none'},artifacts:new ArtifactStore(),inbox:[],mode:'create'};
const record=()=>({calls:[],async generate(p){this.calls.push(p);return {text:'{}',modelUsed:p.preferredCloudflareModel}}});
test('designer has explicit two-file scope and starts with the successful Qwen model',async()=>{
 const agent=createDesigner(),gateway=record();
 await agent.execute(input,gateway);
 assert.equal(gateway.calls[0].preferredCloudflareModel,qwen);
 assert.match(gateway.calls[0].systemPrompt,/exactly two files/);
 assert.match(gateway.calls[0].systemPrompt,/NEVER write public\/index.html/);
 assert.equal(agent.owns('public/index.html'),false);
 assert.throws(()=>new ArtifactStore().apply('designer',{files:[{path:'public/index.html',content:'x'}]},agent.owns),/may not write/);
});
test('repair alternates model without expanding permissions',async()=>{
 const agent=createDesigner(),gateway=record();
 await agent.execute({...input,feedback:['designer may not write public/index.html'],previousModel:qwen},gateway);
 await agent.execute({...input,feedback:['designer may not write public/index.html'],previousModel:gemma},gateway);
 assert.deepEqual(gateway.calls.map(x=>x.preferredCloudflareModel),[gemma,qwen]);
 assert.match(gateway.calls[1].userMessage,/may not write/);
 const frontend=createFrontend(),next=record();
 await frontend.execute(input,next);assert.equal(next.calls[0].preferredCloudflareModel,gemma);
});

test('department gives repair agent immutable QA context without granting test ownership',async()=>{
 const {DevelopmentDepartment}=await import('../src/departments/development/department.js');
 const seen=[];
 const gateway={async generate(p){seen.push(p);return {text:JSON.stringify({files:[{path:'public/index.html',content:'<html><body><p>Notes</p></body></html>'},{path:'package.json',content:'{"type":"module"}'}]}),tokensUsed:5,provider:'fixture',modelUsed:gemma};}};
 const dept=new DevelopmentDepartment({gateway});
 const run=dept.createRun({projectId:'fixture',tasks:[{agent:'frontend',title:'Notes'}],constraints:{backend:'none',database:'none'}});
 assert.equal((await dept.execute(run)).status,'COMPLETED');
 const context={files:[{path:'tests/api.test.js',content:'test actual logic'}],browserTests:[]};
 assert.equal((await dept.change(run,{agent:'frontend',instruction:'Fix app',errorLog:'ASSERTION_FAILED',readOnlyQa:context})).status,'COMPLETED');
 assert.deepEqual(JSON.parse(seen[1].userMessage).task.readOnlyQa,context);
 assert.match(seen[1].systemPrompt,/never edit tests/);
 assert.equal(createFrontend().owns('tests/api.test.js'),false);
 assert.ok(!Object.hasOwn(dept.artifacts(run),'tests/api.test.js'));
});
