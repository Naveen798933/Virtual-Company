import {writeFile} from 'node:fs/promises';
const assets={
 'public/index.html':'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Browser check</title><label for="name">Name</label><input id="name"><button id="go">Add</button><p id="result"></p><script type="module" src="./app.js"></script></html>',
 'public/app.js':"import {clean} from './logic.js';document.querySelector('#go').onclick=()=>{document.querySelector('#result').textContent=clean(document.querySelector('#name').value);};",
 'public/logic.js':'export const clean=value=>value.trim();'
};
const plan=[{steps:[{action:'fill',selector:'#name',value:' Browser smoke '},{action:'click',selector:'#go'},{action:'assertText',selector:'#result',value:'Browser smoke'}]}];
await writeFile(process.argv[2],JSON.stringify({assets:Object.entries(assets).map(([path,content])=>({path,content:Buffer.from(content).toString('base64')})),plan}));
