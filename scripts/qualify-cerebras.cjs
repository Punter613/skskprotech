const {getProvider}=require('../src/services/ai/providerRegistry');
const {matchesSchema}=require('../src/services/ai/responseSchema');
(async()=>{
 const response=await fetch('https://api.cerebras.ai/v1/models',{headers:{Authorization:'Bearer '+process.env.CEREBRAS_API_KEY},signal:AbortSignal.timeout(15000)});
 if(!response.ok) throw Object.assign(Error('Model discovery failed'),{status:response.status});
 const catalog=await response.json();
 const ids=(catalog.data||[]).map(x=>x.id).filter(x=>typeof x==='string' && /^[a-zA-Z0-9._/-]{1,100}$/.test(x));
 console.log('Available model IDs:',JSON.stringify(ids));
 if(!ids.includes(process.env.CEREBRAS_MODEL)) throw Error('Candidate model absent from catalog');
 const entry=getProvider('cerebras');
 if(!entry.configured()) throw Error('CI credential or model missing');
 const schema={type:'object',additionalProperties:false,required:['result'],properties:{result:{type:'string',enum:['verified']}}};
 for(const format of [{type:'json_object'},{type:'json_schema',json_schema:{name:'qualification',strict:true,schema}}]){
 const result=await entry.adapter.chat({messages:[{role:'user',content:'Return only JSON with result equal to verified.'}],response_format:format,max_tokens:256,signal:AbortSignal.timeout(30000)});
 if(!matchesSchema(JSON.parse(result.choices[0].message.content),schema)) throw Error('Structured output mismatch');
 console.log(format.type+' PASS');
 }
})().catch(e=>{console.error('Qualification failed',Number(e.status)||'validation_or_configuration');process.exitCode=1});
