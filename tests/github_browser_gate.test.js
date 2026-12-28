import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {Readable} from 'node:stream';
import {runGitHubBrowserGate,handleGitHubBrowserRequest,validatedBrowserResult,verifyRunnerToken} from '../src/qa/githubBrowserGate.js';
const plan=[{requirementId:'R1',name:'Add note',steps:[{action:'click',selector:'#go'},{action:'assertText',selector:'#out',value:'ok'}]}];
const executor={listFiles:()=>['public/index.html','public/app.js','.env','src/private.js','public/../secret'],readFileSafely:(_,p)=>p};
const makeRequest=(method,auth,data)=>Object.assign(Readable.from(data?[Buffer.from(JSON.stringify(data))]:[]),{method,headers:{authorization:auth}});
const request=async(id,method,auth,data)=>{let status,body;await handleGitHubBrowserRequest(makeRequest(method,auth,data),{writeHead:s=>status=s,end:b=>body=JSON.parse(b) },id,{verifyToken:async t=>t==='valid'?{runId:'123'}:t==='other'?{runId:'444'}:null});return {status,body};};
test('dispatch only opaque job id and transfer public source once to authenticated run',async()=>{
 let id,callback;
 const run=runGitHubBrowserGate({executor,projectId:'project',plan,env:{GITHUB_TOKEN:'test'},timeoutMs:2000,fetchImpl:async(url,o)=>{
  const body=JSON.parse(o.body);id=body.client_payload.job_id;
  assert.match(id,/^[a-f0-9]{64}$/);assert.deepEqual(Object.keys(body.client_payload),['job_id']);
  callback=(async()=>{
   assert.equal((await request(id,'GET','invalid')).status,403);
   const get=await request(id,'GET','valid');assert.equal(get.status,200);
   assert.deepEqual(get.body.assets.map(a=>a.path),['public/index.html','public/app.js']);
   assert.equal((await request(id,'GET','valid')).status,409);
   assert.equal((await request(id,'POST','other',{passed:true})).status,403);
   assert.equal((await request(id,'POST','valid',{passed:true,browserRuntimeVerified:true,cases:[true]})).status,200);
  })();
  return {ok:true,status:204};
 }});
 const report=await run;await callback;
 assert.equal(report.passed,true);assert.equal(report.deliveryMode,'GITHUB_OFFLINE_CHROMIUM');assert.deepEqual(report.evidence,[{requirementId:'R1',name:'Add note',steps:2,passed:true}]);
 assert.equal((await request(id,'GET','valid')).status,404);
});
test('strict result verification and dispatch failures fail closed',async()=>{
 assert.equal(validatedBrowserResult({passed:true,browserRuntimeVerified:false,cases:[true]},plan).passed,false);
 assert.equal(validatedBrowserResult({passed:true,browserRuntimeVerified:true,cases:[]},plan).passed,false);
 assert.equal(validatedBrowserResult({passed:true,browserRuntimeVerified:true,cases:[1]},plan).failureCode,'GITHUB_INVALID_EVIDENCE');
 const report=await runGitHubBrowserGate({executor,projectId:'p',plan,env:{GITHUB_TOKEN:'test'},fetchImpl:async()=>({ok:false,status:403})});
 assert.equal(report.failureCode,'GITHUB_DISPATCH_AUTH');
});
test('OIDC validates RSA signature, exact workflow and job-specific audience',async()=>{
 const id='b'.repeat(64),now=Date.now(),{privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const jwk={...publicKey.export({format:'jwk'}),kid:'test'};
 const headers={alg:'RS256',kid:'test'};
 const claim={iss:'https://token.actions.githubusercontent.com',aud:'synapse-browser-qa:'+id,repository:'Naveen798933/Virtual-Company',repository_id:'1487985301',ref:'refs/heads/main',workflow_ref:'Naveen798933/Virtual-Company/.github/workflows/browser-qa.yml@refs/heads/main',event_name:'repository_dispatch',runner_environment:'github-hosted',run_id:'123',exp:Math.floor(now/1000)+100,nbf:Math.floor(now/1000)-1};
 const token=c=>{const p=[headers,c].map(obj=>Buffer.from(JSON.stringify(obj)).toString('base64url')).join('.');return p+'.'+sign('RSA-SHA256',Buffer.from(p),privateKey).toString('base64url');};
 const opts={now,fetchImpl:async()=>({ok:true,json:async()=>({keys:[jwk]})})};
 assert.deepEqual(await verifyRunnerToken(token(claim),id,opts),{runId:'123'});
 assert.equal(await verifyRunnerToken(token({...claim,ref:'refs/heads/other'}),id,opts),null);
 assert.equal(await verifyRunnerToken(token(claim),'c'.repeat(64),opts),null);
 assert.equal(await verifyRunnerToken(token(claim).split('.').slice(0,2).join('.')+'.AAAA',id,opts),null);
});
test('dynamic jobs include only allowed app files and reject external dependencies',async()=>{
 const files={'public/index.html':'<p>hello</p>','src/server/index.js':'export {};','src/model.js':'export {};','package.json':'{"type":"module"}','.env':'secret','tests/api.test.js':'test','src/../secret':'secret'};
 const dynamic={listFiles:()=>Object.keys(files),readFileSafely:(_,p)=>files[p]};
 let callback;
 const res=await runGitHubBrowserGate({executor:dynamic,projectId:'p',plan,env:{GITHUB_TOKEN:'test'},timeoutMs:2000,fetchImpl:async(_,o)=>{
   const id=JSON.parse(o.body).client_payload.job_id;
   callback=(async()=>{
     const get=await request(id,'GET','valid');
     assert.equal(get.body.entry,'src/server/index.js');
     assert.deepEqual(get.body.assets.map(a=>a.path),['public/index.html','src/server/index.js','src/model.js','package.json']);
     await request(id,'POST','valid',{passed:true,browserRuntimeVerified:true,cases:[true]});
   })();
   return {ok:true};
 }});
 await callback;assert.equal(res.passed,true);
 files['package.json']='{"dependencies":{"express":"*"}}';
 assert.equal((await runGitHubBrowserGate({executor:dynamic,projectId:'p',plan,env:{GITHUB_TOKEN:'test'}})).failureCode,'GITHUB_DEPENDENCIES_UNSUPPORTED');
});
