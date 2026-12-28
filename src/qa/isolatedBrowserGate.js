import { Sandbox } from '@vercel/sandbox';
import path from 'node:path';
import { copyWorkspace, runnerOptions, runnerErrorLabel } from '../sandbox/vercelRunner.js';

const TOOL = '/vercel/sandbox/qa-toolchain';
const APP = '/tmp/synapse-qa-app';
const URL = 'http://127.0.0.1:3001/';
const BROWSER_PACKAGES = ['playwright-core@1.66.1','@sparticuz/chromium@158.0.1'];
export const browserRunnerSource = String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import {chromium as playwright} from 'playwright-core';
import chromium from '@sparticuz/chromium';
const plan=JSON.parse(await fs.readFile(new URL('./plan.json',import.meta.url),'utf8'));
const origin='http://127.0.0.1:3001/';
const staticMode=process.argv[2]==='static';
const root='/vercel/sandbox/workspace/public';
const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.ico':'image/x-icon','.woff2':'font/woff2','.woff':'font/woff'};
const failures=[], evidence=[];
let browser, launched=false;
try {
  browser=await playwright.launch({executablePath:await chromium.executablePath(),args:chromium.args,headless:true});
  launched=true;
  for (const viewport of [{width:1280,height:800},{width:390,height:844}]) {
    const context=await browser.newContext({viewport,serviceWorkers:'block'});
    await context.route('**/*', async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==new URL(origin).origin) return route.abort();
      if(!staticMode)return route.continue();
      // Real Chromium loads the exact isolated source bytes. A dependency-free
      // static app requires no detached process or loopback HTTP service.
      // Only the generated public directory is visible through the route.
      const method=route.request().method();
      if(method!=='GET'&&method!=='HEAD')return route.fulfill({status:405,body:'Method not allowed'});
      try {
        const target=path.resolve(root,'.'+decodeURIComponent(u.pathname==='/'?'/index.html':u.pathname));
        if(!target.startsWith(root+'/'))throw Error('outside public directory');
        const body=await fs.readFile(target);
        return route.fulfill({status:200,contentType:mime[path.extname(target)]||'application/octet-stream',body:method==='HEAD'?Buffer.alloc(0):body});
      }catch{return route.fulfill({status:404,body:'Not found'});}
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
}catch(e){failures.push('Browser runtime: '+String(e.message).slice(0,250));}
finally{if(browser)await browser.close().catch(()=>{});}
const result={browserRuntimeVerified:launched,deliveryMode:staticMode?'ISOLATED_STATIC_ASSETS':'ISOLATED_LOOPBACK_HTTP',passed:failures.length===0&&evidence.length===plan.length&&evidence.every(x=>x.passed),evidence,failures:failures.slice(0,20)};
console.log('SYNAPSE_BROWSER_RESULT '+JSON.stringify(result));
process.exitCode=result.passed?0:1;
`;

let activeBrowserGates=0;
export async function runIsolatedBrowserGate({executor,projectId,plan,create=opts=>Sandbox.create(opts),env=process.env}) {
  if (!plan?.length) return {passed:false,browserRuntimeVerified:false,evidence:[],failureCode:'NO_PLAN',failures:['No declarative browser tests supplied']};
  if (activeBrowserGates>=1) return {passed:false,browserRuntimeVerified:false,evidence:[],failureCode:'CAPACITY',failures:['Browser QA capacity reached; retry the build']};
  activeBrowserGates++;
  let sandbox,stage='create';
  const fail=reason=>({passed:false,browserRuntimeVerified:false,evidence:[],failureCode:stage.toUpperCase().replaceAll('-','_'),failures:[reason]});
  try{
    // Install only pinned trusted browser tooling before any generated code enters the VM.
    sandbox=await create({...runnerOptions(env,[],240_000),networkPolicy:{allow:['registry.npmjs.org']}});
    stage='browser-toolchain';
    const install=await sandbox.runCommand({cmd:'npm',args:['install','--prefix',TOOL,'--ignore-scripts','--no-audit','--no-fund','--save-exact','--registry=https://registry.npmjs.org',...BROWSER_PACKAGES],timeoutMs:100_000});
    if(install.exitCode!==0)return fail('Browser toolchain installation failed');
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
    await sandbox.writeFiles([{path:'qa-toolchain/runner.mjs',content:Buffer.from(browserRunnerSource)},{path:'qa-toolchain/plan.json',content:Buffer.from(JSON.stringify(plan))}]);
    const dynamic=files.some(f=>f.path==='workspace/src/server.js');
    if(dynamic){
      stage='os-isolation';
      const setup=await sandbox.runCommand({cmd:'sh',args:['-c','set -eu; test "$(id -u)" = 0; test "$(runuser -u nobody -- id -u)" != 0; chmod 700 '+TOOL+'; mv /vercel/sandbox/workspace '+APP+'; chown -R nobody '+APP+'; chmod -R u+rwX,go-rwx '+APP+'; runuser -u nobody -- test ! -r '+TOOL+'/runner.mjs'],sudo:true,timeoutMs:10000});
      if(setup.exitCode!==0)return fail('Browser and application OS-user isolation failed');
      stage='application-start';
      const nodePath=await sandbox.runCommand({cmd:'sh',args:['-c','command -v node'],timeoutMs:5000});
      const node=String(await nodePath.stdout()).trim();
      if(nodePath.exitCode!==0||!/^\/[A-Za-z0-9_/.+-]+$/.test(node))return fail('Node executable unavailable');
      await sandbox.runCommand({cmd:'sh',args:['-c','set -eu; cd '+APP+'; exec runuser -u nobody -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME='+APP+' NODE_ENV=development HOST=127.0.0.1 PORT=3001 "$1" src/server.js','sh',node],sudo:true,detached:true});
      stage='readiness';
      const ready=await sandbox.runCommand({cmd:'node',args:['-e','(async()=>{for(let i=0;i<24;i++){try{if((await fetch("'+URL+'",{signal:AbortSignal.timeout(500)})).ok)return;}catch{}await new Promise(r=>setTimeout(r,400));}process.exitCode=1;})()'],timeoutMs:15000});
      if(ready.exitCode!==0)return fail('Generated application did not start');
    }
    stage='browser-execution';
    const result=await sandbox.runCommand({cmd:'node',args:[TOOL+'/runner.mjs',dynamic?'dynamic':'static'],timeoutMs:70_000});
    const stdout=String(await result.stdout());
    const marker=stdout.split('\n').findLast(l=>l.startsWith('SYNAPSE_BROWSER_RESULT '));
    if(!marker)return fail('Browser process did not produce verification evidence');
    const report=JSON.parse(marker.slice('SYNAPSE_BROWSER_RESULT '.length));
    const passed=result.exitCode===0&&report.passed===true;
    return {...report,passed,failureCode:passed?null:report.browserRuntimeVerified===true?'BROWSER_ASSERTIONS':'BROWSER_LAUNCH'};
  }catch(err){return fail('Isolated browser unavailable at '+runnerErrorLabel(err,stage));}
  finally{if(sandbox)await sandbox.stop().catch(()=>{});activeBrowserGates--;}
}
