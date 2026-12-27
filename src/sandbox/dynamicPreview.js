import { Sandbox } from '@vercel/sandbox';
import crypto from 'node:crypto';
import path from 'node:path';
import { runnerOptions, runnerErrorLabel, copyWorkspace } from './vercelRunner.js';

const PORT = 3000;
const APP_PORT = 3001;
const TTL = 180_000;
export const PREVIEW_COOKIE = '__Host-synapse_preview';

// Never install packages or pass the platform's credentials to a generated program.
export function selectDynamicWorkspace(executor, projectId) {
  const all = copyWorkspace(executor, projectId);
  const manifest = all.find(f => f.path === 'workspace/package.json');
  if (!manifest) throw Error('Dynamic preview needs a package.json');
  const pkg = JSON.parse(manifest.content.toString('utf8'));
  if (Object.keys({...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies}).length)
    throw Error('Dynamic previews currently support dependency-free Node.js applications only');
  const entry = ['src/server.js', 'server.js', 'src/api.js'].find(f => {
    const code=all.find(a=>a.path==='workspace/'+f)?.content.toString('utf8');
    return code && /\b(?:createServer\s*\(|\.listen\s*\()/.test(code);
  });
  if (!entry) throw Error('No runnable Node HTTP server entry');
  const files=all.filter(f=>/^(workspace\/(?:public\/|src\/|package\.json$|server\.js$|index\.html$|app\.js$|style\.css$))/.test(f.path));
  return {entry, files};
}

// This trusted gateway is the only process listening on the exposed port.
// The app has no access to its root-owned file or preview credential.
export function gatewaySource({capability, origin, port=PORT, appPort=APP_PORT}) {
  return `import http from 'node:http';
import crypto from 'node:crypto';
const cap=${JSON.stringify(capability)}, origin=${JSON.stringify(origin)}, cookie=${JSON.stringify(PREVIEW_COOKIE)};
const MAX_BODY=262144, MAX_RESPONSE=2097152;
const security={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
 'content-security-policy':"sandbox allow-scripts allow-forms allow-same-origin; default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors https://virtual-company-backend.onrender.com"};
function same(a,b){a=Buffer.from(a||'');b=Buffer.from(b||'');return a.length===b.length&&crypto.timingSafeEqual(a,b);}
function reply(res,status,body,headers={}){res.writeHead(status,{...security,'content-type':'text/plain; charset=utf-8',...headers});res.end(body);}
http.createServer(async (req,res)=>{
 const method=req.method||'GET';
 let target;
 try{target=new URL(req.url,origin);if(!req.url.startsWith('/')||req.url.startsWith('//')||target.origin!==origin)return reply(res,400,'Invalid preview path');}catch{return reply(res,400,'Invalid preview path');}
 if(target.pathname.startsWith('/__synapse_launch/')){
   if(method!=='GET'||!same(target.pathname.slice('/__synapse_launch/'.length),cap))return reply(res,404,'Preview unavailable');
   return reply(res,303,'Preview authorized',{'location':'/','set-cookie':cookie+'='+cap+'; Path=/; Max-Age=180; HttpOnly; Secure; SameSite=None; Partitioned'});
 }
 const credential=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(cookie+'='))?.slice(cookie.length+1);
 if(!same(credential,cap))return reply(res,404,'Preview unavailable');
 if(!['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(method))return reply(res,405,'Method not supported');
 if(!['GET','HEAD','OPTIONS'].includes(method)&&(req.headers.origin&&req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site'))return reply(res,403,'Cross-origin mutation rejected');
 if(Number(req.headers['content-length']||0)>MAX_BODY)return reply(res,413,'Preview request too large');
 const buffers=[];let length=0;
 try{for await(const chunk of req){length+=chunk.length;if(length>MAX_BODY){reply(res,413,'Preview request too large');return;}buffers.push(chunk);}}catch{return;}
 const body=Buffer.concat(buffers);
 const headers={'host':'127.0.0.1:${appPort}'};
 for(const k of ['content-type','accept','accept-language'])if(req.headers[k])headers[k]=req.headers[k];
 if(body.length)headers['content-length']=String(body.length);
 const upstream=http.request({host:'127.0.0.1',port:${appPort},method,path:target.pathname+target.search,headers,timeout:5000},up=>{
   const chunks=[];let total=0,tooLarge=false;
   up.on('data',chunk=>{total+=chunk.length;if(total>MAX_RESPONSE){tooLarge=true;up.destroy();if(!res.headersSent)reply(res,502,'Preview response too large');}else chunks.push(chunk);});
   up.on('end',()=>{if(tooLarge||res.headersSent)return;const h={...security};
     for(const k of ['content-type','content-language'])if(up.headers[k])h[k]=up.headers[k];
     if(up.headers.location){const l=String(up.headers.location);if(!l.startsWith('/')||l.startsWith('//')||l.includes('\\\\'))return reply(res,502,'External redirects are disabled');h.location=l;}
     res.writeHead(up.statusCode||502,h);res.end(method==='HEAD'?undefined:Buffer.concat(chunks));});
   up.on('error',()=>{if(!res.headersSent)reply(res,502,'Preview backend response failed');});
 });
 upstream.on('timeout',()=>upstream.destroy());upstream.on('error',()=>{if(!res.headersSent)reply(res,502,'Preview backend unavailable');});
 upstream.end(body.length?body:undefined);
}).listen(${port},'0.0.0.0');`;
}

async function stageFiles(sandbox, files) {
  const dirs=new Set(['workspace']);
  for(const file of files){let dir=path.posix.dirname(file.path);while(dir!=='.'){dirs.add(dir);dir=path.posix.dirname(dir);}}
  for(const dir of [...dirs].sort((a,b)=>a.split('/').length-b.split('/').length))await sandbox.mkDir(dir);
  await sandbox.writeFiles(files);
}

export async function createDynamicPreview({executor,projectId,env=process.env,create=opts=>Sandbox.create(opts),fetcher=fetch}){
  const {entry,files}=selectDynamicWorkspace(executor,projectId);
  const cap=crypto.randomBytes(24).toString('hex');
  const root='/tmp/synapse-preview-'+crypto.randomBytes(12).toString('hex');
  const started=Date.now();
  let sandbox,stage='dynamic-create';
  try{
    sandbox=await create(runnerOptions(env,[PORT],TTL));
    const origin=new URL(sandbox.domain(PORT)).origin;
    if(new URL(origin).protocol!=='https:')throw Error('Invalid preview origin');
    stage='dynamic-upload';
    await stageFiles(sandbox,files);
    await sandbox.writeFiles([{path:'synapse-dynamic-gateway.mjs',content:Buffer.from(gatewaySource({capability:cap,origin}))}]);
    // Fail closed unless a distinct, unprivileged OS user can run the generated program.
    stage='dynamic-user-isolation';
    const setup=await sandbox.runCommand({cmd:'sh',args:['-c',
      'set -eu; test "$(id -u)" = 0; test "$(runuser -u nobody -- id -u)" != 0; '+
      'mkdir -m 755 '+root+'; mv workspace '+root+'/app; mv synapse-dynamic-gateway.mjs '+root+'/gateway.mjs; '+
      'chown root:root '+root+'/gateway.mjs; chmod 600 '+root+'/gateway.mjs; '+
      'chown -R nobody '+root+'/app; chmod -R u+rwX,go-rwx '+root+'/app; '+
      'runuser -u nobody -- test ! -r '+root+'/gateway.mjs'],sudo:true,timeoutMs:10000});
    if(setup.exitCode!==0)throw Error('VM user isolation check failed');
    stage='dynamic-gateway-start';
    await sandbox.runCommand({cmd:'node',args:[root+'/gateway.mjs'],sudo:true,detached:true});
    const url=origin+'/__synapse_launch/'+cap;
    // Bind and confirm the trusted gateway before starting any generated process.
    stage='dynamic-gateway-readiness';
    let gatewayReady=false;
    for(let i=0;i<12;i++){
      try{
        const launch=await fetcher(url,{redirect:'manual',signal:AbortSignal.timeout(2000)});
        gatewayReady=launch.status===303&&Boolean(launch.headers.get('set-cookie')?.includes(PREVIEW_COOKIE+'='));
        await launch.body?.cancel();if(gatewayReady)break;
      }catch{}
      await new Promise(r=>setTimeout(r,400));
    }
    if(!gatewayReady)throw Error('Protected gateway did not bind');
    stage='dynamic-app-start';
    await sandbox.runCommand({cmd:'sh',args:['-c','set -eu; cd '+root+'/app; NODE="$(command -v node)"; exec runuser -u nobody -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME='+root+'/app NODE_ENV=development HOST=127.0.0.1 PORT='+APP_PORT+' "$NODE" '+entry],sudo:true,detached:true});
    stage='dynamic-readiness';
    let ready=false;
    for(let i=0;i<16;i++){
      try{
        const launch=await fetcher(url,{redirect:'manual',signal:AbortSignal.timeout(2000)});
        const launched=launch.status===303&&launch.headers.get('set-cookie')?.includes(PREVIEW_COOKIE+'=');
        await launch.body?.cancel();
        if(launched){
          const page=await fetcher(origin+'/',{headers:{cookie:PREVIEW_COOKIE+'='+cap},redirect:'manual',signal:AbortSignal.timeout(2000)});
          ready=page.ok;await page.body?.cancel();if(ready)break;
        }
      }catch{}
      await new Promise(r=>setTimeout(r,500));
    }
    if(!ready)throw Error('Isolated Node backend did not respond');
    return {url,expiresAt:started+TTL-30000,stop:()=>sandbox.stop()};
  }catch(err){if(sandbox)await sandbox.stop().catch(()=>{});console.warn('[isolated-preview] '+runnerErrorLabel(err,stage));throw err;}
}
