import test from 'node:test';
import assert from 'node:assert/strict';
import {assertBrowserAssets,normalizeBrowserPlan} from '../src/qa/generatedAssets.js';
import {runIsolatedBrowserGate} from '../src/qa/isolatedBrowserGate.js';
import {CoverageTracker} from '../src/audit/coverageTracker.js';
const files=[{path:'public/index.html',content:'<script type="module" src="app.js"></script>'},{path:'public/app.js',content:'import {foo} from "./api.js";'},{path:'src/api.js',content:'export const foo=1;'}];
const plan=[{requirementId:'REQ-001',name:'add',steps:[{action:'fill',selector:'#input',value:'QA'},{action:'click',selector:'#add'},{action:'assertText',selector:'#list',value:'QA'}]}];
test('rejects missing frontend module even if private module exists',()=>{assert.throws(()=>assertBrowserAssets(files),/public\/api.js/);assert.doesNotThrow(()=>assertBrowserAssets([...files,{path:'public/api.js',content:'export const foo=1;'}]));});
test('browser test plan demands interactions and post-action evidence',()=>{assert.deepEqual(normalizeBrowserPlan(plan,['REQ-001']),plan);assert.throws(()=>normalizeBrowserPlan([{requirementId:'REQ-001',steps:[{action:'click',selector:'#add'},{action:'assertVisible',selector:'#list'}]}],['REQ-001']),/post-interaction/);assert.throws(()=>normalizeBrowserPlan(plan,['REQ-002']),/locked requirement/);});
test('browser infrastructure fails closed and does not upload code before egress is denied',async()=>{const sequence=[];const executor={listFiles:()=>['public/index.html','public/app.js'],readFileSafely:()=>'<h1>QA</h1>'};const env={VERCEL_TOKEN:'fixture',VERCEL_TEAM_ID:'fixture',VERCEL_PROJECT_ID:'fixture'};const create=async opts=>{assert.deepEqual(opts.networkPolicy,{allow:['registry.npmjs.org']});assert.deepEqual(opts.ports,[]);return {runCommand:async c=>{sequence.push(c.cmd);return {exitCode:0,stdout:async()=>''}},update:async p=>{sequence.push(p.networkPolicy);throw Error('policy update rejected')},mkDir:async()=>sequence.push('mkdir'),writeFiles:async()=>sequence.push('upload'),stop:async()=>sequence.push('stop')}};const result=await runIsolatedBrowserGate({executor,projectId:'fixture',plan,env,create});assert.equal(result.passed,false);assert.equal(result.browserRuntimeVerified,false);assert.deepEqual(sequence,['npm','deny-all','stop']);});
test('passing node tests cannot claim untested UI requirements verified',()=>{const tracker=new CoverageTracker({explicitRequirements:[{id:'REQ-001',targetFile:'public/index.html',category:'UI'},{id:'REQ-002',targetFile:'public/index.html',category:'UI'}]});const sandbox={listFiles:()=>['public/index.html'],readFileSafely:()=>'<html>'+ 'x'.repeat(60)+'</html>'};tracker.verifyAgainstWorkspace(sandbox,'p',{passed:true,strictEvidence:true,nodeTestsPassed:true,browserReport:{passed:true,browserRuntimeVerified:true,evidence:[{requirementId:'REQ-001',name:'add item',passed:true}]}});assert.equal(tracker.get('REQ-001').status,'VERIFIED');assert.equal(tracker.get('REQ-002').status,'IMPLEMENTED');});

import {sourceDigest} from '../src/qa/sourceDigest.js';
test('verified source digest changes when generated application source changes',()=>{
 const data={'public/app.js':'console.log(1)','package.json':'{}','reports/coverage.json':'{}'};
 const sandbox={listFiles:()=>Object.keys(data),readFileSafely:(_,p)=>data[p]};
 const first=sourceDigest(sandbox,'p');data['reports/coverage.json']='new';assert.equal(sourceDigest(sandbox,'p'),first);
 data['public/app.js']='console.log(2)';assert.notEqual(sourceDigest(sandbox,'p'),first);
});
