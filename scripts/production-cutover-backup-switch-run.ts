// Entry point: `npm run production:cutover-backup-switch -- <neondb_v65|neondb_v65b>` (called inside the window after the activation boundary; design in production-cutover-backup-switch.ts).
import {CUTOVER_TARGETS} from './production-cutover-bindings';
import {gitHubCliPort,neonCliPort,productionPorts as backupPorts,clientTransportVerified} from './production-backup-credential';
import {assertAcceptedMainRelease,assertNoTlsOverrides} from './lib/production-owner-session';
import {productionPorts} from './production-cutover-run';
import {readActivationMarker,readFenceState} from './production-cutover';
import {ghRunsPort,safeSwitchCode,switchBackup} from './production-cutover-backup-switch';
import {r2ObjectSha256} from './production-cutover-backup-readback';
import {chmodSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [target,...rest]=process.argv.slice(2);
try{
 if(rest.length||!(CUTOVER_TARGETS as readonly string[]).includes(target??''))throw new Error('PRODUCTION_CUTOVER_BACKUP_SWITCH_ARGUMENTS_REJECTED');
 assertNoTlsOverrides();assertAcceptedMainRelease();
 const runner=productionPorts(),backup=backupPorts();
 // Only after the window's irreversible boundary and with writes enabled on the target: before that the source is still the live database and its backup must keep running.
 {const h=await runner.openOwner(target!);
  try{
   if(await readActivationMarker(h.pool,target!)===null)throw new Error('PRODUCTION_CUTOVER_BACKUP_SWITCH_NOT_ACTIVATED');
   if((await readFenceState(h.pool,target!,[])).dbSetting==='on')throw new Error('PRODUCTION_CUTOVER_BACKUP_SWITCH_TARGET_READ_ONLY');
  }finally{await h.close();}}
 const endpoints=(await neonCliPort().get(`/projects/curly-union-23141081/branches/br-long-king-azkou4fy/endpoints`) as {endpoints?:Array<{type?:string;branch_id?:string;host?:string}>}).endpoints??[];
 const rw=endpoints.filter(e=>e.type==='read_write'&&e.branch_id==='br-long-king-azkou4fy');
 if(rw.length!==1||typeof rw[0]!.host!=='string')throw new Error('PRODUCTION_CUTOVER_BACKUP_SWITCH_ENDPOINT_AMBIGUOUS');
 void clientTransportVerified;
 const result=await switchBackup({
  openOwner:async database=>{const h=await runner.openOwner(database);const c=await h.pool.connect();
   return {query:(sql:string,params?:unknown[])=>c.query(sql,params as never) as never,end:async()=>{c.release();await h.close();}};},
  objectSha256:r2ObjectSha256(),connectBackup:backup.connectBackup,github:gitHubCliPort(),runs:ghRunsPort(),host:rw[0]!.host,expectTls:true,now:()=>new Date(),
 },'neondb',target!);
 // The record the publication release requires: written only now, after a real run against the target stored an object whose ciphertext hash matched the R2 readback and the old role was retired.
 {const dir=join(process.cwd(),'.local/evidence/production-cutover');mkdirSync(dir,{recursive:true,mode:0o700});const f=join(dir,'backup-switch.json');
  writeFileSync(f,JSON.stringify({version:result.version,state:result.state,target:result.target,runId:result.runId,scheduledAt:result.scheduledAt,objectKey:result.objectKey,ciphertextSha256:result.ciphertextSha256,at:new Date().toISOString()}),{mode:0o600});chmodSync(f,0o600);}
 console.log(JSON.stringify({status:'CUTOVER_BACKUP_SWITCHED',...result}));
}catch(e){
 console.error(JSON.stringify({status:'STOP',code:safeSwitchCode(e),cause:typeof (e as {cause?:unknown}).cause==='string'&&/^PRODUCTION_CUTOVER_[A-Z0-9_]+$/.test((e as {cause:string}).cause)?(e as {cause:string}).cause:null}));
 process.exit(1);
}
