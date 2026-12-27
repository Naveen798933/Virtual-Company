import test from 'node:test';
import assert from 'node:assert/strict';
import { canStartPreview } from '../src/server/previewQuota.js';
import { hasProjectPermission, Permissions } from '../src/auth/rbac.js';
test('preview quota limits pending and active VMs, ignores expired and current session',()=>{
 const current={};
 const sessions=new Map([['a',{remoteStarting:Promise.resolve()}],['b',{remotePreview:{expiresAt:200}}],['c',{remotePreview:{expiresAt:300}}],['expired',{remotePreview:{expiresAt:50}}],['current',current]]);
 assert.equal(canStartPreview(sessions,current,100),false);
 assert.equal(canStartPreview(sessions,current,250),true);
 assert.equal(canStartPreview(sessions,sessions.get('a'),100),true);
});
test('project viewers may read but not run sandbox compute',()=>{
 const viewer={userSystemRole:'MEMBER',projectMemberRole:'VIEWER'};
 assert.equal(hasProjectPermission(viewer,Permissions.PROJECT_READ),true);
 assert.equal(hasProjectPermission(viewer,Permissions.SANDBOX_RUN),false);
 assert.equal(hasProjectPermission({...viewer,projectMemberRole:'DEVELOPER'},Permissions.SANDBOX_RUN),true);
 assert.equal(hasProjectPermission({...viewer,isProjectOwner:true},Permissions.SANDBOX_RUN),true);
});
