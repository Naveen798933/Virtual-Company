import { createHash } from 'node:crypto';
import { sourceDigest } from '../qa/sourceDigest.js';
import { persistAndVerifyProjectArtifacts } from '../artifacts/index.js';

const internalFile = p => p.startsWith('.git-meta/');
const candidatePaths = (sandbox,id) => sandbox.listFiles(id).filter(p=>!internalFile(p)).sort();
const sha = content => createHash('sha256').update(content).digest('hex');

/** An opt-in path for a fresh workspace. Existing projects are never overwritten. */
export async function executeDepartmentBuild({orchestrator:o, project, tenantId, jobId, reqLock,
  executivePlan,tasks,tracker,dag,git,diagnostics, options,router,pipeline,
  persist=persistAndVerifyProjectArtifacts}) {
  const projectId=project.id;
  const check=()=>o._checkControl(projectId);
  const publish=(event,payload={})=>o.eventBus.publish(event,{projectId,tenantId,...payload});
  const update=async status=>o.storage.updateProject(projectId,{status},tenantId);
  diagnostics.selectedStrategy='INDEPENDENT_DEPARTMENTS';
  const blocked=async(reason,status='TESTS_FAILED')=>{
    diagnostics.departmentDecision=reason;
    diagnostics.testExitCode=null;
    dag.markFailed('STAGE_QA',new Error(reason));
    dag.markFailed('STAGE_DEPLOY_REQUEST',new Error('No department approval candidate'));
    for(const r of reqLock.explicitRequirements) tracker.markBlocked(r.id,reason);
    await update(status);
    o.ceo.publish(projectId,tenantId,'BLOCKED',reason);
    console.warn('[department-build] '+projectId+' '+reason);
    publish('coverage.updated',tracker.generateReport());
    publish('PIPELINE_COMPLETE',{status,testsPassed:false,approvalId:null,message:reason});
    return {projectId,tenantId,status,testPassed:false,testsPassed:false,approval:null,coverage:tracker.generateReport(),dag:dag.serialize(),diagnostics};
  };

  // Existing workspaces can contain unverified code or another build's pending approval.
  if(candidatePaths(o.sandbox,projectId).length ||
    (await o.storage.listApprovals(projectId,'PENDING',tenantId)).length ||
    (await o.storage.listArtifacts(projectId,tenantId)).length)
    return blocked('Department mode requires a fresh project; existing files or approval records were preserved.','FAILED');

  await check();
  dag.markRunning('STAGE_INTAKE');
  dag.markCompleted('STAGE_INTAKE',{output:{lockedRequirementIds:reqLock.explicitRequirements.map(r=>r.id)}});
  const candidate=await pipeline({project:{...project,tenantId},reqLock,executivePlan,router,
    budgetManager:o.budgetManager,eventBus:o.eventBus,checkpoint:check});
  await check();
  diagnostics.departmentDecision=candidate.status;
  diagnostics.departmentRunId=candidate.runId || null;
  diagnostics.departmentReport=candidate.report || null;
  diagnostics.departmentRepairHistory=candidate.repairHistory || [];
  diagnostics.departmentReleasePackage=candidate.releasePackage || null;
  if(candidate.status==='PAUSED') {
    const raw=candidate.development?.pause?.reason || candidate.reason || 'PROVIDERS_UNAVAILABLE';
    const code=['BUDGET_EXHAUSTED','QUOTA_EXHAUSTED','PROVIDERS_UNAVAILABLE','NOT_CONFIGURED'].includes(raw)?raw:'PROVIDERS_UNAVAILABLE';
    const message=String(candidate.development?.pause?.message||'');
    const http=message.match(/OpenRouter HTTP (\d{3})/i);
    const providerIssue=http?'HTTP_'+http[1]:/network request failed/i.test(message)?'NETWORK_OR_TIMEOUT':/incomplete response/i.test(message)?'INCOMPLETE_MODEL_RESPONSE':null;
    diagnostics.departmentPause={code,providerIssue,resumeAfter:candidate.development?.pause?.resumeAfter||null};
    return blocked('Free provider paused ('+code+(providerIssue?', '+providerIssue:'')+'); no deployment requested.','FAILED');
  }
  if(candidate.releaseReady!==true || candidate.status!=='READY_FOR_HUMAN_APPROVAL' || candidate.requiresPlatformApproval!==true)
    return blocked('Independent department gates not satisfied: '+candidate.status);
  const verification=candidate.verification;
  const browser=verification?.browserReport;
  if(verification?.nodeExitCode!==0 || browser?.passed!==true || browser.browserRuntimeVerified!==true ||
    !reqLock.explicitRequirements.every(r=>candidate.report?.requirementCoverage?.items?.some(i=>i.id===r.id&&i.status==='VERIFIED')))
    return blocked('Required department evidence not verified.');
  const artifacts=candidate.artifacts;
  if(!Array.isArray(artifacts)||!artifacts.length||!artifacts.some(a=>a.path==='public/index.html')||!artifacts.some(a=>a.path==='package.json'))
    return blocked('Candidate is missing runnable browser artifacts.');
  const names=new Set();
  for(const a of artifacts){
    if(typeof a.path!=='string'||typeof a.content!=='string'||names.has(a.path)||a.sha256!==sha(a.content)||
       a.path.split('/').some(p=>!p || p.startsWith('.') || ['node_modules','logs','reports'].includes(p))&&a.path!=='.env.example')
      return blocked('Candidate artifact manifest invalid.');
    names.add(a.path);
  }
  const candidateMap=new Map(artifacts.map(a=>[a.path,a.content]));
  if(sourceDigest({listFiles:()=>[...candidateMap.keys()],readFileSafely:(_,p)=>candidateMap.get(p)},projectId)!==candidate.sourceDigest) return blocked('Candidate source digest invalid before write.');
  if(candidatePaths(o.sandbox,projectId).length) return blocked('Workspace changed before candidate write.');
  await check();
  for(const a of artifacts)o.sandbox.writeFileSafely(projectId,a.path,a.content);
  const metadata=new Map();
  const matches=()=>JSON.stringify(candidatePaths(o.sandbox,projectId))===JSON.stringify([...names,...metadata.keys()].sort())&&
    [...metadata].every(([p,c])=>sha(o.sandbox.readFileSafely(projectId,p))===sha(c))&&
    artifacts.every(a=>sha(o.sandbox.readFileSafely(projectId,a.path))===a.sha256)&&
    sourceDigest(o.sandbox,projectId)===candidate.sourceDigest;
  if(!matches())return blocked('Verified source digest or file manifest changed.');
  diagnostics.sourceDigest=candidate.sourceDigest;
  diagnostics.browserVerification=browser;
  diagnostics.testExitCode=0;
  diagnostics.liveGeneration=true;
  diagnostics.filesCreated=[...names];
  dag.markCompleted('STAGE_ARCHITECTURE',{output:{departmentRunId:candidate.runId,scope:'Department planning and review'}});
  const agents=new Set((candidate.development?.tasks||[]).filter(t=>t.status==='COMPLETED').map(t=>t.agent));
  dag.markCompleted('STAGE_BACKEND',{output:{agents:[...agents].filter(a=>['backend','database'].includes(a)),scope:'No unrequested backend build'}});
  dag.markCompleted('STAGE_FRONTEND',{output:{agents:[...agents].filter(a=>['designer','frontend'].includes(a))}});
  dag.markCompleted('STAGE_QA',{output:{testPassed:true,exitCode:0,browserReport:browser}});
  for(const r of reqLock.explicitRequirements){
    const evidence=candidate.report.requirementCoverage.items.find(i=>i.id===r.id).evidence;
    tracker.markVerified(r.id,JSON.stringify(evidence));
  }
  diagnostics.requirementVerificationResults=tracker.generateReport().requirements;
  publish('coverage.updated',tracker.generateReport());
  metadata.set('reports/requirement-coverage.json',JSON.stringify(tracker.generateReport(),null,2));
  metadata.set('reports/pipeline-diagnostics.json',JSON.stringify(diagnostics,null,2));
  for(const [p,c] of metadata) o.sandbox.writeFileSafely(projectId,p,c);
  await check();
  dag.markRunning('STAGE_DEPLOY_REQUEST');
  const artifactVerification=await persist({storage:o.storage,sandbox:o.sandbox,projectId,tenantId,jobId,eventBus:o.eventBus,
    filePaths:[...names,...metadata.keys()],requiredFiles:['package.json','public/index.html']});
  await check();
  if(artifactVerification?.verified!==true || !artifactVerification.files || ![...names,...metadata.keys()].every(n=>artifactVerification.files.includes(n)) || !matches())
    return blocked('Artifact persistence or final source integrity gate failed.');
  diagnostics.artifactVerification=artifactVerification;
  const commit=git.commit({message:'[DEVOPS] Independent department release candidate',author:'Devon Kross',agentRole:'DEVOPS',files:[...names,...metadata.keys()]});
  publish('git.commit',{hash:commit.hash});
  await check();
  if(!matches())return blocked('Source changed before human approval request.');
  const release=o.ceo.decideRelease({qaDecision:o.ceo.decideQA({nodeExitCode:0,browserRequired:true,browserReport:browser,attempts:0,maxAttempts:0}),artifactsVerified:true});
  if(release.action!=='REQUEST_HUMAN_APPROVAL')return blocked(release.reason);
  const approval=await o._requestDeploymentApproval(projectId,project,git,browser);
  if(!approval?.id)return blocked('Platform approval request not available.');
  dag.markCompleted('STAGE_DEPLOY_REQUEST',{output:{approvalId:approval.id}});
  // Mark only actual independent roles that executed, not unrelated simulated tasks.
  const roleMap={DESIGNER:'designer',FRONTEND:'frontend',BACKEND:'backend',DATABASE:'database'};
  for(const task of executivePlan.tasks){
    if(['PM','QA','CODE_REVIEWER','DEVOPS'].includes(task.role)||agents.has(roleMap[task.role]))
      await o.storage.updateTask(task.id,{status:'COMPLETED'},tenantId);
  }
  const status='READY_FOR_DEPLOYMENT';
  await update(status);
  o.ceo.publish(projectId,tenantId,'AWAITING_APPROVAL','Department and artifact gates passed; operator approval required.');
  publish('preview.ready',{previewUrl:'/api/projects/'+projectId+'/preview',testStatus:'PASSED'});
  publish('PIPELINE_COMPLETE',{status,testsPassed:true,approvalId:approval.id});
  return {projectId,tenantId,status,testPassed:true,testsPassed:true,approval,files:[...names],artifactVerification,
    filesCreated:artifactVerification.files,persistedArtifactCount:artifactVerification.persistedCount,
    previewUrl:'/api/projects/'+projectId+'/preview',exportUrl:'/api/projects/'+projectId+'/export',
    totalTokens:candidate.development?.usage?.total??0,coverage:tracker.generateReport(),dag:dag.serialize(),diagnostics};
}
