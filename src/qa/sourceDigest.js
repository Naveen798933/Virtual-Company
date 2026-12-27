import crypto from 'node:crypto';
export function sourceDigest(sandbox, projectId) {
  const digest=crypto.createHash('sha256');
  for(const file of sandbox.listFiles(projectId).filter(p=>!p.split('/').some(part=>part.startsWith('.')||['node_modules','reports','logs'].includes(part))).sort()){
    const content=Buffer.from(sandbox.readFileSafely(projectId,file));
    digest.update(JSON.stringify([file,content.length]));digest.update(content);
  }
  return digest.digest('hex');
}
export function parseApprovalPayload(payload) {
  try{return typeof payload==='string'?JSON.parse(payload):payload||{};}catch{return {};}
}
