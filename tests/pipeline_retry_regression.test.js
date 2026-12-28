import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source=readFileSync(new URL('../src/server/server.js',import.meta.url),'utf8');
const route=source.split('// ── Full Autonomous Pipeline Run')[1].split('\n      // ── Sandbox')[0];
const body=route.slice(route.indexOf('      if (pathname.match'));
const run=new (Object.getPrototypeOf(async function(){}).constructor)('pathname','method','req','res','Permissions','QueueNames',body);
const project={id:'retry-test',tenant_id:'tenant-a',name:'Notes',description:'A note list',budget_tokens:9000,budget_usd:1};
function fixture({allowed=true,exists=true,queued=false}={}){
 let calls=0;
 const context={authEnabled:true,authMiddleware:{requireProjectAccess:async(req,res,id,permission)=>{
    assert.equal(permission,'build:trigger'); assert.equal(id,project.id);
    if(!allowed){res.writeHead(403);res.end('{}');}
    return allowed;
 }},storage:{getProject:async()=>exists?project:null,listGenerationJobs:async args=>{assert.equal(args.tenantId,'tenant-a');return queued&&args.status==='QUEUED'?[{id:'existing'}]:[];}},
 activePipelines:new Map(),asyncEnabled:true,queueManager:{enqueueGeneration:async args=>{calls++;assert.equal(args.projectId,project.id);assert.equal(args.tenantId,'tenant-a');assert.equal(args.title,'Notes');assert.equal(args.maxRetries,1);queued=true;return {job:{id:'retry-job'}};}}};
 return {context,get calls(){return calls}};
}
async function request(f){
 const res={writeHead(status){this.status=status},end(payload){this.payload=JSON.parse(payload)}};
 await run.call(f.context,'/api/projects/retry-test/run-all','POST',{user:{id:'user-a',tenantId:'tenant-a'}},res,{BUILD_TRIGGER:'build:trigger'},{PROJECT_GENERATION:'project-generation'});
 return res;
}
test('re-synthesis uses existing project budget, tenant and queue then rejects duplicate',async()=>{
 const f=fixture();let res=await request(f);assert.equal(res.status,202);assert.equal(res.payload.jobId,'retry-job');
 res=await request(f);assert.equal(res.status,409);assert.equal(f.calls,1);
});
test('permission denial and missing project never enqueue',async()=>{
 const denied=fixture({allowed:false});assert.equal((await request(denied)).status,403);assert.equal(denied.calls,0);
 const missing=fixture({exists:false});assert.equal((await request(missing)).status,404);assert.equal(missing.calls,0);
});
test('Build Studio calls the canonical endpoint and checks HTTP result',()=>{
 const ui=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 assert.ok(ui.includes('/run-all'));assert.ok(!ui.includes('/api/pipeline/run'));
 assert.ok(ui.includes('if (!res.ok) throw new Error(data.error'));
});
