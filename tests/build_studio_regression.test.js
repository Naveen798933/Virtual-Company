import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function extract(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return source.slice(a, b);
}
const refresh = extract('  async function refreshBuildStudio()', '  function renderGitTimeline');
const gitRender = extract('  function renderGitTimeline', '  function renderFileExplorerTree');
const qa = extract('  async function refreshQAEvidence', '  function getFileIcon');

test('Build Studio refreshes QA and preview even if Git log fails', async () => {
  let qaProject, previewProject;
  const ctx = {
    buildStudioInitialized: true, buildStudioProjectId: 'p1', previewLease: null,
    state: { activeProject: { id: 'p1', status: 'READY_FOR_DEPLOYMENT' }, activeView: 'build' },
    document: { getElementById: () => null },
    fetch: async url => {
      if (url.endsWith('/git/log')) throw Error('Git unavailable');
      return { ok: true, json: async () => url.endsWith('/files') ? ['public/index.html'] : {} };
    },
    renderFileExplorerTree() {}, renderFileChips() {}, loadFileContent() {},
    launchProjectPreview(id) { previewProject = id; },
    refreshQAEvidence(id) { qaProject = id; }
  };
  await vm.runInNewContext(refresh + '\nrefreshBuildStudio()', ctx);
  assert.equal(qaProject, 'p1');
  assert.equal(previewProject, 'p1');
});

test('Git renderer handles empty logs and treats commit messages as text', () => {
  const node = () => ({ children: [], append(...items) { this.children.push(...items); }, replaceChildren() { this.children = []; this.textContent = ''; } });
  const timeline = node();
  const ctx = vm.createContext({document: { getElementById: () => timeline, createElement: node }});
  vm.runInContext(gitRender + '\nrenderGitTimeline([])', ctx);
  assert.match(timeline.textContent, /No commits/);
  const message = '<img src=x onerror=alert(1)>';
  ctx.commits = [{ message, hash: 'abc' }];
  vm.runInContext('renderGitTimeline(commits)', ctx);
  assert.equal(timeline.children[0].children[0].textContent, message);
});

test('Verified QA requires real browser proof as well as Node exit zero', async () => {
  for (const browserPassed of [true,false]) {
    let phase;
    const ctx = {
      state:{activeProject:{id:'p1',status:'READY_FOR_DEPLOYMENT'}},
      fetch:async()=>({ok:true,json:async()=>({diagnostics:{
        pipelineStages:{STAGE_QA:{testPassed:true,exitCode:0,correctionAttempts:1}},
        browserVerification:{browserRuntimeVerified:browserPassed,passed:browserPassed}
      }})}),
      renderBuildQA(p){phase=p;}
    };
    await vm.runInNewContext(qa+'\nrefreshQAEvidence("p1")',ctx);
    assert.equal(phase,browserPassed?'pass':'node');
  }
});
