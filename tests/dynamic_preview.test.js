import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gatewaySource, selectDynamicWorkspace, createDynamicPreview, PREVIEW_COOKIE } from '../src/sandbox/dynamicPreview.js';
const env={VERCEL_TOKEN:'secret-test',VERCEL_TEAM_ID:'team',VERCEL_PROJECT_ID:'project'};
const code={'package.json':'{"type":"module"}','src/server.js':'import http from "node:http"; http.createServer(()=>{}).listen(3001);','public/index.html':'<h1>App</h1>','.env':'secret','tests/api.test.js':'test'};
const executor={listFiles:()=>Object.keys(code),readFileSafely:(_,name)=>code[name]};
test('dynamic selection accepts built-in Node server, excludes env and tests',()=>{
 const s=selectDynamicWorkspace(executor,'qa');assert.equal(s.entry,'src/server.js');
 assert.deepEqual(s.files.map(f=>f.path),['workspace/package.json','workspace/src/server.js','workspace/public/index.html']);
 assert.throws(()=>selectDynamicWorkspace({...executor,readFileSafely:(_,name)=>name==='package.json'?'{"dependencies":{"express":"1"}}':code[name]},'qa'),/dependency-free/);
});
test('remote dynamic VM refuses to start app if non-root isolation fails',async()=>{
 let calls=[],stopped=false;
 const create=async()=>({domain:()=> 'https://isolated.example',mkDir:async()=>{},writeFiles:async()=>{},runCommand:async c=>{calls.push(c);return {exitCode:1}},stop:async()=>{stopped=true}});
 await assert.rejects(()=>createDynamicPreview({executor,projectId:'qa',env,create}),/isolation check failed/);
 assert.equal(stopped,true);assert.equal(calls.length,1);assert.match(calls[0].args[1],/runuser -u nobody/);
});
test('dynamic gateway starts in isolated VM with no platform env or exposed backend port',async()=>{
 let calls=[],opts;
 const create=async o=>{opts=o;return {domain:()=> 'https://isolated.example',mkDir:async()=>{},writeFiles:async()=>{},runCommand:async c=>{calls.push(c);return {exitCode:0}},stop:async()=>{}}};
 const fetcher=async url=>({status:url.includes('__synapse_launch')?303:200,ok:!url.includes('__synapse_launch'),headers:{get:()=>PREVIEW_COOKIE+'=test'},body:{cancel:async()=>{}}});
 const preview=await createDynamicPreview({executor,projectId:'qa',env,create,fetcher});
 assert.match(preview.url,/^https:\/\/isolated\.example\/__synapse_launch\/[0-9a-f]{48}$/);
 assert.deepEqual(opts.ports,[3000]);assert.equal(opts.networkPolicy,'deny-all');assert.equal(opts.persistent,false);
 assert.match(calls[2].args[1],/runuser -u nobody -- env -i/);assert.match(calls[2].args[1],/PORT=3001/);assert.ok(!JSON.stringify(calls).includes(env.VERCEL_TOKEN));
 await preview.stop();
});
test('real gateway protects routes, proxies real API writes and strips sensitive headers',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'gateway-test-'));
 const cap='a'.repeat(48), origin='https://isolated.example';
 const notes=[];
 const backend=http.createServer(async(req,res)=>{
  if(req.url==='/jump'){res.writeHead(302,{location:'https://bad.example/'});return res.end();}
  if(req.method==='POST'){let body='';for await(const c of req)body+=c;notes.push(JSON.parse(body).title);}
  res.writeHead(200,{'content-type':'application/json','set-cookie':'leak=bad','x-unsafe':'bad'});res.end(JSON.stringify({notes,cookie:req.headers.cookie||null,authorization:req.headers.authorization||null,referer:req.headers.referer||null}));
 });
 await new Promise(r=>backend.listen(0,'127.0.0.1',r));const appPort=backend.address().port;
 const reserved=http.createServer();await new Promise(r=>reserved.listen(0,'127.0.0.1',r));const port=reserved.address().port;await new Promise(r=>reserved.close(r));
 const file=path.join(dir,'gateway.mjs');await fs.writeFile(file,gatewaySource({capability:cap,origin,port,appPort}));
 const child=spawn(process.execPath,[file],{stdio:'ignore'});
 const u='http://127.0.0.1:'+port;const auth={cookie:PREVIEW_COOKIE+'='+cap};
 try{
  let r;for(let i=0;i<30;i++){try{r=await fetch(u+'/api/notes');break;}catch{await new Promise(r=>setTimeout(r,40));}}
  assert.equal(r.status,404);
  r=await fetch(u+'/__synapse_launch/'+cap,{redirect:'manual'});assert.equal(r.status,303);assert.match(r.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=None; Partitioned/);
  r=await fetch(u+'/api/notes',{method:'POST',headers:{...auth,origin,'content-type':'application/json',authorization:'Bearer platform-token',referer:origin+'/__synapse_launch/'+cap},body:JSON.stringify({title:'First note'})});
  assert.equal(r.status,200);const result=await r.json();assert.deepEqual(result.notes,['First note']);assert.equal(result.cookie,null);assert.equal(result.authorization,null);assert.equal(result.referer,null);assert.equal(r.headers.get('set-cookie'),null);assert.equal(r.headers.get('x-unsafe'),null);
  r=await fetch(u+'/api/notes',{method:'POST',headers:{...auth,origin:'https://other.example','content-type':'application/json'},body:'{"title":"bad"}'});assert.equal(r.status,403);
  r=await fetch(u+'/api/notes',{headers:auth});assert.deepEqual((await r.json()).notes,['First note']);
  r=await fetch(u+'/jump',{headers:auth,redirect:'manual'});assert.equal(r.status,502);
 }finally{child.kill();await new Promise(r=>backend.close(r));await fs.rm(dir,{recursive:true,force:true});}
});
