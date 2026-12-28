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
