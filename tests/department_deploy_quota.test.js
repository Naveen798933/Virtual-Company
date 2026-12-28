import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DeploymentManager,QuotaExceededError} from '../src/deploy/deploymentManager.js';
test('async PostgreSQL deployment quota cannot bypass free tier',async()=>{
  const storage={getTenantById:async()=>({plan:'free'}),listDeployments:async()=>Array.from({length:5},()=>({created_at:new Date().toISOString()}))};
  const m=new DeploymentManager({storage});
  await assert.rejects(()=>m.checkTenantQuota('t1'),QuotaExceededError);
});
test('unknown tenant plan uses free limit rather than paid limits',async()=>{
  const m=new DeploymentManager({storage:{getTenantById:async()=>null,listDeployments:async()=>[]}});
  assert.deepEqual(await m.checkTenantQuota('t1'),{plan:'free',quota:5,remaining:5});
});
