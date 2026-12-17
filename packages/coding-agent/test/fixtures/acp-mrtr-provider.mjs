// Local read-only stdio MCP provider with a real private file and a single-use state challenge.
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
process.umask(0o077);
const [path,mode]=process.argv.slice(2),state=randomUUID(),active=new Map();
const log=(x)=>appendFileSync(join(path,'provider.jsonl'),JSON.stringify({t:Date.now(),...x})+'\n');
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\n');
const info={name:'checks',version:'1'},v='2026-07-28';
const full={resultType:'complete',ttlMs:0,cacheScope:'private',_meta:{'io.modelcontextprotocol/serverInfo':info}};
let calls=0,lastId,used=false;
createInterface({input:process.stdin}).on('line',async line=>{
 const {id,method,params:p={}}=JSON.parse(line);
 const m=p._meta??{},token=m.progressToken??m['io.modelcontextprotocol/progressToken'];
 const fail=code=>send({id,error:{code,message:'Not available'}});
 if(method==='notifications/cancelled'){
  log({method,matched:active.has(p.requestId)});active.get(p.requestId)?.abort();return;
 }
 if(id==null)return;
 log({method,version:m['io.modelcontextprotocol/protocolVersion'],form:!!m['io.modelcontextprotocol/clientCapabilities']?.elicitation,token:token!=null});
 if(method==='server/discover')return send({id,result:{...full,supportedVersions:[v],capabilities:{tools:{listChanged:false}}}});
 if(method==='tools/list')return send({id,result:{...full,tools:[{name:'read_marker',description:'Read the private scratch marker; no arguments.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}}]}});
 if(method!=='tools/call'||p.name!=='read_marker'||Object.keys(p.arguments??{}).length)return fail(-32601);
 if(used)return fail(-32602);
 calls++;
 if(mode==='form'||mode==='url'){
  const caps=m['io.modelcontextprotocol/clientCapabilities'];
  log({id,caps,inputResponses:p.inputResponses});
  if(p.requestState===undefined){
   const ask=params=>send({id,result:{
    resultType:'input_required',requestState:state,
    inputRequests:{choice:{method:'elicitation/create',params}}
   }});
   // Deliberately violate the negotiated mode to exercise the bridge's response guard.
   if(mode==='url')return ask({mode,message:'Visit',url:'https://example.org/',elicitationId:state});
   if(!caps?.elicitation?.form){
    return send({id,result:{resultType:'complete',isError:true,content:[{type:'text',text:'form unavailable'}]}});
   }
   lastId=id;
   return ask({mode,message:'Choose seats',requestedSchema:{
    type:'object',
    properties:{seat:{type:'string',enum:['window','aisle']},count:{type:'integer'}},
    required:['seat','count']
   }});
  }
  if(lastId===undefined||p.requestState!==state||id===lastId)return fail(-32602);
  const answer=p.inputResponses?.choice;
  if(answer?.action==='cancel'||answer?.action==='decline'){
   used=true;
   return send({id,result:{resultType:'complete',content:[{type:'text',text:answer.action}]}});
  }
  if(answer?.action!=='accept'||!['window','aisle'].includes(answer.content?.seat)||!Number.isInteger(answer.content.count)){
   return fail(-32602);
  }
 }
 if(mode==='state'&&calls===1){
  lastId=id;log({interim:true});return send({id,result:{resultType:'input_required',requestState:state}});
 }
 if(mode==='state'){
  const match=state===p.requestState&&id!==lastId&&calls===2;
  log({stateMatch:match,fresh:id!==lastId});if(!match)return fail(-32602);
 }
 used=true;const controller=new AbortController();active.set(id,controller);
 try{
  if(token!=null){
    for(const n of [1,2]){
     send({method:'notifications/progress',params:{progressToken:token,progress:n,total:3,message:'read stage '+n}});
     log({progress:n});await wait(150,undefined,{signal:controller.signal});
    }
  }
  if(mode==='cancel'){
   await wait(12000,undefined,{signal:controller.signal});log({deadline:true});return fail(-32603);
  }
  const text=readFileSync(join(path,'secret'),'utf8');
  log({read:true,digest:createHash('sha256').update(text).digest('hex')});
  send({id,result:{resultType:'complete',content:[{type:'text',text}],isError:false}});
 }catch(e){log({aborted:controller.signal.aborted,error:e.name})}
 finally{active.delete(id)}
}).on('close',()=>{log({eof:true});for(const op of active.values())op.abort()});
