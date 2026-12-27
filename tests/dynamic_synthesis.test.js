import test from 'node:test';
import assert from 'node:assert/strict';
import {SoftwareSynthesizer} from '../src/core/softwareSynthesizer.js';
const minimum={apiJs:'export const notes=[];',testJs:'import { test } from "node:test"; import { createServer } from "../src/server.js"; test("HTTP",async()=>{const s=createServer(); await fetch("http://127.0.0.1:1234");});',indexHtml:'<!doctype html><h1>Notes</h1>',styleCss:'body{color:black}',appJs:'fetch("/api/notes")',prd:'# Notes',adr:'# Native Node'};
const options=(payload,inspect=()=>{})=>({generate:async input=>{inspect(input);return {text:JSON.stringify(payload),provider:'gemini',modelUsed:'fixture-model'};}});
test('explicit backend produces actual server entry and server start command',async()=>{
 const serverJs='import http from "node:http"; export function createServer(){return http.createServer(()=>{});} if(process.argv[1])createServer().listen(Number(process.env.PORT||3000),process.env.HOST||"127.0.0.1");';
 const result=await new SoftwareSynthesizer()._synthesizeWithGemini('Notes','Build a Node.js HTTP server and REST API for notes, no database.','WORKFLOW','Web App',{},options({...minimum,serverJs},r=>assert.match(r.systemPrompt,/MANDATORY SERVER CONTRACT/)));
 assert.equal(result.files.find(f=>f.path==='src/server.js').content,serverJs);
 assert.equal(JSON.parse(result.files.find(f=>f.path==='package.json').content).scripts.start,'node src/server.js');
});
test('explicit server prompt cannot silently produce static mock',async()=>{
 await assert.rejects(()=>new SoftwareSynthesizer()._synthesizeWithGemini('Notes','Build a REST API and backend for notes.','WORKFLOW','Web App',{},options(minimum)),/missing runnable serverJs/);
});
test('offline browser-only remains server-free',async()=>{
 const payload={...minimum,testJs:'import {test} from "node:test"; test("logic",()=>{});',appJs:'const data=localStorage.getItem("notes");localStorage.setItem("notes",data);',indexHtml:'<!doctype html><script type="module" src="app.js"></script>',serverJs:''};
 const result=await new SoftwareSynthesizer()._synthesizeWithGemini('Notes','Build offline browser-only notes with localStorage. No backend, no API.','WORKFLOW','Web App',{},options(payload,r=>assert.match(r.systemPrompt,/MANDATORY BROWSER STORAGE CONTRACT/)));
 assert.ok(!result.files.some(f=>f.path==='src/server.js'));
});
