// Extra inference adapters. Opt in only to independently verified free accounts.
// Endpoints are fixed: no arbitrary remote hosts, credentials in URLs, or paid model fallback.
// Verified on Workers Free using live structured-output probes. Never add paid-only models.
const CF_MODELS = Object.freeze(['@cf/google/gemma-4-26b-a4b-it','@cf/qwen/qwen3.8-27b']);
const LOCAL_MODEL = 'qwen2.5-coder:7b';
const POLL_CATALOG = 'https://gen.pollinations.ai/models?category=text&free=true&agent=false&source=official';
const POLL_CHAT = 'https://gen.pollinations.ai/v1/chat/completions';
const jsonRequested = p => p.responseMimeType === 'application/json' || !!p.responseJsonSchema;
const messages = p => [{role:'system',content:(p.systemPrompt||'')+(jsonRequested(p)?'\nReturn only a valid JSON object.':'' )},{role:'user',content:p.userMessage||''}];
function result(provider, model, text, usage, p, start) {
  if (typeof text !== 'string' || !text.trim()) throw Error(provider+' incomplete response');
  if (jsonRequested(p)) {
    // Some models wrap otherwise complete JSON in a single Markdown fence.
    // Only accept the entire response as strict JSON; never salvage partial objects.
    text = text.trim();
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    if (fenced) text = fenced[1].trim();
    try { JSON.parse(text); } catch { throw Error(provider+' invalid JSON response'); }
  }
  const promptTokens = Number(usage?.prompt_tokens)||0, completionTokens=Number(usage?.completion_tokens)||0;
  return {text,provider,modelUsed:model,tokensUsed:Number(usage?.total_tokens)||promptTokens+completionTokens,promptTokens,completionTokens,costUsd:0,simulated:false,durationMs:Date.now()-start};
}
class QuotaClient {
  constructor({fetchImpl=globalThis.fetch,maxDaily,maxMinute}={}) {Object.assign(this,{fetchImpl,maxDaily,maxMinute,timestamps:[],cooldownUntil:0});}
  reserve(){
    const now=Date.now(); this.timestamps=this.timestamps.filter(t=>t>now-86400000);
    if(now<this.cooldownUntil||this.timestamps.length>=this.maxDaily||this.timestamps.filter(t=>t>now-60000).length>=this.maxMinute)throw Error('Free quota temporarily unavailable');
    this.timestamps.push(now);
  }
  async request(url,opts,p){
    let res;try{res=await this.fetchImpl(url,{...opts,redirect:'error',signal:AbortSignal.timeout(Math.min(120000,Math.max(1000,p.timeoutMs||60000)))});}catch{throw Error('Provider network request failed');}
    if(!res.ok){
      if(res.status===429){const wait=Number(res.headers?.get('retry-after')); this.cooldownUntil=Date.now()+Math.max(60000,Math.min(86400000,(Number.isFinite(wait)?wait:60)*1000));}
      throw Error('Provider HTTP '+res.status);
    }
    try{return await res.json();}catch{throw Error('Provider incomplete response');}
  }
  async chat(url,key,model,p,extra={}){
    this.reserve();const started=Date.now();
    const data=await this.request(url,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({model,messages:messages(p),temperature:p.temperature??0.2,max_completion_tokens:Math.min(8192,p.maxOutputTokens||8192),stream:false,...extra})},p);
    if(Number(data.usage?.cost||0)>0||Number(data.usage?.total_cost||0)>0)throw Error('Unexpected nonzero cost');
    const choice=data.choices?.[0];
    if(choice?.finish_reason!=='stop')throw Error('Provider incomplete response');
    return result(this.provider,model,choice.message?.content,data.usage,p,started);
  }
}
export class CloudflareFreeClient extends QuotaClient {
  constructor({apiKey=process.env.CLOUDFLARE_AI_API_TOKEN||process.env.CLOUDFLARE_API_TOKEN, accountId=process.env.CLOUDFLARE_ACCOUNT_ID, freePlanVerified=process.env.CLOUDFLARE_AI_FREE_PLAN_VERIFIED==='true',fetchImpl}={}){
    super({fetchImpl,maxDaily:40,maxMinute:5});
    this.apiKey=freePlanVerified&&/^[a-f0-9]{32}$/i.test(accountId||'')?apiKey:null;
    this.accountId=accountId;this.provider='cloudflare';this.model=CF_MODELS[0];this.models=CF_MODELS;this.modelCooldowns=new Map();
  }
  async generate(p){
    if(!this.apiKey)throw Error('Cloudflare free plan not configured');
    // Workers Free enforces the account-wide neuron limit. Never select gateway or third-party models.
    const errors=[];
    const preferred=CF_MODELS.includes(p.preferredCloudflareModel)?p.preferredCloudflareModel:CF_MODELS[0];
    const order=[preferred,...CF_MODELS.filter(model=>model!==preferred)];
    for(const model of order){
      if((this.modelCooldowns.get(model)||0)>Date.now())continue;
      try{
        const answer=await this.chat('https://api.cloudflare.com/client/v4/accounts/'+this.accountId+'/ai/v1/chat/completions',this.apiKey,model,p,{
          chat_template_kwargs:{enable_thinking:false},store:false,
          ...(jsonRequested(p)?{response_format:{type:'json_object'}}:{})
        });
        return {...answer,fallbackTriggered:model!==preferred};
      }catch(err){
        // Account quota/auth/cost failures affect every model. Never spend another call.
        if(/quota|HTTP (?:400|401|402|403|429)|not configured|nonzero cost/i.test(err.message))throw err;
        if(/network request failed|HTTP (?:408|5\d\d)/i.test(err.message))this.modelCooldowns.set(model,Date.now()+90000);
        if(/HTTP (?:404|410)/i.test(err.message))this.modelCooldowns.set(model,Date.now()+3600000);
        errors.push(err.message);
      }
    }
    throw Error('Cloudflare models unavailable: '+(errors.join('; ')||'model cooldown'));
  }
}
export class PollinationsFreeClient extends QuotaClient {
  constructor({apiKey=process.env.POLLINATIONS_API_KEY,questOnlyVerified=process.env.POLLINATIONS_QUEST_ONLY_VERIFIED==='true',model=process.env.POLLINATIONS_FREE_MODEL,fetchImpl}={}){
    super({fetchImpl,maxDaily:2000,maxMinute:20});this.apiKey=questOnlyVerified&&typeof model==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,100}$/.test(model)?apiKey:null;this.provider='pollinations';this.model=model;
  }
  async generate(p){
    if(!this.apiKey)throw Error('Pollinations Quest-only key and free model not configured');
    // Prices can change: require the exact advertised official zero-price model before every call.
    const catalog=await this.request(POLL_CATALOG,{method:'GET',headers:{Authorization:'Bearer '+this.apiKey}},p);
    const rows=Array.isArray(catalog)?catalog:Array.isArray(catalog.data)?catalog.data:Array.isArray(catalog.models)?catalog.models:[];
    const match=rows.find(m=>(m.name===this.model||m.id===this.model)&&!m.agent&&(!Array.isArray(m.required_safety)||m.required_safety.length===0));
    if(!match)throw Error('Pollinations free model no longer available');
    return this.chat(POLL_CHAT,this.apiKey,this.model,p,{...(jsonRequested(p)?{response_format:{type:'json_object'}}:{})});
  }
}
export class OllamaLocalClient extends QuotaClient {
  constructor({enabled=process.env.OLLAMA_LOCAL_ENABLED==='true',fetchImpl}={}){
    super({fetchImpl,maxDaily:Infinity,maxMinute:6}); this.apiKey=enabled?'local-only':null; this.provider='ollama';this.model=LOCAL_MODEL;
  }
  async generate(p){
    if(!this.apiKey)throw Error('Local Ollama not enabled');
    this.reserve();const started=Date.now();
    const data=await this.request('http://127.0.0.1:11434/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:LOCAL_MODEL,messages:messages(p),stream:false,...(jsonRequested(p)?{format:'json'}:{}),options:{num_predict:Math.min(8192,p.maxOutputTokens||8192),temperature:p.temperature??0.2}})},p);
    if(!data.done||data.done_reason!=='stop')throw Error('Ollama incomplete response');
    return result(this.provider,LOCAL_MODEL,data.message?.content,{prompt_tokens:data.prompt_eval_count,completion_tokens:data.eval_count},p,started);
  }
}
export const extraFreeProviders=Object.freeze(['cloudflare','pollinations','ollama']);
