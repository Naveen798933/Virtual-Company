import test from 'node:test';
import assert from 'node:assert/strict';
import { runnerOptions, copyWorkspace, runInVercelSandbox, createIsolatedPreview } from '../src/sandbox/vercelRunner.js';
import { SandboxExecutor } from '../src/sandbox/sandboxExecutor.js';
import { RealBrowserTester } from '../src/audit/realBrowserTester.js';

const env={VERCEL_TOKEN:'test-token',VERCEL_TEAM_ID:'test-team',VERCEL_PROJECT_ID:'test-project'};
const executor={listFiles:()=>['public/index.html','public/app.js','src/api.js','tests/api.test.js','.env','node_modules/a.js','../other.js'],readFileSafely:(_p,name)=>name};
test('isolated execution denies network and does not persist',()=>{
 const opts=runnerOptions(env);
 assert.equal(opts.networkPolicy,'deny-all');assert.equal(opts.persistent,false);assert.equal(opts.resources.vcpus,1);assert.deepEqual(opts.ports,[]);
 assert.throws(()=>runnerOptions({}),/not configured/);
});
test('workspace transfer rejects traversal, environment files and dependencies',()=>{
 assert.deepEqual(copyWorkspace(executor,'proj-qa').map(f=>f.path),['workspace/public/index.html','workspace/public/app.js','workspace/src/api.js','workspace/tests/api.test.js']);
 assert.deepEqual(copyWorkspace(executor,'proj-qa',true).map(f=>f.path),['workspace/public/index.html','workspace/public/app.js','workspace/src/api.js']);
});
test('runs remote command and stops sandbox; no host execution',async()=>{
 let stopped=false;let opts;let command;
 const create=async o=>{opts=o;return {mkDir:async()=>{},writeFiles:async()=>{},runCommand:async c=>{command=c;return {exitCode:0,stdout:async()=> 'pass',stderr:async()=>''}},stop:async()=>{stopped=true}}};
 const result=await runInVercelSandbox({executor,projectId:'proj-qa',command:'node --test',timeoutMs:15000,maxOutputBytes:100,create,env});
 assert.equal(result.exitCode,0);assert.equal(result.stdout,'pass');assert.equal(stopped,true);assert.equal(opts.networkPolicy,'deny-all');assert.equal(command.cmd,'sh');assert.match(command.args[1],/^cd \/vercel\/sandbox\/workspace && node --test$/);assert.equal(command.timeoutMs,15000);assert.equal(command.env,undefined);
});
test('remote provider failure is a failed result, not a host fallback',async()=>{
 const result=await runInVercelSandbox({executor,projectId:'proj-qa',command:'node --test',timeoutMs:1000,maxOutputBytes:100,create:async()=>{throw Error('provider unavailable')},env});
 assert.equal(result.exitCode,126);assert.match(result.stderr,/host fallback blocked/);
});
test('production backend refuses ordinary process jail without isolated config',()=>{
 const old={...process.env};
 try {process.env.NODE_ENV='production';delete process.env.VERCEL_TOKEN;delete process.env.VERCEL_TEAM_ID;delete process.env.VERCEL_PROJECT_ID;
 const mock={backendMode:'PROCESS_JAIL',dockerAvailable:false};
 assert.equal(SandboxExecutor.prototype.getActiveBackend.call(mock),'UNAVAILABLE');
 Object.assign(process.env,env);
 assert.equal(SandboxExecutor.prototype.getActiveBackend.call(mock),'VERCEL');
 } finally {for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];Object.assign(process.env,old);}
});
test('preview uses a separate VM origin and capability path, not the platform origin',async()=>{
 let opts;let stopped=false;let uploaded=[];
 const create=async o=>{opts=o;return {mkDir:async()=>{},writeFiles:async f=>uploaded.push(...f),runCommand:async()=>({exitCode:0}),domain:()=> 'https://isolated-preview.example',stop:async()=>{stopped=true}}};
 const p=await createIsolatedPreview({executor,projectId:'proj-qa',create,env,fetcher:async()=>({ok:true,body:{cancel:async()=>{}}})});
 assert.match(p.url,/^https:\/\/isolated-preview\.example\/[a-f0-9]{48}\/public\/index\.html$/);
 assert.equal(opts.networkPolicy,'deny-all');assert.deepEqual(opts.ports,[3000]);assert.ok(uploaded.find(f=>f.path==='synapse-preview.mjs'));assert.ok(!uploaded.some(f=>f.path.includes('.env')));
 await p.stop();assert.ok(stopped);
});
test('real browser report does not execute untrusted inline code or claim successful interaction',async()=>{
 const report={assertions:[],consoleErrors:[]};
 await RealBrowserTester._executeClientScriptTest('<script>throw Error("must not run")</script>',report,'AUTH');
 assert.equal(report.assertions[0].passed,false);assert.match(report.assertions[0].actual,/Not run/);
});
