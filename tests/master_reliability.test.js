import test from 'node:test';
import assert from 'node:assert/strict';
import {assertBrowserAssets,normalizeBrowserPlan} from '../src/qa/generatedAssets.js';
import {runIsolatedBrowserGate,BROWSER_INSTALL_HOSTS} from '../src/qa/isolatedBrowserGate.js';
import {CoverageTracker} from '../src/audit/coverageTracker.js';
const files=[{path:'public/index.html',content:'<script type="module" src="app.js"></script>'},{path:'public/app.js',content:'import {foo} from "./api.js";'},{path:'src/api.js',content:'export const foo=1;'}];
const plan=[{requirementId:'REQ-001',name:'add',steps:[{action:'fill',selector:'#input',value:'QA'},{action:'click',selector:'#add'},{action:'assertText',selector:'#list',value:'QA'}]}];
test('rejects missing frontend module even if private module exists',()=>{assert.throws(()=>assertBrowserAssets(files),/public\/api.js/);assert.doesNotThrow(()=>assertBrowserAssets([...files,{path:'public/api.js',content:'export const foo=1;'}]));});
test('browser test plan demands interactions and post-action evidence',()=>{assert.deepEqual(normalizeBrowserPlan(plan,['REQ-001']),plan);assert.throws(()=>normalizeBrowserPlan([{requirementId:'REQ-001',steps:[{action:'click',selector:'#add'},{action:'assertVisible',selector:'#list'}]}],['REQ-001']),/post-interaction/);assert.throws(()=>normalizeBrowserPlan(plan,['REQ-002']),/locked requirement/);});
test('browser infrastructure fails closed and does not upload code before egress is denied',async()=>{const sequence=[];const executor={listFiles:()=>['public/index.html','public/app.js'],readFileSafely:()=>'<h1>QA</h1>'};const env={VERCEL_TOKEN:'fixture',VERCEL_TEAM_ID:'fixture',VERCEL_PROJECT_ID:'fixture'};const create=async opts=>{assert.deepEqual(opts.networkPolicy,{allow:BROWSER_INSTALL_HOSTS});assert.deepEqual(opts.ports,[]);return {runCommand:async c=>{sequence.push(c.cmd);return {exitCode:0,stdout:async()=>c.env?.SYNAPSE_QA_CHROMIUM?'SYNAPSE_BROWSER_PROBE_OK':''}},update:async p=>{sequence.push(p.networkPolicy);throw Error('policy update rejected')},mkDir:async()=>sequence.push('mkdir'),writeFiles:async()=>sequence.push('upload'),stop:async()=>sequence.push('stop')}};const result=await runIsolatedBrowserGate({executor,projectId:'fixture',plan,env,create});assert.equal(result.passed,false);assert.equal(result.browserRuntimeVerified,false);assert.deepEqual(sequence,['npm','sh','deny-all','stop']);});
test('passing node tests cannot claim untested UI requirements verified',()=>{const tracker=new CoverageTracker({explicitRequirements:[{id:'REQ-001',targetFile:'public/index.html',category:'UI'},{id:'REQ-002',targetFile:'public/index.html',category:'UI'}]});const sandbox={listFiles:()=>['public/index.html'],readFileSafely:()=>'<html>'+ 'x'.repeat(60)+'</html>'};tracker.verifyAgainstWorkspace(sandbox,'p',{passed:true,strictEvidence:true,nodeTestsPassed:true,browserReport:{passed:true,browserRuntimeVerified:true,evidence:[{requirementId:'REQ-001',name:'add item',passed:true}]}});assert.equal(tracker.get('REQ-001').status,'VERIFIED');assert.equal(tracker.get('REQ-002').status,'IMPLEMENTED');});

import {sourceDigest} from '../src/qa/sourceDigest.js';
test('verified source digest changes when generated application source changes',()=>{
 const data={'public/app.js':'console.log(1)','package.json':'{}','reports/coverage.json':'{}'};
 const sandbox={listFiles:()=>Object.keys(data),readFileSafely:(_,p)=>data[p]};
 const first=sourceDigest(sandbox,'p');data['reports/coverage.json']='new';assert.equal(sourceDigest(sandbox,'p'),first);
 data['public/app.js']='console.log(2)';assert.notEqual(sourceDigest(sandbox,'p'),first);
});

import {generatedProjectSchema,parseGeneratedProject} from '../src/qa/generationSchema.js';
import {GeminiAdapter} from '../src/llm/adapters/geminiAdapter.js';
import {GeminiClient} from '../src/llm/geminiClient.js';
import {SoftwareSynthesizer} from '../src/core/softwareSynthesizer.js';
test('structured project schema limits browser actions to locked requirements and rejects invalid JSON',()=>{
 const schema=generatedProjectSchema(['REQ-001']);
 assert.equal(schema.properties.browserTests.items.properties.requirementId.type,'string');
 assert.equal(schema.properties.browserTests.items.properties.steps.items.properties.value.type,'string');
 const scalarPlan=parseGeneratedProject(JSON.stringify({browserTests:[{steps:[{action:'assertCount',value:'2'},{action:'assertChecked',value:'false'},{action:'assertText',value:'2'}]}]}));
 assert.deepEqual(scalarPlan.browserTests[0].steps.map(s=>s.value),[2,false,'2']);
 assert.ok(schema.required.includes('browserTests'));
 const code='export const pattern = /\\d+/;\nconst object = {"text":"sample"};';
 assert.equal(parseGeneratedProject(JSON.stringify({apiJs:code})).apiJs,code);
 assert.throws(()=>parseGeneratedProject('{"apiJs":"x",}'),SyntaxError);
 assert.throws(()=>parseGeneratedProject('{"apiJs":"truncated'),SyntaxError);
 assert.throws(()=>parseGeneratedProject('{"apiJs":42}'),/Invalid generated field/);
});
test('both Gemini clients forward the schema and preserve multipart code bytes',async(t)=>{
 const schema=generatedProjectSchema(['REQ-001']);const value=JSON.stringify({apiJs:'const x = /\\d+/;'});
 const split=value.indexOf('const')+3;
 t.mock.method(globalThis,'fetch',async(_url,opts)=>{
  const config=JSON.parse(opts.body).generationConfig;
  assert.deepEqual(config.responseJsonSchema,schema);assert.equal(config.responseMimeType,'application/json');
  return new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'ignore',thought:true},{text:value.slice(0,split)},{text:value.slice(split)}]}}]}),{status:200});
 });
 const opts={systemPrompt:'test',userMessage:'test',responseMimeType:'application/json',responseJsonSchema:schema};
 for(const client of [new GeminiClient({apiKey:'fake',simulationMode:false}),new GeminiAdapter({apiKey:'fake'})]){
  const res=await client.generate(opts);assert.equal(res.text,value);assert.equal(parseGeneratedProject(res.text).apiJs,'const x = /\\d+/;');
 }
});
test('synthesis retries malformed structured response without claiming success',async()=>{
 const lock={scopeMode:'EXACT_PROMPT',explicitRequirements:[{id:'REQ-001',text:'Add note',category:'UI'}]};
 const payload={apiJs:'export const add=x=>x;',serverJs:'',appJs:'export const add=x=>x;',indexHtml:'<script type="module" src="app.js"></script>',styleCss:'body{color:black}',testJs:'import {test} from "node:test"; test("add",()=>{});',browserTests:plan};
 let calls=0;const llm={simulationMode:false,generate:async args=>{assert.ok(args.responseJsonSchema);calls++;return {text:calls===1?'{"apiJs":"broken",}':JSON.stringify(payload),provider:'gemini'};}};
 const result=await new SoftwareSynthesizer().synthesizeProject('Notes','Create a notes app','Web App',lock,llm);
 assert.equal(calls,2);assert.equal(result.generationAttempts,2);assert.deepEqual(result.browserPlan,plan);
});

import {deliverBrowserOnlyModule} from '../src/qa/generatedAssets.js';
test('explicit browser-only shared logic is delivered as public module and node re-export',async()=>{
 const payload={apiJs:'export function load(){return JSON.parse(localStorage.getItem("books")||"[]")} export function save(items){localStorage.setItem("books",JSON.stringify(items))}',serverJs:'',appJs:'import {load,save} from "../src/api.js"; save(load());',indexHtml:'<script type="module" src="app.js"></script>',styleCss:'body{color:black}',testJs:'import {test} from "node:test"; import {load} from "../src/api.js"; test("load",()=>{});'};
 const generated=await new SoftwareSynthesizer()._synthesizeWithGemini('Book tracker','Browser-only offline book tracker with localStorage','LIBRARY','Web App',{}, {generate:async()=>({text:JSON.stringify(payload),provider:'gemini'})});
 const out=Object.fromEntries(generated.files.map(f=>[f.path,f.content]));
 assert.equal(out['public/api.js'],payload.apiJs);
 assert.match(out['public/app.js'],/from "\.\/api\.js"/);
 assert.match(out['src/api.js'],/export \* from "\.\.\/public\/api\.js"/);
 assert.doesNotThrow(()=>assertBrowserAssets(generated.files));
 assert.throws(()=>deliverBrowserOnlyModule({...payload,serverJs:'server code'}),/server code/);
 assert.throws(()=>deliverBrowserOnlyModule({...payload,apiJs:'import fs from "node:fs"; export const x=1;'}),/server-only dependencies/);
});

import {staticServerSource} from '../src/qa/isolatedBrowserGate.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
test('trusted same-process QA static server serves generated modules and rejects private files',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'synapse-static-fixture-'));let server;
 try{
  await fs.mkdir(path.join(root,'public'));await fs.writeFile(path.join(root,'public/index.html'),'<h1>QA</h1>');await fs.writeFile(path.join(root,'public/api.js'),'export const book=1;');await fs.writeFile(path.join(root,'private.txt'),'not public');await fs.writeFile(path.join(root,'static.mjs'),staticServerSource);
  const {startStaticServer}=await import(pathToFileURL(path.join(root,'static.mjs')));
  server=await startStaticServer(path.join(root,'public'),0);
  const url='http://127.0.0.1:'+server.address().port;
  assert.equal(await (await fetch(url+'/')).text(),'<h1>QA</h1>');
  const module=await fetch(url+'/api.js');assert.equal(module.status,200);assert.match(module.headers.get('content-type'),/javascript/);
  assert.equal((await fetch(url+'/private.txt')).status,404);
 }finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}await fs.rm(root,{recursive:true,force:true});}
});
test('static browser gate invokes one trusted runner with egress denied and no generated Node launch',async()=>{
 const cmds=[], sequence=[]; const executor={listFiles:()=>['public/index.html','public/app.js'],readFileSafely:()=>'<h1>QA</h1>'};
 const env={VERCEL_TOKEN:'fixture',VERCEL_TEAM_ID:'fixture',VERCEL_PROJECT_ID:'fixture'};
 const create=async()=>({runCommand:async c=>{cmds.push(c);return {exitCode:0,stdout:async()=>c.env?.SYNAPSE_QA_STATIC==='1'?'SYNAPSE_BROWSER_RESULT '+JSON.stringify({passed:true,browserRuntimeVerified:true,evidence:[{requirementId:'REQ-001',passed:true}]}):c.env?.SYNAPSE_QA_CHROMIUM?'SYNAPSE_BROWSER_PROBE_OK':''}},update:async()=>sequence.push('deny'),mkDir:async()=>{},writeFiles:async()=>sequence.push('write'),stop:async()=>sequence.push('stop')});
 const result=await runIsolatedBrowserGate({executor,projectId:'fixture',plan,env,create});
 assert.equal(result.passed,true);assert.equal(cmds.length,3);assert.equal(cmds[2].env.SYNAPSE_QA_STATIC,'1');assert.equal(cmds[0].args[2],'qa-toolchain');assert.equal(cmds[1].env.SYNAPSE_QA_CHROMIUM,'packaged');assert.equal(cmds[1].env.PLAYWRIGHT_BROWSERS_PATH,'0');assert.equal(cmds[2].env.SYNAPSE_QA_CHROMIUM,'packaged');assert.equal(cmds[2].env.PLAYWRIGHT_BROWSERS_PATH,'0');assert.deepEqual(cmds[2].args,['qa-toolchain/runner.mjs']);assert.deepEqual(sequence,['deny','write','write','stop']);
});

import {preparePipelineTask} from '../src/core/orchestrator.js';
test('pipeline retry reuses and resets only the same tenant/project task',async()=>{
 const task={id:'p-task-qa',title:'QA',role:'QA',stage:'STAGE_QA'};
 let existing=null,created=0,updated=0;
 const storage={
  getTask:async(id,tenant)=>{assert.equal(id,task.id);assert.equal(tenant,'t');return existing;},
  createTask:async(data)=>{created++;return existing={id:data.id,tenant_id:data.tenantId,project_id:data.projectId,stage:data.stage,status:'PENDING'};},
  updateTask:async(id,patch,tenant)=>{updated++;assert.equal(id,task.id);assert.equal(tenant,'t');assert.equal(patch.tokensUsed,0);return {...existing,...patch};}
 };
 await preparePipelineTask(storage,task,'t','p');
 existing.status='FAILED';
 assert.equal((await preparePipelineTask(storage,task,'t','p')).status,'PENDING');
 assert.equal(created,1);assert.equal(updated,1);
 existing.tenant_id='other';
 await assert.rejects(preparePipelineTask(storage,task,'t','p'),/ownership mismatch/);
 assert.equal(updated,1);
});

test('trusted browser runner records module import failures as structured QA evidence',async()=>{
 const {browserRunnerSource}=await import('../src/qa/isolatedBrowserGate.js');
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {spawnSync}=await import('node:child_process');
 const dir=await mkdtemp(join(tmpdir(),'qa-import-failure-'));
 try{
  await writeFile(join(dir,'runner.mjs'),browserRunnerSource);
  await writeFile(join(dir,'plan.json'),JSON.stringify(plan));
  const res=spawnSync(process.execPath,[join(dir,'runner.mjs')],{encoding:'utf8',timeout:10000});
  assert.equal(res.status,1);
  const marker=res.stdout.split('\n').find(line=>line.startsWith('SYNAPSE_BROWSER_RESULT '));
  assert.ok(marker,res.stderr);
  const report=JSON.parse(marker.slice('SYNAPSE_BROWSER_RESULT '.length));
  assert.equal(report.passed,false);assert.equal(report.browserRuntimeVerified,false);
  assert.match(report.failures[0],/Browser runtime:/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('browser provider fallback requires a real successful probe before uploading app code',async()=>{
 const events=[];const executor={listFiles:()=>['public/index.html'],readFileSafely:()=>'<h1>QA</h1>'};
 const env={VERCEL_TOKEN:'fixture',VERCEL_TEAM_ID:'fixture',VERCEL_PROJECT_ID:'fixture'};
 const create=async()=>({
  runCommand:async c=>{
   if(c.env?.SYNAPSE_QA_STATIC){events.push('run:'+c.env.SYNAPSE_QA_CHROMIUM);return {exitCode:0,stdout:async()=> 'SYNAPSE_BROWSER_RESULT '+JSON.stringify({passed:true,browserRuntimeVerified:true,evidence:[]})};}
   if(c.env?.SYNAPSE_QA_CHROMIUM==='packaged'){events.push('packaged');return {exitCode:1,stdout:async()=> 'SYNAPSE_BROWSER_PROBE_FAILED missing runtime'};}
   if(c.env?.SYNAPSE_QA_CHROMIUM==='official'){events.push('official');return {exitCode:0,stdout:async()=> 'SYNAPSE_BROWSER_PROBE_OK'};}
   if(c.sudo)events.push('deps');if(c.args?.includes('--only-shell'))events.push('download');
   return {exitCode:0,stdout:async()=>''};
  },update:async()=>events.push('deny'),mkDir:async()=>{},writeFiles:async()=>events.push('upload'),stop:async()=>events.push('stop')
 });
 const result=await runIsolatedBrowserGate({executor,projectId:'fixture',plan,env,create});
 assert.equal(result.passed,true);
 assert.deepEqual(events,['packaged','deps','packaged','download','official','deny','upload','upload','run:official','stop']);
});

test('an interrupted dependency install cannot prevent a verified browser from being used',async()=>{
 let probes=0;const events=[];
 const executor={listFiles:()=>['public/index.html'],readFileSafely:()=>'<h1>QA</h1>'};
 const env={VERCEL_TOKEN:'fixture',VERCEL_TEAM_ID:'fixture',VERCEL_PROJECT_ID:'fixture'};
 const create=async()=>({
  runCommand:async c=>{
   if(c.env?.SYNAPSE_QA_STATIC){events.push('run');return {exitCode:0,stdout:async()=> 'SYNAPSE_BROWSER_RESULT '+JSON.stringify({passed:true,browserRuntimeVerified:true,evidence:[]})};}
   if(c.env?.SYNAPSE_QA_CHROMIUM==='packaged'){probes++;events.push('probe');return {exitCode:probes===1?1:0,stdout:async()=>probes===1?'SYNAPSE_BROWSER_PROBE_FAILED missing library':'SYNAPSE_BROWSER_PROBE_OK'};}
   if(c.sudo){events.push('interrupted');return {exitCode:137,stdout:async()=>''};}
   return {exitCode:0,stdout:async()=>''};
  },update:async()=>events.push('deny'),mkDir:async()=>{},writeFiles:async()=>events.push('upload'),stop:async()=>events.push('stop')
 });
 assert.equal((await runIsolatedBrowserGate({executor,projectId:'fixture',plan,env,create})).passed,true);
 assert.deepEqual(events,['probe','interrupted','probe','deny','upload','upload','run','stop']);
});
