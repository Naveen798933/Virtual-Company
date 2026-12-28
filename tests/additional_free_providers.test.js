import {test} from 'node:test';
import assert from 'node:assert/strict';
import { CloudflareFreeClient, PollinationsFreeClient, OllamaLocalClient } from '../src/llm/additionalFreeProviders.js';
import { FreeRoleRouter } from '../src/llm/freeRoleRouter.js';
import { FreeGateway } from '../src/departments/development/llm/freeGateway.js';
const id='a'.repeat(32);
const options={role:'FRONTEND',systemPrompt:'json only',userMessage:'hello',responseMimeType:'application/json',maxOutputTokens:128};
const ok=(value)=>({ok:true,json:async()=>value});
const chat={choices:[{finish_reason:'stop',message:{content:'{"ok":true}'}}],usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}};
test('all new paid-risk and local providers are disabled unless opted in',async()=>{
  const fail=()=>{throw Error('network must not run')};
  for(const c of [new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:false,fetchImpl:fail}),new PollinationsFreeClient({apiKey:'test',model:'test-model',questOnlyVerified:false,fetchImpl:fail}),new OllamaLocalClient({enabled:false,fetchImpl:fail})]){
    assert.equal(c.apiKey,null);await assert.rejects(c.generate(options),/not configured|not enabled/);
  }
});
test('Cloudflare fixed Workers AI model and bounded response, never third-party paid routing',async()=>{
  const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async(url,req)=>{
    assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+id+'/ai/v1/chat/completions');
    const body=JSON.parse(req.body); assert.equal(body.model,'@cf/google/gemma-4-26b-a4b-it'); assert.deepEqual(body.chat_template_kwargs,{enable_thinking:false}); assert.deepEqual(body.response_format,{type:'json_object'}); assert.equal(body.store,false); assert.equal(body.max_completion_tokens,128);assert.equal(req.redirect,'error');return ok(chat);
  }});
  const r=await c.generate(options);assert.equal(r.tokensUsed,18);assert.equal(r.costUsd,0);
});
test('incomplete model response is rejected instead of reported as working',async()=>{
  const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async()=>ok({...chat,choices:[{finish_reason:'length',message:{content:'{"ok":true}'}}]})});
  await assert.rejects(c.generate(options),/incomplete response/);
});
test('Cloudflare cooldown honors 429 header',async()=>{
  let calls=0;
  const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async()=>{calls++;return {ok:false,status:429,headers:{get:()=>120}}}});
  await assert.rejects(c.generate(options),/429/);await assert.rejects(c.generate(options),/quota/);assert.equal(calls,1);
});
test('Pollinations checks live zero-price catalog and skips missing model',async()=>{
  let calls=0;const make=(listed)=>new PollinationsFreeClient({apiKey:'test',model:'official/model',questOnlyVerified:true,fetchImpl:async(url,req)=>{calls++;if(req.method==='GET'){assert.match(url,/free=true/);return ok(listed?[{name:'official/model'}]:[]);}assert.equal(JSON.parse(req.body).model,'official/model');return ok(chat);}});
  await assert.rejects(make(false).generate(options),/no longer available/);assert.equal(calls,1);
  const r=await make(true).generate(options);assert.equal(r.provider,'pollinations');assert.equal(calls,3);
});
test('Ollama is local only; no remote URL or secret',async()=>{
  const c=new OllamaLocalClient({enabled:true,fetchImpl:async(url,req)=>{assert.equal(url,'http://127.0.0.1:11434/api/chat');assert.equal(req.headers.Authorization,undefined);assert.equal(JSON.parse(req.body).format,'json');return ok({done:true,done_reason:'stop',message:{content:'{"ok":true}'},prompt_eval_count:4,eval_count:5});}});
  assert.equal((await c.generate(options)).tokensUsed,9);
});
test('development and QA gateways share configured new provider, never default to unverified Gemini',async()=>{
  const c={apiKey:'test',model:'fixture',generate:async()=>({text:'{"ok":true}',tokensUsed:2,costUsd:0})};
  const router=new FreeRoleRouter({gemini:{apiKey:'test',generate:()=>{throw Error('unverified should not run')}},openrouter:{apiKey:null},cloudflare:c,pollinations:{apiKey:null},ollama:{apiKey:null},simulationMode:false});
  const gateway=FreeGateway.fromRouter(router);
  assert.equal(gateway.clients.gemini,undefined);assert.equal((await gateway.generate({...options,providers:['openrouter','gemini']})).provider,'cloudflare');
  assert.equal((await gateway.generate({...options,role:'QA'})).provider,'cloudflare');
  assert.equal(router.getRoutingStatus().cloudflare.configured,true);
});

test('Cloudflare accepts a single complete JSON fence but rejects incomplete and extra prose',async()=>{
  const make=content=>new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async()=>ok({...chat,choices:[{finish_reason:'stop',message:{content}}]})});
  const fenced='\x60\x60\x60json\n{"ok":true}\n\x60\x60\x60';
  assert.equal((await make(fenced).generate(options)).text,'{"ok":true}');
  await assert.rejects(make('Here is JSON:\n'+fenced).generate(options),/invalid JSON response/);
  await assert.rejects(make('\x60\x60\x60json\n{"ok":\n\x60\x60\x60').generate(options),/invalid JSON response/);
});

test('Cloudflare routes incomplete primary responses to Qwen with a shared quota',async()=>{
 let calls=[];
 const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async(url,req)=>{
   const b=JSON.parse(req.body);calls.push(b.model);return ok(calls.length===1?{...chat,choices:[{finish_reason:'length',message:{content:'{}'}}]}:chat);
 }});
 const r=await c.generate(options);
 assert.deepEqual(calls,['@cf/google/gemma-4-26b-a4b-it','@cf/qwen/qwen3.8-27b']);
 assert.equal(r.modelUsed,calls[1]);assert.equal(r.fallbackTriggered,true);assert.equal(c.timestamps.length,2);
});
test('model-specific network failures cool down the primary without disabling Qwen',async()=>{
 let calls=[];
 const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async(url,req)=>{
 const b=JSON.parse(req.body);calls.push(b.model);if(b.model.includes('gemma'))throw Error('timeout');return ok(chat);
 }});
 await c.generate(options);await c.generate(options);
 assert.deepEqual(calls,['@cf/google/gemma-4-26b-a4b-it','@cf/qwen/qwen3.8-27b','@cf/qwen/qwen3.8-27b']);
});
test('shared authorization or paid response never triggers a second Cloudflare call',async()=>{
 for(const response of [{ok:false,status:403},ok({...chat,usage:{...chat.usage,cost:0.01}})]){
   let calls=0;const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async()=>{calls++;return response}});
   await assert.rejects(c.generate(options),/403|nonzero cost/);assert.equal(calls,1);
 }
});

test('explicit role model preference stays within fixed free allowlist',async()=>{
 const names=[];const c=new CloudflareFreeClient({apiKey:'test',accountId:id,freePlanVerified:true,fetchImpl:async(url,req)=>{names.push(JSON.parse(req.body).model);return ok(chat)}});
 await c.generate({...options,preferredCloudflareModel:'@cf/qwen/qwen3.8-27b'});
 await c.generate({...options,preferredCloudflareModel:'paid/unapproved'});
 assert.deepEqual(names,['@cf/qwen/qwen3.8-27b','@cf/google/gemma-4-26b-a4b-it']);
});
