import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
const source=readFileSync(new URL('../src/qa/isolatedBrowserGate.js',import.meta.url),'utf8');
const block=source.slice(source.indexOf("      const u=new URL(route.request().url());"),source.indexOf("    });\n    const page="));
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const execute=new AsyncFunction('route','origin','staticMode','root','mime','fs','path',block);
const root='/vercel/sandbox/workspace/public',origin='http://127.0.0.1:3001/';
async function request(url,method='GET',staticMode=true){
 const calls=[];const assets=new Map([[root+'/index.html',Buffer.from('<h1>Real fixture</h1>')],[root+'/notes.js',Buffer.from('export const note=1;')]]);
 const fs={async readFile(p){calls.push(['read',p]);if(!assets.has(p))throw Error('Not found');return assets.get(p);}};
 const route={request:()=>({url:()=>url,method:()=>method}),fulfill:r=>calls.push(['response',r]),abort:()=>calls.push(['abort']),continue:()=>calls.push(['continue'])};
 await execute(route,origin,staticMode,root,{'.html':'text/html','.js':'application/javascript'},fs,path);
 return calls;
}
test('real static asset bytes and MIME, including module scripts',async()=>{
 let r=await request(origin);assert.equal(r[0][1],root+'/index.html');assert.equal(r[1][1].body.toString(),'<h1>Real fixture</h1>');assert.equal(r[1][1].status,200);
 r=await request(origin+'notes.js?v=1');assert.equal(r[1][1].contentType,'application/javascript');assert.equal(r[1][1].body.toString(),'export const note=1;');
});
test('external network, traversal, missing files and writes do not succeed',async()=>{
 assert.deepEqual(await request('https://example.com/'),[['abort']]);
 const traversal=await request(origin+'%2e%2e%2fqa-toolchain/plan.json');assert.equal(traversal.length,1);assert.equal(traversal[0][1].status,404);
 const missing=await request(origin+'missing.js');assert.equal(missing[1][1].status,404);
 const post=await request(origin,'POST');assert.equal(post[0][1].status,405);
});
test('dynamic mode still uses genuine isolated server network requests',async()=>{
 assert.deepEqual(await request(origin,'GET',false),[['continue']]);
 assert.match(source,/if\(dynamic\)\{\s*stage='os-isolation';/);
 assert.match(source,/dynamic\?'dynamic':'static'/);
 assert.match(source,/networkPolicy:'deny-all'/);
 assert.match(source,/playwright\.launch/);
});
test('browser infrastructure smoke fixed fixture is separate from project release',()=>{
 assert.match(source,/projectId:'browser-infrastructure-smoke'/);
 assert.match(source,/scope:'INFRASTRUCTURE_ONLY'/);
 const server=readFileSync(new URL('../src/server/server.js',import.meta.url),'utf8');
 const block=server.slice(server.indexOf("browser-smoke$/) && method"),server.indexOf("run-tests$/) && method"));
 assert.match(block,/requireProjectAccess\(req,res,projectId,Permissions.SANDBOX_RUN\)/);
 assert.match(block,/browserSmokeNextAt=Date.now\(\)\+120000/);
 assert.doesNotMatch(block,/updateProject|approve|requestDeployment|writeFileSafely/);
});
