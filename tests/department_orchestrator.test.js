import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Orchestrator} from '../src/core/orchestrator.js';
import {StorageEngine} from '../src/storage/db.js';
import {SandboxExecutor} from '../src/sandbox/sandboxExecutor.js';
import {sourceDigest,parseApprovalPayload} from '../src/qa/sourceDigest.js';

const files={'package.json':'{"name":"fixture","type":"module"}','public/index.html':'<!doctype html><html><body><p>Fixture</p></body></html>','tests/api.test.js':'import {test} from "node:test"; import assert from "node:assert/strict"; test("fixture",()=>assert.equal(1,1));'};
function candidate({reqLock}){
  const artifacts=Object.entries(files).map(([path,content])=>({path,content,sha256:createHash('sha256').update(content).digest('hex')}));
  // Test doubles for department inference and isolated runners. The real storage and approval gate run below.
  return {status:'READY_FOR_HUMAN_APPROVAL',releaseReady:true,requiresPlatformApproval:true,runId:'fixture-run',
    artifacts,sourceDigest:sourceDigest({listFiles:()=>Object.keys(files),readFileSafely:(_,p)=>files[p]},'p1'),
    development:{tasks:[{agent:'frontend',status:'COMPLETED'}]},
    verification:{nodeExitCode:0,browserReport:{passed:true,browserRuntimeVerified:true,evidence:[]}},
    report:{requirementCoverage:{items:reqLock.explicitRequirements.map(r=>({id:r.id,status:'VERIFIED',evidence:[{type:'FIXTURE'}]}))}}};
}
async function setup(t, pipeline){
  const dir=mkdtempSync(path.join(tmpdir(),'synapse-dept-ci-'));
  const storage=new StorageEngine(path.join(dir,'db.sqlite'));
  const sandbox=new SandboxExecutor(path.join(dir,'workspaces'),storage);
  t.after(()=>{storage.close?.();rmSync(dir,{recursive:true,force:true});});
  const o=new Orchestrator({storage,sandbox,departmentMode:true,departmentPipeline:pipeline,departmentRouter:{simulationMode:true},llm:{simulationMode:true},requireBrowserGate:true});
  const project=await storage.createProject({id:'dept-test',name:'Notes',description:'Build a static web page with a form to add a note. No backend.',budgetTokens:200000,budgetUsd:0});
  o.synthesizer.synthesizeProject=async()=>assert.fail('Legacy synthesis called');
  return {o,storage,sandbox,id:project.id};
}
test('department mode calls actual CEO plan then persists and requests authenticated platform approval (fixture candidate)',async t=>{
  const {o,storage,sandbox,id}=await setup(t,async args=>{assert.ok(args.executivePlan.tasks.some(t=>t.role==='FRONTEND'));return candidate(args);});
  const result=await o.buildProjectAutonomous(id,{fastMode:true});
  assert.equal(result.status,'READY_FOR_DEPLOYMENT',JSON.stringify(result.diagnostics));
  assert.ok(result.approval?.id);
  assert.equal(result.artifactVerification.verified,true);
  assert.equal(parseApprovalPayload(result.approval.payload).verifiedDigest,sourceDigest(sandbox,id));
  assert.equal((await storage.listApprovals(id,'PENDING')).length,1);
});
test('failed QA does not invoke old synthesis, write source or request an approval',async t=>{
  const {o,storage,sandbox,id}=await setup(t,async()=>({status:'REJECTED_SECURITY',releaseReady:false}));
  const result=await o.buildProjectAutonomous(id);
  assert.equal(result.status,'TESTS_FAILED');assert.equal(result.approval,null);
  assert.equal((await storage.listApprovals(id,'PENDING')).length,0);
  assert.equal(sandbox.listFiles(id).some(f=>f==='public/index.html'),false);
});
test('existing workspace is not overwritten or submitted to department author',async t=>{
  const {o,storage,sandbox,id}=await setup(t,async()=>assert.fail('Department ran on existing project'));
  sandbox.writeFileSafely(id,'README.md','Existing user material');
  const result=await o.buildProjectAutonomous(id);
  assert.equal(result.status,'FAILED');assert.equal(sandbox.readFileSafely(id,'README.md'),'Existing user material');
  assert.equal((await storage.listApprovals(id,'PENDING')).length,0);
});
test('tampered candidate source digest cannot request production approval',async t=>{
  const {o,storage,id}=await setup(t,async args=>({...candidate(args),sourceDigest:'0'.repeat(64)}));
  const result=await o.buildProjectAutonomous(id);
  assert.equal(result.status,'TESTS_FAILED');assert.equal((await storage.listApprovals(id,'PENDING')).length,0);
});
test('tenant-scoped canary selects only matching fresh title and account',async t=>{
  let called=false;
  const {o,storage,id}=await setup(t,async()=>{called=true;return {status:'PAUSED',releaseReady:false};});
  o.departmentMode=false;
  o.departmentCanaryTitle='Notes';
  o.departmentCanaryTenant='tenant-default';
  const result=await o.buildProjectAutonomous(id);
  assert.equal(called,true);assert.equal(result.status,'FAILED');
  assert.equal((await storage.listApprovals(id,'PENDING')).length,0);
});
