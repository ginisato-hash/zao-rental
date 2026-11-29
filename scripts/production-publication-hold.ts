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
export type Hold={version:typeof HOLD_VERSION;state:'HELD';target:string;reason:string;placedAt:string};
const TARGET=/^neondb_v65b?$/;

/** Fail-closed read: absent = null; present but unreadable/malformed = still HELD (never silently released). */
export function readHold(dir:string=holdDirectory()):Hold|'MALFORMED'|null{
 const p=join(dir,HOLD_FILE);
 if(!existsSync(p))return null;
 try{
  if(!lstatSync(p).isFile()||lstatSync(p).size>2048)return 'MALFORMED';
  const h=JSON.parse(readFileSync(p,'utf8')) as Partial<Hold>;
  return h.version===HOLD_VERSION&&h.state==='HELD'&&typeof h.target==='string'&&TARGET.test(h.target)&&typeof h.reason==='string'&&typeof h.placedAt==='string'?h as Hold:'MALFORMED';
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
export function releaseHold(target:string,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null)return false;
 if(h==='MALFORMED'||h.target!==target)throw fail('PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED');
 unlinkSync(join(dir,HOLD_FILE));return true;
}
export function assertNoPublicationHold(dir:string=holdDirectory()){
 if(readHold(dir)!==null)throw fail('PRODUCTION_PUBLICATION_HELD_BY_CUTOVER');
}
