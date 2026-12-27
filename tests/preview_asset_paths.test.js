import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPreviewAssetBase } from '../src/server/previewPaths.js';

const origin = 'https://preview.example';
test('root preview resolves public script and its sibling project module', () => {
  const html = applyPreviewAssetBase('<html><head><title>App</title></head><body><script type="module" src="app.js"></script></body></html>', 'proj-qa', 'public/index.html');
  const base = new URL(html.match(/<base href="([^"]+)"/)[1], origin);
  const script = new URL('app.js', base);
  assert.equal(script.pathname, '/api/projects/proj-qa/preview/public/app.js');
  assert.equal(new URL('../src/api.js', script).pathname, '/api/projects/proj-qa/preview/src/api.js');
  assert.equal(new URL('style.css', base).pathname, '/api/projects/proj-qa/preview/public/style.css');
});
test('root index and nested HTML maintain their actual directory', () => {
  assert.match(applyPreviewAssetBase('<h1>Root</h1>', 'proj-qa', 'index.html'), /href="\/api\/projects\/proj-qa\/preview\/"/);
  assert.match(applyPreviewAssetBase('<html><body>App</body></html>', 'proj-qa', 'public/pages/view.html'), /<head><base href="\/api\/projects\/proj-qa\/preview\/public\/pages\/">/);
});
