// Runs on trusted GitHub host, never in the generated-code container.
import {readFile,writeFile} from 'node:fs/promises';
const id=process.env.QA_JOB_ID;
const mode=process.argv[2],file=process.argv[3];
if(!/^[a-f0-9]{64}$/.test(id||'')||!['get','post'].includes(mode))process.exit(1);
const authUrl=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
authUrl.searchParams.set('audience','synapse-browser-qa:'+id);
const auth=await fetch(authUrl,{headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN},redirect:'error',signal:AbortSignal.timeout(10000)});
if(!auth.ok)throw Error('OIDC authentication unavailable');
const {value}=await auth.json();
const res=await fetch('https://virtual-company-backend.onrender.com/api/qa-runner/'+id,{method:mode==='get'?'GET':'POST',headers:{Authorization:'Bearer '+value,'Content-Type':'application/json'},body:mode==='post'?await readFile(file):undefined,redirect:'error',signal:AbortSignal.timeout(20000)});
if(!res.ok)throw Error('Synapse QA bridge rejected request: '+res.status);
if(mode==='get')await writeFile(file,Buffer.from(await res.arrayBuffer()),{mode:0o600});
