// Trusted, fixed fixture for infrastructure only. Tests actual HTTP POST/GET and reload.
export function dynamicBrowserFixture(){
 const files={
 'package.json':'{"type":"module"}',
 'public/index.html':'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>QA API fixture</title></head><body><label for="name">Name</label><input id="name"><button id="go">Add</button><p id="result"></p><script type="module" src="/app.js"></script></body></html>',
 'public/app.js':"const input=document.querySelector('#name'),out=document.querySelector('#result');async function load(){const r=await fetch('/api/note');if(!r.ok)throw Error('GET failed');out.textContent=(await r.json()).note;}document.querySelector('#go').onclick=async()=>{const r=await fetch('/api/note',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({note:input.value.trim()})});if(!r.ok)throw Error('POST failed');await load();};await load();",
 'src/server.js':"import http from 'node:http';import {readFile} from 'node:fs/promises';let note='';http.createServer(async(req,res)=>{if(req.url==='/api/note'){res.setHeader('Content-Type','application/json');if(req.method==='POST'){let data='';for await(const c of req)data+=c;note=JSON.parse(data).note;return res.end(JSON.stringify({ok:true}));}return res.end(JSON.stringify({note}));}if(req.url==='/favicon.ico'){res.statusCode=204;return res.end();}if(req.url==='/'||req.url==='/app.js'){res.setHeader('Content-Type',req.url==='/'?'text/html':'text/javascript');return res.end(await readFile(req.url==='/'?'public/index.html':'public/app.js'));}res.statusCode=404;res.end();}).listen(Number(process.env.PORT||3001),process.env.HOST||'127.0.0.1');"
 };
 const plan=[{requirementId:'INFRASTRUCTURE_ONLY',name:'Real API write and read across reload',steps:[{action:'fill',selector:'#name',value:' Backend smoke '},{action:'click',selector:'#go'},{action:'assertText',selector:'#result',value:'Backend smoke'},{action:'reload'},{action:'assertText',selector:'#result',value:'Backend smoke'}]}];
 return {files,plan};
}
