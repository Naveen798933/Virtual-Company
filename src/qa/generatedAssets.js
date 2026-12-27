import path from 'node:path';

// Generated browser modules are served from public/, never from private src/.
export function assertBrowserAssets(files) {
  const map = new Map(files.map(f => [f.path, f.content]));
  const list = [...map.keys()].filter(p => p.startsWith('public/') && /\.(?:html|js|mjs|css)$/i.test(p));
  const check = (from, raw, kind) => {
    if (/^(?:data:|blob:|#)/i.test(raw)) {
      if (kind === 'module') throw new Error('Browser module must be a local generated file: ' + raw);
      return;
    }
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) throw new Error('External browser dependency is not allowed: ' + raw);
    if (kind === 'module' && !/^\.?\.?\//.test(raw)) throw new Error('Bare browser module import is not supported: ' + raw);
    const clean = raw.split(/[?#]/)[0];
    const target = path.posix.normalize(clean.startsWith('/') ? 'public'+clean : path.posix.join(path.posix.dirname(from),clean));
    if (!target.startsWith('public/') || !map.has(target)) throw new Error('Missing browser '+kind+' '+raw+' referenced by '+from+' (expected '+target+')');
  };
  for (const file of list) {
    const code = map.get(file);
    if (file.endsWith('.html')) {
      for (const m of code.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) check(file,m[1],'script');
      for (const m of code.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+\.css(?:\?[^"']*)?)["']/gi)) check(file,m[1],'stylesheet');
    }
    if (/\.(js|mjs)$/.test(file)) {
      for (const m of code.matchAll(/(?:\b(?:import|export)\s+(?:[^;\n]*?\s+from\s*)?|\bimport\s*\(\s*)["']([^"']+)["']/g)) check(file,m[1],'module');
    }
  }
}

const actions = new Set(['fill','click','check','reload','assertText','assertVisible','assertCount','assertValue','assertChecked']);
export function normalizeBrowserPlan(raw, requirementIds = []) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) throw new Error('Provide 1–5 browser test cases with explicit steps');
  const ids = new Set(requirementIds);
  let total = 0;
  return raw.map((test,i)=>{
    if (!test || !Array.isArray(test.steps) || test.steps.length < 2 || test.steps.length > 14) throw new Error('Invalid browser test steps');
    if (!ids.has(test.requirementId)) throw new Error('Browser test must refer to a locked requirement ID');
    let acted = false, assertedAfterAction = false;
    const steps = test.steps.map(s=>{
      if (++total>42 || !actions.has(s?.action)) throw new Error('Unsupported or excessive browser test steps');
      if (s.action !== 'reload' && (typeof s.selector !== 'string' || !s.selector.trim() || s.selector.length>180)) throw new Error('Browser step needs a bounded CSS selector');
      if (['fill','assertText','assertValue'].includes(s.action) && (typeof s.value!=='string'||s.value.length>350)) throw new Error('Browser step needs a bounded string value');
      if (s.action==='assertCount' && (!Number.isInteger(s.value)||s.value<0||s.value>100)) throw new Error('Invalid expected count');
      if (s.action==='assertChecked' && typeof s.value!=='boolean') throw new Error('Invalid expected checked state');
      if (['fill','click','check','reload'].includes(s.action)) acted=true;
      else if (acted && s.action!=='assertVisible') assertedAfterAction=true;
      return {action:s.action, ...(s.action==='reload'?{}:{selector:s.selector.trim()}), ...(s.value===undefined?{}:{value:s.value})};
    });
    if (!acted || !assertedAfterAction) throw new Error('Browser test must include an interaction and a post-interaction value/text/count assertion');
    return {requirementId:test.requirementId,name:String(test.name||'Browser test '+(i+1)).slice(0,120),steps};
  });
}

// Only explicitly browser-only projects may deliver their generated shared logic
// as a public module. Never expose server-backed src/ files via this helper.
export function deliverBrowserOnlyModule(parsed) {
  if (typeof parsed.serverJs === 'string' && parsed.serverJs.trim()) {
    throw new Error('Browser-only project unexpectedly contains server code');
  }
  const api = parsed.apiJs;
  const app = parsed.appJs || '';
  const html = parsed.indexHtml;
  // Rewrite only module specifiers targeting the generated shared API file.
  const spec = /((?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["'])(?:\.\.\/src\/api\.js|\/src\/api\.js|\.\/src\/api\.js|\.\/api\.js|\/api\.js)(?=["'])/g;
  let used = false;
  const rewrite = source => source.replace(spec, (_, prefix) => {
    used = true;
    return prefix + './api.js';
  });
  const appJs = rewrite(app);
  const indexHtml = rewrite(html);
  if (!used) return {apiJs:api,appJs,indexHtml,publicApiJs:null};
  if (/\b(?:process\s*\.\s*env|require\s*\(|DatabaseSync)\b|(?:from|import)\s*["']node:|(?:from|import)\s*["'](?:\.\/|\.\.\/public\/)app\.js["']/.test(api)) {
    throw new Error('Generated shared browser logic contains server-only dependencies or a circular app import');
  }
  // A generated module, not pre-existing private server source. Asset validation
  // rejects any remaining missing, bare, remote or private dependencies.
  const defaultExport = /\bexport\s+default\b|\bas\s+default\b/.test(api);
  return {
    appJs,indexHtml,publicApiJs:api,
    apiJs:'export * from "../public/api.js";\n'+(defaultExport?'export { default } from "../public/api.js";\n':'')
  };
}
