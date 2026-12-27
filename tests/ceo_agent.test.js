import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CEOAgent } from '../src/agents/ceoAgent.js';

const lock = { explicitRequirements: [
  { id:'REQ-1',text:'Show records',category:'UI',targetFile:'public/index.html' },
  { id:'REQ-2',text:'Store records',category:'DATABASE',targetFile:'src/api.js' },
  { id:'REQ-3',text:'Run tests',category:'TESTING',targetFile:'tests/api.test.js' }
], explicitExclusions:['No external payments'] };
const input={projectId:'proj-1',tenantId:'tenant-1',reqLock:lock,teamRoles:['DATABASE']};

test('CEO plans the real task ledger, prioritizes only locked IDs and meters one model call', async()=>{
  const events=[],usage=[];
  const ceo=new CEOAgent({
    llm:{simulationMode:false,generate:async p=>{
      assert.equal(p.role,'CEO');assert.equal(p.maxOutputTokens,512);
      return {text:JSON.stringify({priorityRequirementIds:['REQ-2','REQ-1'],riskFocus:'PERSISTENCE'}),tokensUsed:112,modelUsed:'gemini-test',provider:'google'};
    }},
    budgetManager:{canAfford:async()=>true,recordUsage:async (projectId,record)=>usage.push([projectId,record])},
    eventBus:{publish:(type,payload)=>events.push({type,payload})}
  });
  const plan=await ceo.planProject(input);
  assert.equal(plan.modelStatus,'MODEL_ASSISTED');
  assert.deepEqual(plan.priorityRequirementIds,['REQ-2','REQ-1','REQ-3']);
  assert.equal(plan.tasks.find(t=>t.role==='DATABASE').requirementIds[0],'REQ-2');
  assert.equal(plan.tasks.find(t=>t.role==='FRONTEND').requirementIds[0],'REQ-1');
  assert.equal(plan.tasks.find(t=>t.role==='QA').requirementIds[0],'REQ-3');
  assert.equal(usage[0][1].tokens,112);
  assert.deepEqual(ceo.prioritize(lock,plan).explicitExclusions,lock.explicitExclusions);
  assert.deepEqual(lock.explicitRequirements.map(r=>r.id),['REQ-1','REQ-2','REQ-3']);
  assert.equal(events[1].payload.tenantId,'tenant-1');
});

test('CEO rejects invented requirements and preserves scope; low budget skips inference',async()=>{
  let calls=0;
  const ceo=new CEOAgent({llm:{simulationMode:false,generate:async()=>{calls++;return {text:'{"priorityRequirementIds":["FAKE"],"riskFocus":"SCOPE"}',tokensUsed:10};}},budgetManager:{canAfford:async()=>true,recordUsage:async()=>{}}});
  const plan=await ceo.planProject(input);
  assert.equal(plan.modelStatus,'POLICY_FALLBACK');
  assert.deepEqual(plan.priorityRequirementIds,['REQ-1','REQ-2','REQ-3']);
  ceo.budgetManager.canAfford=async()=>false;
  assert.equal((await ceo.planProject(input)).modelStatus,'POLICY_ONLY');
  assert.equal(calls,1);
});

test('CEO cannot bypass genuine browser verification or human approval',()=>{
  const ceo=new CEOAgent();
  assert.equal(ceo.decideQA({nodeExitCode:0,browserRequired:true,browserReport:{passed:true},attempts:0,maxAttempts:2}).action,'BLOCK');
  assert.deepEqual(ceo.decideQA({nodeExitCode:1,browserRequired:true,attempts:0,maxAttempts:2}).owner,'BACKEND');
  assert.equal(ceo.decideQA({nodeExitCode:0,browserRequired:true,browserReport:{browserRuntimeVerified:true,passed:false},attempts:0,maxAttempts:2}).owner,'FRONTEND');
  assert.equal(ceo.decideQA({nodeExitCode:1,browserRequired:true,attempts:2,maxAttempts:2}).action,'BLOCK');
  const qa=ceo.decideQA({nodeExitCode:0,browserRequired:true,browserReport:{browserRuntimeVerified:true,passed:true},attempts:0,maxAttempts:2});
  assert.equal(ceo.decideRelease({qaDecision:qa,artifactsVerified:false}).action,'BLOCK');
  assert.equal(ceo.decideRelease({qaDecision:qa,artifactsVerified:true}).action,'REQUEST_HUMAN_APPROVAL');
});
