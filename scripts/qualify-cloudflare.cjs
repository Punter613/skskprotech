const {getProvider}=require('../src/services/ai/providerRegistry');
const {matchesSchema}=require('../src/services/ai/responseSchema');
(async()=>{
 const entry=getProvider('cloudflare');
 console.log('Configuration checks',JSON.stringify({accountIdValid:/^[a-f0-9]{32}$/i.test(String(process.env.CLOUDFLARE_ACCOUNT_ID||'').trim()),tokenPresent:Boolean(process.env.CLOUDFLARE_API_TOKEN?.trim()),modelPresent:Boolean(process.env.CLOUDFLARE_MODEL?.trim())}));
 if(!entry.configured()) throw Error('CI credential or model missing');
 const schema={type:'object',additionalProperties:false,required:['result'],properties:{result:{type:'string',enum:['verified']}}};
 for(const format of [{type:'json_object'},{type:'json_schema',json_schema:{name:'qualification',strict:true,schema}}]){
 console.log('Testing format',format.type);
 const result=await entry.adapter.chat({messages:[{role:'user',content:'Return only JSON with result equal to verified.'}],response_format:format,max_tokens:256,signal:AbortSignal.timeout(30000)});
 let parsed;
 try { parsed=JSON.parse(result.choices[0].message.content); } catch { console.error('Output is not valid JSON'); throw Error('Invalid JSON'); }
 if(!matchesSchema(parsed,schema)) { console.error('Output schema mismatch'); throw Error('Structured output mismatch'); }
 console.log(format.type+' PASS');
 }
})().catch(e=>{console.error('Qualification failed',Number(e.status)||'validation_or_configuration');process.exitCode=1});
