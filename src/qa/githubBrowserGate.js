import { createPublicKey,randomBytes,verify } from 'node:crypto';
const REPO='Naveen798933/Virtual-Company';
const REPO_ID='1487985301';
const ISSUER='https://token.actions.githubusercontent.com';
const WORKFLOW='.github/workflows/browser-qa.yml';
const jobs=new Map();
let keys,keysUntil=0;
const fail=code=>({passed:false,browserRuntimeVerified:false,evidence:[],failureCode:code,failures:['GitHub isolated browser unavailable: '+code]});
export async function verifyRunnerToken(token,id,{fetchImpl=fetch,now=Date.now()}={}){
 try{
   if(typeof token!=='string'||token.length>16000||!/^[a-f0-9]{64}$/.test(id))return null;
   const parts=token.split('.');if(parts.length!==3)return null;
   const h=JSON.parse(Buffer.from(parts[0],'base64url')),c=JSON.parse(Buffer.from(parts[1],'base64url'));
   if(h.alg!=='RS256'||typeof h.kid!=='string'||c.iss!==ISSUER||c.aud!=='synapse-browser-qa:'+id||c.repository!==REPO||String(c.repository_id)!==REPO_ID||c.ref!=='refs/heads/main'||c.workflow_ref!==REPO+'/'+WORKFLOW+'@refs/heads/main'||c.event_name!=='repository_dispatch'||c.runner_environment!=='github-hosted'||!/^[0-9]+$/.test(String(c.run_id))||!Number.isFinite(c.exp)||c.exp*1000<=now||!Number.isFinite(c.nbf)||c.nbf*1000>now+30000)return null;
   if(!keys||keysUntil<now||!keys.some(k=>k.kid===h.kid)){
     const r=await fetchImpl(ISSUER+'/.well-known/jwks',{redirect:'error',signal:AbortSignal.timeout(8000)});
     if(!r.ok)return null;
     keys=(await r.json()).keys;keysUntil=now+300000;
   }
   const key=keys.find(k=>k.kid===h.kid&&k.kty==='RSA');if(!key)return null;
   if(!verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),createPublicKey({key,format:'jwk'}),Buffer.from(parts[2],'base64url')))return null;
   return {runId:String(c.run_id)};
 }catch{return null;}
}
export function validatedBrowserResult(raw,plan){
 if(!raw||typeof raw.browserRuntimeVerified!=='boolean'||typeof raw.passed!=='boolean'||!Array.isArray(raw.cases)||raw.cases.length>plan.length||raw.cases.some(v=>typeof v!=='boolean'))return fail('GITHUB_INVALID_EVIDENCE');
 const passed=raw.browserRuntimeVerified&&raw.passed&&raw.cases.length===plan.length&&plan.length>0&&raw.cases.every(Boolean);
 return {passed,browserRuntimeVerified:raw.browserRuntimeVerified,evidence:raw.cases.map((passed,i)=>({requirementId:plan[i].requirementId,name:plan[i].name,steps:plan[i].steps.length,passed})),deliveryMode:'GITHUB_OFFLINE_CHROMIUM',failureCode:passed?null:raw.failureCode==='APPLICATION_START'?'APPLICATION_START':raw.browserRuntimeVerified?'BROWSER_ASSERTIONS':'GITHUB_BROWSER_LAUNCH',failures:passed?[]:['Offline browser did not verify every assertion']};
}
export async function runGitHubBrowserGate({executor,projectId,plan,env=process.env,fetchImpl=fetch,timeoutMs=240000}){
 if(!env.GITHUB_TOKEN)return fail('GITHUB_QA_NOT_CONFIGURED');
 if(!plan?.length)return fail('NO_PLAN');
 if(jobs.size)return fail('CAPACITY');
 const files=executor.listFiles(projectId);
 const safePath=name=>typeof name==='string'&&name.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!p.startsWith('.')&&!p.includes('\\')&&!['node_modules','reports','logs'].includes(p));
 const entries=['src/server.js','src/server/index.js'].filter(name=>files.includes(name));
 if(entries.length>1)return fail('GITHUB_BACKEND_ENTRY');
 const entry=entries[0]||null;
 if(!entry&&files.some(name=>typeof name==='string'&&name.startsWith('src/server/')))return fail('GITHUB_BACKEND_ENTRY');
 if(entry&&files.includes('package.json')){
   try{const manifest=JSON.parse(String(executor.readFileSafely(projectId,'package.json')));
     if(['dependencies','devDependencies','optionalDependencies','peerDependencies'].some(k=>Object.keys(manifest[k]||{}).length))return fail('GITHUB_DEPENDENCIES_UNSUPPORTED');
   }catch{return fail('GITHUB_BACKEND_ENTRY');}
 }
 const names=files.filter(name=>safePath(name)&&(name.startsWith('public/')||(entry&&(name.startsWith('src/')||name.startsWith('db/')||name==='package.json'))));
 if(names.length>250)return fail('GITHUB_PAYLOAD_LIMIT');
 const assets=[];let size=0;
 for(const path of names){
   const bytes=Buffer.from(executor.readFileSafely(projectId,path));size+=bytes.length;
   if(size>1_200_000)return fail('GITHUB_PAYLOAD_LIMIT');
   assets.push({path,content:bytes.toString('base64')});
 }
 if(!assets.some(a=>a.path==='public/index.html'))return fail('UPLOAD');
 const payload=JSON.stringify({assets,plan,entry});
 if(Buffer.byteLength(payload)>2_000_000)return fail('GITHUB_PAYLOAD_LIMIT');
 const id=randomBytes(32).toString('hex');
 let resolve;
 const completion=new Promise(r=>{resolve=r});
 const job={payload,plan,resolve,expires:Date.now()+timeoutMs,runId:null,claimed:false,done:false};
 jobs.set(id,job);
 let timer;
 try{
   const res=await fetchImpl('https://api.github.com/repos/'+REPO+'/dispatches',{method:'POST',headers:{Authorization:'Bearer '+env.GITHUB_TOKEN,Accept:'application/vnd.github+json','Content-Type':'application/json','User-Agent':'Synapse-QA'},body:JSON.stringify({event_type:'synapse-browser-qa',client_payload:{job_id:id}}),redirect:'error',signal:AbortSignal.timeout(15000)});
   if(!res.ok)return fail('GITHUB_DISPATCH_'+(res.status===401||res.status===403?'AUTH':res.status===404?'NOT_FOUND':'FAILED'));
   return await Promise.race([completion,new Promise(r=>{timer=setTimeout(()=>r(fail('GITHUB_QA_TIMEOUT')),timeoutMs)})]);
 }catch{return fail('GITHUB_DISPATCH_FAILED');}
 finally{clearTimeout(timer);jobs.delete(id);}
}
// Before normal session authentication: exact path, OIDC proof and one-time job claim.
export async function handleGitHubBrowserRequest(req,res,id,{verifyToken=verifyRunnerToken}={}){
 const end=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
 const job=jobs.get(id);
 if(!job||job.expires<Date.now()||job.done)return end(404,{error:'Job unavailable'});
 const actor=await verifyToken(String(req.headers.authorization||'').replace(/^Bearer /,''),id);
 if(!actor||job.done||job.expires<Date.now())return end(403,{error:'Unauthorized runner'});
 if(req.method==='GET'){
   if(job.claimed)return end(409,{error:'Job already claimed'});
   job.claimed=true;job.runId=actor.runId;
   res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(job.payload);job.payload=null;return;
 }
 if(req.method==='POST'&&job.claimed&&job.runId===actor.runId){
   let size=0;const chunks=[];
   try{for await(const chunk of req){size+=chunk.length;if(size>16384)return end(413,{error:'Result too large'});chunks.push(chunk);}
     if(job.done)return end(409,{error:'Job already completed'});
     const result=validatedBrowserResult(JSON.parse(Buffer.concat(chunks)),job.plan);
     job.done=true;job.resolve(result);return end(200,{accepted:true});
   }catch{return end(400,{error:'Invalid result'});}
 }
 return end(403,{error:'Unauthorized runner'});
}
export async function runPreferredBrowserGate(args){
 return runGitHubBrowserGate(args);
}
