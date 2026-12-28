import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {prepare} from '../scripts/github-browser-prepare.mjs';
import {dynamicBrowserFixture} from '../src/qa/browserInfrastructureFixture.js';
const {files,plan}=dynamicBrowserFixture();
const assets=Object.entries(files).map(([path,content])=>({path,content:Buffer.from(content).toString('base64')}));
test('dynamic materialization separates app filesystem from frozen browser plan',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'synapse-qa-'));
 try{
  await writeFile(path.join(root,'payload.json'),JSON.stringify({entry:'src/server.js',assets,plan}));
  await prepare(root);
  assert.equal(await readFile(path.join(root,'app/src/server.js'),'utf8'),files['src/server.js']);
  const browser=JSON.parse(await readFile(path.join(root,'browser.json'),'utf8'));
  assert.equal(browser.mode,'dynamic');assert.deepEqual(browser.assets,[]);assert.deepEqual(browser.plan,plan);
  await assert.rejects(stat(path.join(root,'app/browser.json')));
  await assert.rejects(stat(path.join(root,'app/payload.json')));
 }finally{await rm(root,{recursive:true,force:true});}
});
test('path traversal is rejected before writing outside app',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'synapse-qa-'));
 try{
  await writeFile(path.join(root,'payload.json'),JSON.stringify({entry:'src/server.js',assets:[{path:'src/../../escape',content:'eA=='}],plan}));
  await assert.rejects(prepare(root),/Unsafe file/);
 }finally{await rm(root,{recursive:true,force:true});}
});
