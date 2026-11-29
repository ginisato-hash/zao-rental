// PUBLICATION HOLD shared by credential issuance and the normal release path (Issue #47 / TD #7248999783 §3).
// Once the Production Vercel variables of the main/webhook projects start moving to the NEW database's credentials, any deployment built from them (a stage, a promote, a webhook
// candidate) would mix old names with new secrets. The hold is placed BEFORE the first write, survives success AND partial failure of the issuance (it is only cleared by the explicit
// release after the cutover switch is verified), and is checked by the mandatory stage/post attestation and by `production:publication-hold-check` (to be run before any webhook candidate).
// The file lives in the operator's home (not in a worktree) so a clean checkout of the accepted main sees the same hold. It carries no secret.
import {chmodSync,existsSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

export const HOLD_VERSION='production-publication-hold/1';
export const HOLD_FILE='publication-hold.json';
/** Fixed location (no environment override: an override would be a bypass). Tests pass an explicit directory. */
export const holdDirectory=()=>join(homedir(),'.zao-rental-cutover');
const fail=(code:string)=>new Error(code);
/** HELD = nothing may be published. PUBLICATION_AUTHORIZED = ONLY the canonical release path (stage/post attestation of exactly `authorizedSha`, the webhook candidate) may run; it is granted by
 *  `production:publication-hold-authorize` after the cutover boundary and a consistent POST_SWITCH bindings reconciliation, and is cleared only by the release after a post attestation PASS. */
export type Hold={version:typeof HOLD_VERSION;state:'HELD'|'PUBLICATION_AUTHORIZED';target:string;reason:string;placedAt:string;authorizedAt?:string;authorizedSha?:string;postAttested?:{deploymentId:string;releaseSha:string;at:string};/** The ONE candidate per project the canonical path may promote (main: pinned by its stage PASS; webhook: pinned by `check webhook <dpl>`). */candidates?:{main?:string;webhook?:string}};
const SHA40=/^[0-9a-f]{40}$/,DPL=/^dpl_[A-Za-z0-9]{20,40}$/;
const TARGET=/^neondb_v65b?$/;

/** Fail-closed read: absent = null; present but unreadable/malformed = still HELD (never silently released). */
export function readHold(dir:string=holdDirectory()):Hold|'MALFORMED'|null{
 const p=join(dir,HOLD_FILE);
 if(!existsSync(p))return null;
 try{
  if(!lstatSync(p).isFile()||lstatSync(p).size>4096)return 'MALFORMED';
  const h=JSON.parse(readFileSync(p,'utf8')) as Partial<Hold>;
  const base=h.version===HOLD_VERSION&&(h.state==='HELD'||h.state==='PUBLICATION_AUTHORIZED')&&typeof h.target==='string'&&TARGET.test(h.target)&&typeof h.reason==='string'&&typeof h.placedAt==='string';
  if(!base)return 'MALFORMED';
  if(h.state==='HELD')return h.authorizedAt===undefined&&h.authorizedSha===undefined&&h.postAttested===undefined?h as Hold:'MALFORMED';
  const pa=h.postAttested;
  const c=h.candidates;
  if(c!==undefined&&!(typeof c==='object'&&c!==null&&(c.main===undefined||DPL.test(String(c.main)))&&(c.webhook===undefined||DPL.test(String(c.webhook)))))return 'MALFORMED';
  if(pa!==undefined&&pa.deploymentId!==c?.main)return 'MALFORMED';
  return typeof h.authorizedAt==='string'&&typeof h.authorizedSha==='string'&&SHA40.test(h.authorizedSha)&&(pa===undefined||(typeof pa.deploymentId==='string'&&DPL.test(pa.deploymentId)&&pa.releaseSha===h.authorizedSha&&typeof pa.at==='string'))?h as Hold:'MALFORMED';
 }catch{return 'MALFORMED';}
}
/** Idempotent for the same target; a hold for a different target is never overwritten. */
export function placeHold(target:string,reason:string,now:Date,dir:string=holdDirectory()):Hold{
 if(!TARGET.test(target))throw fail('PRODUCTION_PUBLICATION_HOLD_TARGET_REFUSED');
 const existing=readHold(dir);
 if(existing==='MALFORMED')throw fail('PRODUCTION_PUBLICATION_HOLD_MALFORMED');
 if(existing){if(existing.target!==target)throw fail('PRODUCTION_PUBLICATION_HOLD_OTHER_TARGET');return existing;}
 mkdirSync(dir,{recursive:true,mode:0o700});
 const hold:Hold={version:HOLD_VERSION,state:'HELD',target,reason:reason.replace(/[^A-Z0-9_]/g,'').slice(0,60)||'CUTOVER',placedAt:now.toISOString()};
 const tmp=join(dir,HOLD_FILE+'.tmp');
 writeFileSync(tmp,JSON.stringify(hold),{mode:0o600});chmodSync(tmp,0o600);renameSync(tmp,join(dir,HOLD_FILE));
 return hold;
}
function write(dir:string,hold:Hold){
 const tmp=join(dir,HOLD_FILE+'.tmp');
 writeFileSync(tmp,JSON.stringify(hold),{mode:0o600});chmodSync(tmp,0o600);renameSync(tmp,join(dir,HOLD_FILE));
}
/** HELD -> PUBLICATION_AUTHORIZED for exactly this accepted-main sha. Idempotent for the same sha; a different sha (or `resetEvidence` for the same one, e.g. a failed candidate that must be recreated) re-authorizes and invalidates the old candidates and evidence. */
export function authorizeHold(target:string,sha:string,now:Date,dir:string=holdDirectory(),resetEvidence=false):Hold{
 const h=readHold(dir);
 if(h===null)throw fail('PRODUCTION_PUBLICATION_HOLD_NOT_PLACED');
 if(h==='MALFORMED'||h.target!==target||!SHA40.test(sha))throw fail('PRODUCTION_PUBLICATION_HOLD_AUTHORIZE_REFUSED');
 if(h.state==='PUBLICATION_AUTHORIZED'&&h.authorizedSha===sha&&!resetEvidence)return h;
 // First authorization, or a forward-fix RE-authorization for a new accepted-main sha: the hold is never dropped, the old authorization, candidates and post evidence are invalidated.
 const {authorizedAt:_a,authorizedSha:_s,postAttested:_p,candidates:_c,...base}=h;void _a;void _s;void _p;void _c;
 const a:Hold={...base,state:'PUBLICATION_AUTHORIZED',authorizedAt:now.toISOString(),authorizedSha:sha};write(dir,a);return a;
}
/** Recorded by a post attestation PASS of exactly the authorized sha; it is the evidence the release requires (the app is serving the accepted release from the promoted deployment). */
export function recordPostAttested(deploymentId:string,releaseSha:string,now:Date,dir:string=holdDirectory()):Hold{
 const h=readHold(dir);
 if(h===null||h==='MALFORMED'||h.state!=='PUBLICATION_AUTHORIZED'||h.authorizedSha!==releaseSha||!DPL.test(deploymentId)||h.candidates?.main!==deploymentId)throw fail('PRODUCTION_PUBLICATION_HOLD_ATTEST_RECORD_REFUSED');
 const a:Hold={...h,postAttested:{deploymentId,releaseSha,at:now.toISOString()}};write(dir,a);return a;
}
/** Pins the single candidate of one project (authorized hold only); immutable until the next (re)authorization. */
export function pinCandidate(kind:'main'|'webhook',deploymentId:string,dir:string=holdDirectory()):Hold{
 const h=readHold(dir);
 if(h===null||h==='MALFORMED'||h.state!=='PUBLICATION_AUTHORIZED'||!DPL.test(deploymentId))throw fail('PRODUCTION_PUBLICATION_HOLD_CANDIDATE_REFUSED');
 // A pin never moves: the same candidate again is a no-op, a different one needs a (re)authorization that invalidates the evidence.
 const existing=h.candidates?.[kind];
 if(existing!==undefined){if(existing===deploymentId)return h;throw fail('PRODUCTION_PUBLICATION_HOLD_CANDIDATE_PINNED');}
 const a:Hold={...h,candidates:{...h.candidates,[kind]:deploymentId}};write(dir,a);return a;
}
/** Removes the hold ONLY from PUBLICATION_AUTHORIZED with a recorded post attestation of the authorized sha. A plain HELD hold is never released (abandoning is a manual, documented act). */
export function releaseHold(target:string,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null)return false;
 if(h==='MALFORMED'||h.target!==target||h.state!=='PUBLICATION_AUTHORIZED'||!h.postAttested)throw fail('PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED');
 unlinkSync(join(dir,HOLD_FILE));return true;
}
/** Ordinary publication is free ONLY with no hold at all; an authorized hold admits the canonical release path alone. */
export function assertNoPublicationHold(dir:string=holdDirectory()){
 if(readHold(dir)!==null)throw fail('PRODUCTION_PUBLICATION_HELD_BY_CUTOVER');
}
