// Release of the cutover publication hold (Issue #47 / TD #7254702454). The hold is cleared ONLY when the canonical path really finished for ONE accepted-main sha and the two pinned
// candidates, and the existing acceptance checks pass against the same state: this module only COMBINES existing checks through injectable ports (the real ports spawn the existing
// verify commands and read provider metadata); it introduces no new verification mechanism.
import {migrationPlan} from '../packages/db/src/index';
import {holdDirectory,pinCandidate,readHold,releaseHold} from './production-publication-hold';

export type DeploymentInfo={projectId:string|null;target:string|null;readyState:string|null;createdAt:number|null};
export type ReleaseGate={
 /** Exact accepted-main sha of this clean checkout (throws if not accepted main). */
 acceptedSha():string;
 /** The deployment a FORMAL production alias host points at (read back from the alias itself), or null. */
 aliasDeployment(host:string):Promise<string|null>;
 deploymentInfo(deploymentId:string):Promise<DeploymentInfo|null>;
 /** Activation marker present and writes enabled on the target. */
 targetActivated(target:string):Promise<boolean>;
 /** POST_SWITCH bindings reconciliation is CONSISTENT (epoch = the hold's placement time). */
 bindingsConsistent(target:string,epochMs:number):Promise<boolean>;
 /** The REAL result objects of the existing read-only verifiers (judged below, never an exit code). */
 verifyTargetResult():Promise<unknown>;
 verifyGroupResult(target:string):Promise<unknown>;
};
export const MAIN_PROJECT_ID='prj_ehUMOzM77em9DVnHJBJffncD5hg7',WEBHOOK_PROJECT_ID='prj_lQD8NCfFfxbgBLBbwtAgFIQV49ka';
/** The two FORMAL production aliases. */
export const MAIN_HOST='salomon-rental.yuge-zao.com',WEBHOOK_HOST='zao-rental-webhook-production.vercel.app';
/** Registry length the adopted target must have (the full canonical plan). */
const fail=(c:string)=>new Error('PRODUCTION_PUBLICATION_'+c);

/** Judges the REAL `verify-target` result: exact status (never an exit code), this accepted-main sha, the full registry, service connections explicitly NOT proven (acceptance of those is separate). */
export function judgeVerifyTarget(r:unknown,authorizedSha:string,registryLength:number):boolean{
 const x=r as {status?:unknown;sourceSha?:unknown;registry?:unknown;schemaUnchanged?:unknown;serviceConnections?:unknown}|null;
 return x!==null&&typeof x==='object'&&(x.status==='CUTOVER_TARGET_FULLY_VERIFIED'||x.status==='CUTOVER_TARGET_STRUCTURE_ONLY_PASS')&&x.sourceSha===authorizedSha&&x.registry===registryLength&&x.schemaUnchanged===true&&x.serviceConnections==='NOT_PROVEN_BY_THIS_COMMAND';
}
/** Judges the REAL group verification of the ADOPTED TARGET at the full plan: status, registry length, custody link applied, group role NOLOGIN. An old-DB 64/65 result never matches. */
export function judgeVerifyGroup(r:unknown,registryLength:number):boolean{
 const x=r as {status?:unknown;registry?:unknown;custodyLink?:unknown;groupRoleLogin?:unknown}|null;
 return x!==null&&typeof x==='object'&&x.status==='PRODUCTION_GROUP_VERIFIED'&&x.registry===registryLength&&x.custodyLink==='APPLIED'&&x.groupRoleLogin===false;
}

/** Pins the webhook candidate: authorized hold + this checkout == the authorized sha + the deployment is the webhook project's own READY production candidate CREATED AFTER the authorization
 *  (an older READY production deployment can never be pinned) and not yet serving the formal alias. */
export async function pinWebhookCandidate(gate:ReleaseGate,deploymentId:string,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null||h==='MALFORMED'||h.state!=='PUBLICATION_AUTHORIZED')throw fail('HELD');
 if(gate.acceptedSha()!==h.authorizedSha)throw fail('AUTHORIZATION_MISMATCH');
 const d=await gate.deploymentInfo(deploymentId);
 if(!d||d.projectId!==WEBHOOK_PROJECT_ID||d.target!=='production'||d.readyState!=='READY'||d.createdAt===null||d.createdAt<Date.parse(h.authorizedAt!))throw fail('CANDIDATE_REFUSED');
 if((await gate.aliasDeployment(WEBHOOK_HOST))===deploymentId)throw fail('CANDIDATE_REFUSED');
 return pinCandidate('webhook',deploymentId,dir);
}

export async function releaseAfterAcceptance(target:string,gate:ReleaseGate,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null)return false;
 if(h==='MALFORMED'||h.target!==target||h.state!=='PUBLICATION_AUTHORIZED')throw fail('HOLD_RELEASE_REFUSED');
 if(gate.acceptedSha()!==h.authorizedSha)throw fail('AUTHORIZATION_MISMATCH');
 const main=h.candidates?.main,hook=h.candidates?.webhook;
 if(!h.postAttested||!main||!hook||h.postAttested.deploymentId!==main)throw fail('RELEASE_EVIDENCE_MISSING');
 if((await gate.aliasDeployment(MAIN_HOST))!==main)throw fail('RELEASE_MAIN_ALIAS_NOT_CANDIDATE');
 if((await gate.aliasDeployment(WEBHOOK_HOST))!==hook)throw fail('RELEASE_WEBHOOK_ALIAS_NOT_CANDIDATE');
 if(!(await gate.targetActivated(target)))throw fail('HOLD_NOT_ACTIVATED');
 if(!(await gate.bindingsConsistent(target,Date.parse(h.placedAt))))throw fail('HOLD_BINDINGS_NOT_CONSISTENT');
 if(!judgeVerifyTarget(await gate.verifyTargetResult(),h.authorizedSha!,migrationPlan.length))throw fail('RELEASE_VERIFY_TARGET_FAILED');
 if(!judgeVerifyGroup(await gate.verifyGroupResult(target),migrationPlan.length))throw fail('RELEASE_VERIFY_GROUP_FAILED');
 return releaseHold(target,dir);
}
