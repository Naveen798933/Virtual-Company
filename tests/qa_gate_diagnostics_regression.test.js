import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../src/departments/departmentPipeline.js',import.meta.url),'utf8');
const block=src.slice(src.indexOf('    const allowedBrowserFailures='),src.indexOf('    const qaReport='));
const run=new Function('browserPass','unitPass','hasUi','b','evidence','plan','emit',block+'\nreturn browserFailureCode;');
test('infrastructure failure exposes exact fixed stage without author output',()=>{
 const events=[];const code=run(false,true,true,{failureCode:'BROWSER_TOOLCHAIN',failures:['untrusted output']},[],[1],(p,m)=>events.push([p,m]));
 assert.equal(code,'BROWSER_TOOLCHAIN');assert.deepEqual(events,[['BROWSER_RESULT','BROWSER_TOOLCHAIN: 0/1 cases verified']]);
});
test('arbitrary model-supplied failure code never enters telemetry',()=>{
 const events=[];const code=run(false,true,true,{failureCode:'secret=abc'},[],[1],(p,m)=>events.push([p,m]));
 assert.equal(code,'NO_VERIFIED_BROWSER_EVIDENCE');assert.ok(!JSON.stringify(events).includes('secret'));
});
test('passed and blocked gates distinct; unit failure does not imply browser execution',()=>{
 const events=[];const emit=(p,m)=>events.push([p,m]);
 assert.equal(run(true,true,true,{},[1],[1],emit),null);
 assert.equal(run(false,false,true,null,[],[1],emit),'UNIT_GATE_NOT_PASSED');
 assert.deepEqual(events,[['BROWSER_RESULT','PASSED: 1/1 cases verified'],['BROWSER_RESULT','UNIT_GATE_NOT_PASSED: 0/1 cases verified']]);
});
