import { Sandbox } from '@vercel/sandbox';
import crypto from 'node:crypto';
import path from 'node:path';

const MAX_FILES = 250;
const MAX_BYTES = 8 * 1024 * 1024;
const PREVIEW_PORT = 3000;
const PREVIEW_TTL = 180_000;

export function runnerErrorLabel(err, stage) {
  const safe = value => typeof value === 'number' || (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(value)) ? String(value) : '';
  const details=[safe(err?.name),safe(err?.status || err?.statusCode || err?.response?.status),safe(err?.code)].filter(Boolean);
  return stage + (details.length?' ('+details.join(', ')+')':'');
}

export function runnerConfigured(env = process.env) {
  return Boolean(env.VERCEL_TOKEN && env.VERCEL_TEAM_ID && env.VERCEL_PROJECT_ID);
}

export function runnerOptions(env = process.env, ports = [], timeout = 60_000) {
  if (!runnerConfigured(env)) throw new Error('Isolated Vercel runner is not configured');
  return { token: env.VERCEL_TOKEN, teamId: env.VERCEL_TEAM_ID, projectId: env.VERCEL_PROJECT_ID,
    image: 'vercel/sandbox/node:24', resources: { vcpus: 1 }, networkPolicy: 'deny-all',
    persistent: false, timeout, ports };
}

export function copyWorkspace(executor, projectId, previewOnly = false) {
  const result = [];
  let size = 0;
  for (const name of executor.listFiles(projectId)) {
    const clean = name.replaceAll('\\', '/');
    if (clean.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.') || ['node_modules','logs','reports'].includes(p))) continue;
    if (previewOnly && !/^(public\/|src\/|index\.html$|app\.(js|mjs)$|style\.css$)/.test(clean)) continue;
    if (previewOnly && !/\.(html|css|js|mjs|json|svg|png|jpe?g|webp|ico|woff2?)$/i.test(clean)) continue;
    const content = Buffer.from(executor.readFileSafely(projectId, name));
    size += content.length;
    if (result.length >= MAX_FILES || size > MAX_BYTES) throw new Error('Workspace exceeds isolated runner limits');
    result.push({ path: 'workspace/' + clean, content });
  }
  return result;
}

async function upload(sandbox, files) {
  const dirs = new Set(['workspace']);
  for (const f of files) {
    let dir = path.posix.dirname(f.path);
    while (dir !== '.') { dirs.add(dir); dir = path.posix.dirname(dir); }
  }
  for (const dir of [...dirs].sort((a,b) => a.split('/').length - b.split('/').length)) await sandbox.mkDir(dir);
  if (files.length) await sandbox.writeFiles(files);
}

export async function runInVercelSandbox({ executor, projectId, command, timeoutMs, maxOutputBytes, create = opts => Sandbox.create(opts), env = process.env }) {
  let sandbox;
  let stage = 'create';
  const began = Date.now();
  try {
    sandbox = await create(runnerOptions(env, [], Math.max(60_000, timeoutMs + 30_000)));
    stage = 'upload';
    await upload(sandbox, copyWorkspace(executor, projectId));
    stage = 'execute';
    const result = await sandbox.runCommand({cmd:'sh',args:['-c','cd /vercel/sandbox/workspace && '+command],timeoutMs});
    const [stdout,stderr] = await Promise.all([result.stdout(),result.stderr()]);
    return { exitCode: result.exitCode, stdout: String(stdout).slice(0,maxOutputBytes), stderr: String(stderr).slice(0,maxOutputBytes), durationMs:Date.now()-began, timedOut:result.exitCode===124 || result.exitCode===137 };
  } catch(err) {
    const reason=runnerErrorLabel(err,stage);
    console.warn('[isolated-runner] '+reason);
    return { exitCode:126, stdout:'',stderr:'Isolated Vercel execution unavailable at '+reason+'; host fallback blocked.',durationMs:Date.now()-began,timedOut:false };
  } finally {
    if (sandbox) await sandbox.stop().catch(()=>{});
  }
}

// Trusted static file server. Never imports or executes generated server code.
function staticPreviewServer(cap, names, entry) {
  return `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('./workspace/',import.meta.url));
const cap = ${JSON.stringify(cap)};
const allowed = new Set(${JSON.stringify(names)});
const entry = ${JSON.stringify(entry)};
const mime={html:'text/html; charset=utf-8',css:'text/css; charset=utf-8',js:'application/javascript; charset=utf-8',mjs:'application/javascript; charset=utf-8',json:'application/json',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',ico:'image/x-icon',woff:'font/woff',woff2:'font/woff2'};
http.createServer((req,res)=>{
  const deny=(status)=>{res.writeHead(status,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.end('Preview resource unavailable');};
  if(req.method!=='GET'&&req.method!=='HEAD') return deny(405);
  const url=new URL(req.url,'http://localhost');
  const prefix='/'+cap+'/';
  if(!url.pathname.startsWith(prefix)) return deny(404);
  let file; try{file=decodeURIComponent(url.pathname.slice(prefix.length));}catch{return deny(400);}
  if(!file) file=entry;
  if(!allowed.has(file)) return deny(404);
  const ext=file.split('.').pop().toLowerCase();
  res.writeHead(200,{'Content-Type':mime[ext]||'application/octet-stream','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-store',
    'Content-Security-Policy':"sandbox allow-scripts allow-forms allow-same-origin; default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors https://virtual-company-backend.onrender.com"});
  if(req.method==='HEAD') return res.end();
  fs.createReadStream(path.join(root,file)).on('error',()=>res.destroy()).pipe(res);
}).listen(3000,'0.0.0.0');`;
}

export async function createIsolatedPreview({executor,projectId,create = opts => Sandbox.create(opts),env=process.env,fetcher=fetch}) {
  const files=copyWorkspace(executor,projectId,true);
  const names=files.map(f=>f.path.slice('workspace/'.length));
  const entry=names.includes('public/index.html')?'public/index.html':names.includes('index.html')?'index.html':null;
  if(!entry) throw new Error('No generated static HTML entry point');
  const capability=crypto.randomBytes(24).toString('hex');
  let sandbox; let stage='preview-create';
  try {
    sandbox=await create(runnerOptions(env,[PREVIEW_PORT],PREVIEW_TTL));
    stage='preview-upload';
    await upload(sandbox, files);
    await sandbox.writeFiles([{path:'synapse-preview.mjs',content:Buffer.from(staticPreviewServer(capability,names,entry))}]);
    stage='preview-start';
    await sandbox.runCommand({cmd:'node',args:['/vercel/sandbox/synapse-preview.mjs'],detached:true});
    stage='preview-readiness';
    const url=sandbox.domain(PREVIEW_PORT).replace(/\/$/,'')+'/'+capability+'/'+entry;
    if (new URL(url).protocol !== 'https:') throw new Error('Invalid sandbox preview origin');
    let ready=false;
    for (let i=0;i<12;i++) {
      try {const response=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(2000)});if(response.ok){ready=true;await response.body?.cancel();break;}await response.body?.cancel();}catch{}
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    if (!ready) throw new Error('Isolated preview did not respond');
    return { url, expiresAt:Date.now()+PREVIEW_TTL-45_000, stop:()=>sandbox.stop() };
  } catch(err) { if(sandbox) await sandbox.stop().catch(()=>{});console.warn('[isolated-preview] '+runnerErrorLabel(err,stage));throw err; }
}
