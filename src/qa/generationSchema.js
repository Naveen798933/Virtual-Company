// Provider-side schema constrains syntax; runtime validation is still mandatory.
const fields = ['apiJs','serverJs','testJs','indexHtml','styleCss','appJs','prd','adr'];
export function generatedProjectSchema() {
  return {
    type:'object',
    properties:{
      ...Object.fromEntries(fields.map(k=>[k,{type:'string'}])),
      browserTests:{
        type:'array', items:{
          type:'object',
          properties:{
            requirementId:{type:'string'},
            name:{type:'string'},
            steps:{type:'array',items:{
              type:'object',
              properties:{
                action:{type:'string'},
                selector:{type:'string'},
                value:{type:'string'}
              },required:['action']
            }}
          },required:['requirementId','name','steps']
        }
      }
    },required:['apiJs','serverJs','testJs','indexHtml','styleCss','appJs','browserTests']
  };
}
export function parseGeneratedProject(raw) {
  // Never repair truncated code, silently drop files, or reinterpret escapes.
  const text = String(raw || '').trim();
  const fenced = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  const result = JSON.parse(fenced ? fenced[1] : text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Model must return one generated-project object');
  for (const key of fields) if (key in result && typeof result[key] !== 'string') throw new Error('Invalid generated field: '+key);
  // Normalize only unambiguous scalar encodings; the browser gate still validates all actions, IDs and bounds.
  if (Array.isArray(result.browserTests)) for (const test of result.browserTests) {
    if (!Array.isArray(test?.steps)) continue;
    for (const step of test.steps) {
      if (step?.action === "assertCount" && typeof step.value === "string" && /^(?:0|[1-9][0-9]{0,2})$/.test(step.value)) step.value = Number(step.value);
      if (step?.action === "assertChecked" && ["true","false"].includes(step.value)) step.value = step.value === "true";
    }
  }
  return result;
}
