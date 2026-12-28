// Trusted worker. Only declarative tests and public assets enter the offline browser container.
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const payload=JSON.parse(await readFile('/input/payload.json','utf8'));
const result={browserRuntimeVerified:false,passed:false,cases:[],diagnostics:[]};
const dynamic=payload.mode==='dynamic';
const origin=dynamic?'http://127.0.0.1:3001':'http://synapse.invalid';
const assets=new Map((payload.assets||[]).map(a=>[a.path,Buffer.from(a.content,'base64')]));
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.ico':'image/x-icon','.woff2':'font/woff2'};
let browser;
try {
  browser=await chromium.launch({headless:true});
  result.browserRuntimeVerified=true;
  if(dynamic){
    let ready=false;
    for(let i=0;i<25;i++){try{if((await fetch(origin,{signal:AbortSignal.timeout(500)})).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,300));}
    if(!ready){result.failureCode='APPLICATION_START';throw Error('Application did not start');}
  }
  let clean=true;
  const issue=code=>{clean=false;if(!result.diagnostics.includes(code))result.diagnostics.push(code);};
  for(const width of [1280,390]){
    let reloading=false,closing=false;
    const context=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block',acceptDownloads:false});
    await context.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin){issue('OUTSIDE_ORIGIN');return route.abort();}
      if(dynamic)return route.continue();
      if(!['GET','HEAD'].includes(route.request().method()))return route.abort();
      let key;
      try{key='public'+(u.pathname==='/'?'/index.html':decodeURIComponent(u.pathname));}catch{return route.fulfill({status:400,body:''});}
      const body=assets.get(key);
      return route.fulfill({status:body?200:404,contentType:mime[path.extname(key)]||'application/octet-stream',body:route.request().method()==='HEAD'?Buffer.alloc(0):body||Buffer.alloc(0)});
    });
    const page=await context.newPage();
    page.setDefaultTimeout(3000);
    page.on('pageerror',()=>issue('PAGE_ERROR'));
    page.on('console',m=>{if(m.type()==='error'&&!m.location().url?.endsWith('/favicon.ico'))issue('CONSOLE_ERROR')});
    page.on('requestfailed',r=>{
      if(r.url().endsWith('/favicon.ico'))return;
      const error=r.failure()?.errorText;
      if((reloading||closing)&&error==='net::ERR_ABORTED')return;
      issue('REQUEST_FAILED');
    });
    page.on('response',r=>{if(r.status()>=400&&['document','script','stylesheet','image','font'].includes(r.request().resourceType())&&!r.url().endsWith('/favicon.ico'))issue('ASSET_HTTP_ERROR')});
    const nav=await page.goto(origin,{waitUntil:'load',timeout:10000});
    if(!nav?.ok())issue('NAVIGATION');
    if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+4))issue('OVERFLOW');
    if(width===1280){
      for(const t of payload.plan){
        let passed=true;
        try {
          for(const s of t.steps){
            const l=s.selector?page.locator(s.selector):null;
            switch(s.action){
              case 'fill':await l.fill(s.value);break;
              case 'click':await l.click();break;
              case 'check':await l.check();break;
              case 'reload':reloading=true;try{await page.reload({waitUntil:'load'});}finally{reloading=false;}break;
              case 'assertVisible':await l.waitFor({state:'visible'});break;
              case 'assertText':await page.waitForFunction(({selector,value})=>[...document.querySelectorAll(selector)].some(e=>e.getClientRects().length&&e.innerText.includes(value)),s,{timeout:3000});break;
              case 'assertCount':await page.waitForFunction(({selector,value})=>document.querySelectorAll(selector).length===value,s,{timeout:3000});break;
              case 'assertValue':await page.waitForFunction(({selector,value})=>document.querySelector(selector)?.value===value,s,{timeout:3000});break;
              case 'assertChecked':await page.waitForFunction(({selector,value})=>document.querySelector(selector)?.checked===value,s,{timeout:3000});break;
              default:throw Error('unsupported step');
            }
          }
        }catch{passed=false;issue('ASSERTION');}
        result.cases.push(passed);
      }
    }
    // Let pending page requests settle, then distinguish intentional teardown
    // cancellation from a real failed application request.
    await page.waitForLoadState('networkidle',{timeout:3000}).catch(()=>{});
    closing=true;await context.close();
  }
  result.passed=clean&&result.cases.length===payload.plan.length&&result.cases.every(Boolean);
} catch {if(!result.failureCode)result.failureCode=result.browserRuntimeVerified?'BROWSER_EXECUTION':'GITHUB_BROWSER_LAUNCH';} finally {if(browser)await browser.close().catch(()=>{});}
console.log(JSON.stringify(result));
