import { Sandbox } from '@vercel/sandbox';
import path from 'node:path';
import { copyWorkspace, runnerOptions, runnerErrorLabel } from '../sandbox/vercelRunner.js';

const TOOL = 'qa-toolchain';
const APP = '/tmp/synapse-qa-app';
const URL = 'http://127.0.0.1:3001/';
const BROWSER_PACKAGES = ['playwright-core@1.66.1','@sparticuz/chromium@158.0.1'];
// Official package/CDN and signed Ubuntu system repositories only, before project upload.
export const BROWSER_INSTALL_HOSTS = ['registry.npmjs.org','cdn.playwright.dev','playwright.download.prss.microsoft.com','playwright.azureedge.net','archive.ubuntu.com','security.ubuntu.com','ports.ubuntu.com'];
const BROWSER_ENV = {PLAYWRIGHT_BROWSERS_PATH:'0'};
const BROWSER_CLI = TOOL+'/node_modules/playwright-core/cli.js';
const APT_HTTPS = 'for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do if [ -f "$f" ]; then sed -i -e "s|http://archive.ubuntu.com|https://archive.ubuntu.com|g" -e "s|http://security.ubuntu.com|https://security.ubuntu.com|g" -e "s|http://ports.ubuntu.com|https://ports.ubuntu.com|g" "$f"; fi; done';
// The exact same browser configuration is used in the trusted probe and real QA.
export const browserLaunchSource=String.raw`
async function launchBrowser(){
  const {chromium:playwright}=await import('playwright-core');
  if(process.env.SYNAPSE_QA_CHROMIUM==='official'){
    return playwright.launch({args:['--no-proxy-server'],headless:true});
  }
  const {default:chromium}=await import('@sparticuz/chromium');
  const executablePath=await chromium.executablePath();
  // A normal microVM does not need Lambda's single-process browser mode.
  const args=chromium.args.filter(arg=>arg!=='--single-process');
  return playwright.launch({executablePath,args:[...args,'--no-proxy-server'],headless:true});
}
function summarizeBrowserError(error){
  const msg=String(error?.message||error);
  const details=msg.split('\n').filter(line=>/\[err\]|error while loading shared libraries|fatal error|permission denied|signal=SIG/i.test(line)).slice(-3).join(' ').slice(0,350);
  return msg.split('\n')[0].slice(0,250)+(details?' | '+details:'');
}
`;
export const browserProbeSource=browserLaunchSource+String.raw`
let browser;
try {
  browser=await launchBrowser();
  for(const viewport of [{width:1280,height:800},{width:390,height:844}]){
    const context=await browser.newContext({viewport});
    const page=await context.newPage();
    await page.setContent('<button id="test">QA</button>');
    await page.locator('#test').click({timeout:3000});
    await context.close();
  }
  console.log('SYNAPSE_BROWSER_PROBE_OK');
}catch(err){console.log('SYNAPSE_BROWSER_PROBE_FAILED '+summarizeBrowserError(err));process.exitCode=1}
finally{if(browser)await browser.close().catch(()=>{});}
`;
export const browserRunnerSource = browserLaunchSource+String.raw`
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
let plan=[];
const origin='http://127.0.0.1:3001/';
const failures=[], evidence=[];
let browser, staticHttpServer, launched=false;
try {
  plan=JSON.parse(await fs.readFile(new URL('./plan.json',import.meta.url),'utf8'));
  if(process.env.SYNAPSE_QA_STATIC==='1'){
    const {startStaticServer}=await import('./static.mjs');
    staticHttpServer=await startStaticServer(fileURLToPath(new URL('../workspace/public',import.meta.url)).replace(/\/$/,''));
  }
  browser=await launchBrowser();
  launched=true;
  for (const viewport of [{width:1280,height:800},{width:390,height:844}]) {
    const context=await browser.newContext({viewport,serviceWorkers:'block'});
    await context.route('**/*', async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==new URL(origin).origin) return route.abort();
      return route.continue();
    });
    const page=await context.newPage();
    page.setDefaultTimeout(3500);
    page.on('pageerror',e=>failures.push('Page error: '+e.message.slice(0,220)));
    page.on('console',m=>{if(m.type()==='error')failures.push('Console error: '+m.text().slice(0,200));});
    page.on('requestfailed',r=>{if(!r.url().endsWith('/favicon.ico'))failures.push('Failed request: '+r.url().slice(0,200));});
    page.on('response',r=>{if(r.status()>=400&&['document','script','stylesheet','image','font'].includes(r.request().resourceType())&&!r.url().endsWith('/favicon.ico'))failures.push('Asset HTTP '+r.status()+': '+r.url().slice(0,200));});
    const response=await page.goto(origin,{waitUntil:'load',timeout:12000});
    if(!response?.ok())throw Error('Browser navigation failed');
    await page.locator('body').waitFor({state:'visible'});
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+4);
    if(overflow)failures.push('Page horizontal overflow at width '+viewport.width);
    if(viewport.width===1280){
      for(const test of plan){
        try{
          for(const step of test.steps){
            const l=step.selector?page.locator(step.selector):null;
            switch(step.action){
              case 'fill':await l.fill(step.value);break;
              case 'click':await l.click();break;
              case 'check':await l.check();break;
              case 'reload':await page.reload({waitUntil:'load'});break;
              case 'assertVisible':await l.waitFor({state:'visible'});break;
              case 'assertText':await page.waitForFunction(({selector,value})=>[...document.querySelectorAll(selector)].some(el=>el.getClientRects().length&&el.innerText.includes(value)),{selector:step.selector,value:step.value},{timeout:3500});break;
              case 'assertCount':await page.waitForFunction(({selector,value})=>document.querySelectorAll(selector).length===value,{selector:step.selector,value:step.value},{timeout:3500});break;
              case 'assertValue':await page.waitForFunction(({selector,value})=>document.querySelector(selector)?.value===value,{selector:step.selector,value:step.value},{timeout:3500});break;
              case 'assertChecked':await page.waitForFunction(({selector,value})=>document.querySelector(selector)?.checked===value,{selector:step.selector,value:step.value},{timeout:3500});break;
              default:throw Error('Unknown action');
            }
          }
          evidence.push({requirementId:test.requirementId,name:test.name,passed:true,steps:test.steps.length});
        }catch(e){evidence.push({requirementId:test.requirementId,name:test.name,passed:false,reason:String(e.message).slice(0,300)});failures.push('Browser case '+test.name+' failed: '+String(e.message).slice(0,220));}
      }
    }
    await context.close();
  }
}catch(e){failures.push('Browser runtime: '+summarizeBrowserError(e));}
finally{if(browser)await browser.close().catch(()=>{});if(staticHttpServer){staticHttpServer.closeAllConnections();await new Promise(resolve=>staticHttpServer.close(resolve));}}
const result={browserRuntimeVerified:launched,passed:failures.length===0&&evidence.length===plan.length&&evidence.every(x=>x.passed),evidence,failures:failures.slice(0,20)};
console.log('SYNAPSE_BROWSER_RESULT '+JSON.stringify(result));
process.exitCode=result.passed?0:1;
`;

export const staticServerSource=String.raw`
import http from 'node:http';import fs from 'node:fs/promises';import path from 'node:path';
export async function startStaticServer(root,port=3001){
const server=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost');const target=path.resolve(root,'.'+decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));if(!target.startsWith(root+'/'))throw Error();const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'};const body=await fs.readFile(target);res.writeHead(200,{'Content-Type':mime[path.extname(target)]||'application/octet-stream'});res.end(body);}catch{if(!res.headersSent)res.writeHead(404);res.end('Not found');}});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
return server;
}
`;

let activeBrowserGates=0;
export async function runIsolatedBrowserGate({executor,projectId,plan,create=opts=>Sandbox.create(opts),env=process.env}) {
  if (!plan?.length) return {passed:false,browserRuntimeVerified:false,evidence:[],failures:['No declarative browser tests supplied']};
  if (activeBrowserGates>=1) return {passed:false,browserRuntimeVerified:false,evidence:[],failures:['Browser QA capacity reached; retry the build']};
  activeBrowserGates++;
  let sandbox,stage='create';
  const fail=reason=>({passed:false,browserRuntimeVerified:false,evidence:[],failures:[reason]});
  try{
    // Install only pinned trusted browser tooling before any generated code enters the VM.
    sandbox=await create({...runnerOptions(env,[],300_000),networkPolicy:{allow:BROWSER_INSTALL_HOSTS}});
    stage='browser-toolchain';
    const install=await sandbox.runCommand({cmd:'npm',args:['install','--prefix',TOOL,'--ignore-scripts','--no-audit','--no-fund','--save-exact','--registry=https://registry.npmjs.org',...BROWSER_PACKAGES],timeoutMs:100_000});
    if(install.exitCode!==0)return fail('Browser toolchain installation failed');
    stage='browser-probe';
    let browserMode='packaged';
    const probe=mode=>sandbox.runCommand({cmd:'sh',args:['-c','cd '+TOOL+' && exec node --input-type=module -e "$1"','qa-probe',browserProbeSource],env:{...BROWSER_ENV,SYNAPSE_QA_CHROMIUM:mode},timeoutMs:35_000});
    const probePassed=async result=>result.exitCode===0&&String(await result.stdout()).includes('SYNAPSE_BROWSER_PROBE_OK');
    let packaged=await probe(browserMode);
    if(!await probePassed(packaged)){
      stage='browser-system-dependencies';
      // Install system libraries only if the bundled browser fails its real launch probe.
      const deps=await sandbox.runCommand({cmd:'sh',args:['-c','set -eu; '+APT_HTTPS+'; node '+BROWSER_CLI+' install-deps chromium'],sudo:true,timeoutMs:100_000});
      // Even an interrupted install can leave the needed packages usable. The second
      // real probe, not the apt exit status, decides whether it is safe to proceed.
      stage='browser-probe-after-dependencies';
      const reprobe=await probe(browserMode);
      if(await probePassed(reprobe))packaged=reprobe;
      else if(deps.exitCode!==0){
        const detail=String(await reprobe.stdout()).split('\n').find(l=>l.startsWith('SYNAPSE_BROWSER_PROBE_FAILED '))?.slice(29,629)||'exit '+reprobe.exitCode;
        return fail('Browser probe failed after dependency install (exit '+deps.exitCode+'): '+detail);
      }else packaged=reprobe;
    }
    if(!await probePassed(packaged)){
      const message=String(await packaged.stdout()).split('\n').find(l=>l.startsWith('SYNAPSE_BROWSER_PROBE_FAILED '))?.slice(29,629)||'exit '+packaged.exitCode;
      stage='browser-binary-fallback';
      const binary=await sandbox.runCommand({cmd:'node',args:[BROWSER_CLI,'install','chromium','--only-shell','--no-progress'],env:BROWSER_ENV,timeoutMs:80_000});
      if(binary.exitCode!==0)return fail('Packaged Chromium probe failed: '+message+'; official download failed (exit '+binary.exitCode+')');
      browserMode='official';
      stage='official-browser-probe';
      const official=await probe(browserMode);
      if(!await probePassed(official)){
        const details=String(await official.stdout()).split('\n').find(l=>l.startsWith('SYNAPSE_BROWSER_PROBE_FAILED '))?.slice(29,629)||'exit '+official.exitCode;
        return fail('Both Chromium launch probes failed: '+message+'; '+details);
      }
    }
    stage='deny-egress';
    await sandbox.update({networkPolicy:'deny-all'});
    // No generated source, credentials or package scripts were present during network provisioning.
    stage='upload';
    const files=copyWorkspace(executor,projectId).filter(f=>/^workspace\/(?:public\/|src\/|package\.json$)/.test(f.path));
    if(!files.some(f=>f.path==='workspace/public/index.html'))return fail('Generated public/index.html is missing');
    const dirs=new Set(['workspace']);
    for(const f of files){let p=path.posix.dirname(f.path);while(p!=='.'){dirs.add(p);p=path.posix.dirname(p);}}
    for(const d of [...dirs].sort((a,b)=>a.split('/').length-b.split('/').length))await sandbox.mkDir(d);
    await sandbox.writeFiles(files);
    await sandbox.writeFiles([{path:'qa-toolchain/runner.mjs',content:Buffer.from(browserRunnerSource)},{path:'qa-toolchain/plan.json',content:Buffer.from(JSON.stringify(plan))},{path:'qa-toolchain/static.mjs',content:Buffer.from(staticServerSource)}]);
    const dynamic=files.some(f=>f.path==='workspace/src/server.js');
    // Static output is served by the trusted browser runner itself. No generated
    // JS runs as Node; browser code only executes inside isolated Chromium.
    // Dynamic apps still execute as an unprivileged OS user.
    if(dynamic){
      stage='os-isolation';
      const setup=await sandbox.runCommand({cmd:'sh',args:['-c','set -eu; test "$(id -u)" = 0; test "$(runuser -u nobody -- id -u)" != 0; chmod 700 '+TOOL+'; mv workspace '+APP+'; chown -R nobody '+APP+'; chmod -R u+rwX,go-rwx '+APP+'; runuser -u nobody -- test ! -r '+TOOL+'/runner.mjs'],sudo:true,timeoutMs:10000});
      if(setup.exitCode!==0)return fail('Browser and application OS-user isolation failed');
      stage='application-start';
      const command=await sandbox.runCommand({cmd:'sh',args:['-c','set -eu; cd '+APP+'; NODE="$(command -v node)"; exec runuser -u nobody -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME='+APP+' NODE_ENV=development HOST=127.0.0.1 PORT=3001 "$NODE" src/server.js'],sudo:true,detached:true});
      stage='readiness';
      const ready=await sandbox.runCommand({cmd:'node',args:['-e','const http=require("node:http"); (async()=>{for(let i=0;i<24;i++){if(await new Promise(resolve=>{const r=http.get("'+URL+'",res=>{res.resume();resolve(res.statusCode>=200&&res.statusCode<300)});r.on("error",()=>resolve(false));r.setTimeout(500,()=>r.destroy());}))return;await new Promise(r=>setTimeout(r,400));}process.exitCode=1;})()'],timeoutMs:15000});
      if(ready.exitCode!==0)return fail('Generated dynamic application did not start (readiness exit '+ready.exitCode+(typeof command.exitCode==='number'?', server exit '+command.exitCode:'')+')');
    }
    stage='browser-execution';
    const result=await sandbox.runCommand({cmd:'node',args:[TOOL+'/runner.mjs'],env:{...BROWSER_ENV,SYNAPSE_QA_CHROMIUM:browserMode,SYNAPSE_QA_STATIC:dynamic?'0':'1'},timeoutMs:70_000});
    const stdout=String(await result.stdout());
    const marker=stdout.split('\n').findLast(l=>l.startsWith('SYNAPSE_BROWSER_RESULT '));
    if(!marker){
      const stderr=String(await result.stderr().catch(()=>''));
      // Only expose classified runtime errors, never raw stderr from a child process.
      const knownCodes=['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ERR_INVALID_ARG_TYPE','ERR_UNKNOWN_FILE_EXTENSION','EACCES','ENOENT','ENOMEM','EADDRINUSE','SIGKILL','SIGSEGV','SyntaxError','TypeError','ReferenceError'];
      const code=knownCodes.find(token=>stderr.includes(token));
      const library=/error while loading shared libraries/i.test(stderr)?'missing Chromium shared library':null;
      return fail('Browser process did not produce verification evidence (exit '+result.exitCode+(code||library?', '+(code||library):'')+')');
    }
    const report=JSON.parse(marker.slice('SYNAPSE_BROWSER_RESULT '.length));
    return {...report,passed:result.exitCode===0&&report.passed===true};
  }catch(err){return fail('Isolated browser unavailable at '+runnerErrorLabel(err,stage));}
  finally{if(sandbox)await sandbox.stop().catch(()=>{});activeBrowserGates--;}
}
