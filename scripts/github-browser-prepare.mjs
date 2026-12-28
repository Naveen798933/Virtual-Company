// Host-side materialization only. Never import or execute generated files.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
export async function prepare(root){
 const payload=JSON.parse(await readFile(path.join(root,'payload.json'),'utf8'));
 const entry=payload.entry||null;
 if(entry&&!['src/server.js','src/server/index.js'].includes(entry))throw Error('Unsupported entry');
 if(!Array.isArray(payload.assets)||payload.assets.length>250||!Array.isArray(payload.plan))throw Error('Invalid payload');
 const seen=new Set();let size=0;
 for(const a of payload.assets){
   const name=a.path;
   if(typeof name!=='string'||!name.split('/').every(x=>x&&x!=='.'&&x!=='..'&&!x.startsWith('.')&&!x.includes('\\')&&!['node_modules','reports','logs'].includes(x))||!(name.startsWith('public/')||(entry&&(name.startsWith('src/')||name.startsWith('db/')||name==='package.json')))||seen.has(name))throw Error('Unsafe file');
   seen.add(name);const data=Buffer.from(a.content,'base64');size+=data.length;
   if(size>1_200_000)throw Error('Payload too large');
   if(name==='package.json'){
     const manifest=JSON.parse(data.toString());
     if(['dependencies','devDependencies','optionalDependencies','peerDependencies'].some(k=>Object.keys(manifest[k]||{}).length))throw Error('External dependencies unsupported');
   }
   if(entry){
     const dest=path.join(root,'app',name);
     await mkdir(path.dirname(dest),{recursive:true,mode:0o755});
     await writeFile(dest,data,{mode:0o644,flag:'wx'});
   }
 }
 if(entry)await mkdir(path.join(root,'app','data'),{recursive:true,mode:0o755});
 if(!seen.has('public/index.html')||(entry&&!seen.has(entry)))throw Error('Missing required app files');
 await writeFile(path.join(root,'browser.json'),JSON.stringify({mode:entry?'dynamic':'static',assets:entry?[]:payload.assets,plan:payload.plan}),{mode:0o644,flag:'wx'});
 await writeFile(path.join(root,'entry.txt'),entry||'',{mode:0o600,flag:'wx'});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await prepare(process.argv[2]);
