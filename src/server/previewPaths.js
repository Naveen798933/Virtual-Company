import path from 'node:path';

/** Preserve the original project-relative asset layout behind the preview router. */
export function applyPreviewAssetBase(html, projectId, targetFile) {
  if (/<base\b[^>]*>/i.test(html)) return html;
  const directory = path.posix.dirname(targetFile);
  const relative = directory === '.' ? '' : directory.split('/').map(encodeURIComponent).join('/') + '/';
  const base = '<base href="/api/projects/' + encodeURIComponent(projectId) + '/preview/' + relative + '">';
  if (/<head(?:\s[^>]*)?>/i.test(html)) return html.replace(/<head(?:\s[^>]*)?>/i, tag => tag + base);
  if (/<html(?:\s[^>]*)?>/i.test(html)) return html.replace(/<html(?:\s[^>]*)?>/i, tag => tag + '<head>' + base + '</head>');
  return base + html;
}
