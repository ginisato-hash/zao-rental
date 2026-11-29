// `npm run production:publication-hold-check`   exit 1 while a cutover publication hold exists (run before any main stage/promote and any webhook candidate deploy).
// `npm run production:publication-hold-authorize -- <target>`   HELD -> PUBLICATION_AUTHORIZED for the accepted-main sha, only after the activation boundary, writes enabled and a CONSISTENT POST_SWITCH bindings reconciliation.
// `npm run production:publication-hold-release -- <neondb_v65|neondb_v65b>`   clears the hold ONLY after the cutover boundary: activation marker present and writes enabled on the target.
import {CUTOVER_TARGETS} from './production-cutover-bindings';
import {assertAcceptedMainRelease,assertNoTlsOverrides} from './lib/production-owner-session';
import {authorizeHold,readHold,releaseHold} from './production-publication-hold';

const [command,target,...rest]=process.argv.slice(2);
try{
 if(command==='check'&&!target){
  const h=readHold();
  console.log(JSON.stringify(h===null?{status:'NO_HOLD'}:{status:h!=='MALFORMED'&&h.state==='PUBLICATION_AUTHORIZED'?'PUBLICATION_AUTHORIZED':'HELD',target:h==='MALFORMED'?null:h.target,reason:h==='MALFORMED'?'MALFORMED':h.reason}));
  process.exit(h===null||(h!=='MALFORMED'&&h.state==='PUBLICATION_AUTHORIZED')?0:1);
 }
 if((command!=='release'&&command!=='authorize')||rest.length||!(CUTOVER_TARGETS as readonly string[]).includes(target??''))throw new Error('PRODUCTION_PUBLICATION_HOLD_ARGUMENTS_REJECTED');
 assertNoTlsOverrides();const sha=assertAcceptedMainRelease();
 const {productionPorts}=await import('./production-cutover-run');
 const {readActivationMarker,readFenceState}=await import('./production-cutover');
 const h=await productionPorts().openOwner(target!);
 try{
  if(await readActivationMarker(h.pool,target!)===null)throw new Error('PRODUCTION_PUBLICATION_HOLD_NOT_ACTIVATED');
  if((await readFenceState(h.pool,target!,[])).dbSetting==='on')throw new Error('PRODUCTION_PUBLICATION_HOLD_TARGET_READ_ONLY');
 }finally{await h.close();}
 if(command==='authorize'){
  const hold=readHold();
  if(hold===null||hold==='MALFORMED')throw new Error('PRODUCTION_PUBLICATION_HOLD_NOT_PLACED');
  const {bindingStatus}=await import('./production-cutover-bindings-check');
  const b=await bindingStatus(target!,'POST_SWITCH',Date.parse(hold.placedAt));
  if(b.status!=='CONSISTENT')throw new Error('PRODUCTION_PUBLICATION_HOLD_BINDINGS_NOT_CONSISTENT');
  const a=authorizeHold(target!,sha,new Date());
  console.log(JSON.stringify({status:'PUBLICATION_AUTHORIZED',target:a.target,authorizedSha:a.authorizedSha}));process.exit(0);
 }
 console.log(JSON.stringify({status:releaseHold(target!)?'HOLD_RELEASED':'NO_HOLD'}));
}catch(e){
 const m=String((e as Error)?.message??'');
 console.error(JSON.stringify({status:'STOP',code:/^PRODUCTION_PUBLICATION_[A-Z0-9_]{1,80}$/.test(m)?m:'PRODUCTION_PUBLICATION_HOLD_FAILED'}));process.exit(1);
}
