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
 if(method!=='tools/call'||p.name!=='read_marker'||Object.keys(p.arguments??{}).length||used)return fail(-32601);
 calls++;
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
