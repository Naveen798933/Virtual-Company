// Provider-side schema constrains syntax; runtime validation is still mandatory.
const fields = ['apiJs','serverJs','testJs','indexHtml','styleCss','appJs','prd','adr'];
export function generatedProjectSchema(requirementIds = []) {
  return {
    type:'object',
    properties:{
      ...Object.fromEntries(fields.map(k=>[k,{type:'string'}])),
      browserTests:{
        type:'array', minItems:1, maxItems:5, items:{
          type:'object',
          properties:{
            requirementId:{type:'string',...(requirementIds.length?{enum:requirementIds}:{})},
            name:{type:'string'},
            steps:{type:'array',minItems:2,maxItems:14,items:{
              type:'object',
              properties:{
                action:{type:'string',enum:['fill','click','check','reload','assertText','assertVisible','assertCount','assertValue','assertChecked']},
                selector:{type:'string'},
                value:{anyOf:[{type:'string'},{type:'integer'},{type:'boolean'}]}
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
  return result;
}
