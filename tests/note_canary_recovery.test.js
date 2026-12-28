import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourceDigest} from '../src/qa/sourceDigest.js';
import {prepareNoteCanaryCandidate,recoverNoteCanary,CANARY_NAME} from '../src/qa/noteCanaryRecovery.js';
const files=new Map(Object.entries({'package.json':'{"type":"module"}','src/api.js':"export function addNote(notes,text){return [...notes,{text}]}","public/index.html":"<html><script type=\"module\" src=\"app.js\"></script></html>","public/app.js":"import {addNote} from './api.js';","tests/api.test.js":"import {test} from 'node:test';import assert from 'node:assert/strict';import {addNote} from '../src/api.js';"}));
const sandbox={listFiles:()=>[...files.keys()],readFileSafely:(_,p)=>files.get(p)};
const reqs=[CANARY_NAME,'A user enters nonempty note text and clicks Add; the note appears in the list.','Vanilla HTML, CSS and JavaScript.','Include an independently authored automated test suite in tests/api.test.js.'].map((text,i)=>({id:'REQ-00'+(i+1),text,targetFile:i===3?'tests/api.test.js':'public/index.html',category:i===3?'TESTING':'FUNCTIONAL'}));
const diagnostics={projectId:'p',requirementVerificationResults:reqs,testExitCode:0,browserVerification:{failureCode:'RUNNER_FILES'},sourceDigest:sourceDigest(sandbox,'p')};
test('prepare repairs only missing browser module and preserves original tests without mutating workspace',()=>{
 const c=prepareNoteCanaryCandidate(sandbox,'p',diagnostics);
 assert.equal(c.files.get('public/api.js'),files.get('src/api.js'));
 assert.match(c.files.get('src/api.js'),/export \* from/);
 assert.ok(c.files.get('tests/api.test.js').startsWith(files.get('tests/api.test.js')));
 assert.ok(c.files.get('tests/api.test.js').includes('Independent QA recovery'));
 assert.equal(c.plan.length,3);assert.equal(files.has('public/api.js'),false);
});
test('changed source and non-canary scope fail closed',async()=>{
 assert.throws(()=>prepareNoteCanaryCandidate(sandbox,'p',{...diagnostics,sourceDigest:'changed'}),/does not match/);
 const result=await recoverNoteCanary({project:{id:'p',name:'Other app',tenant_id:'t',status:'TESTS_FAILED'},tenantId:'t'});assert.equal(result.passed,false);
});
