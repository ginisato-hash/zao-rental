// `npm run production:publication-hold-check`   exit 1 while a cutover publication hold exists (run before any main stage/promote and any webhook candidate deploy).
// `npm run production:publication-hold-release -- <neondb_v65|neondb_v65b>`   clears the hold ONLY after the cutover boundary: activation marker present and writes enabled on the target.
import {CUTOVER_TARGETS} from './production-cutover-bindings';
import {assertAcceptedMainRelease,assertNoTlsOverrides} from './lib/production-owner-session';
import {readHold,releaseHold} from './production-publication-hold';

const [command,target,...rest]=process.argv.slice(2);
try{
 if(command==='check'&&!target){
  const h=readHold();
  console.log(JSON.stringify(h===null?{status:'NO_HOLD'}:{status:'HELD',target:h==='MALFORMED'?null:h.target,reason:h==='MALFORMED'?'MALFORMED':h.reason}));
  process.exit(h===null?0:1);
 }
 if(command!=='release'||rest.length||!(CUTOVER_TARGETS as readonly string[]).includes(target??''))throw new Error('PRODUCTION_PUBLICATION_HOLD_ARGUMENTS_REJECTED');
 assertNoTlsOverrides();assertAcceptedMainRelease();
 const {productionPorts}=await import('./production-cutover-run');
 const {readActivationMarker,readFenceState}=await import('./production-cutover');
 const h=await productionPorts().openOwner(target!);
 try{
  if(await readActivationMarker(h.pool,target!)===null)throw new Error('PRODUCTION_PUBLICATION_HOLD_NOT_ACTIVATED');
  if((await readFenceState(h.pool,target!,[])).dbSetting==='on')throw new Error('PRODUCTION_PUBLICATION_HOLD_TARGET_READ_ONLY');
 }finally{await h.close();}
 console.log(JSON.stringify({status:releaseHold(target!)?'HOLD_RELEASED':'NO_HOLD'}));
}catch(e){
 const m=String((e as Error)?.message??'');
 console.error(JSON.stringify({status:'STOP',code:/^PRODUCTION_PUBLICATION_[A-Z0-9_]{1,80}$/.test(m)?m:'PRODUCTION_PUBLICATION_HOLD_FAILED'}));process.exit(1);
}
