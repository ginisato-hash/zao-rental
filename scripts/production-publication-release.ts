// Release of the cutover publication hold (Issue #47 / TD #7254702454). The hold is cleared ONLY when the canonical path really finished for ONE accepted-main sha and the two pinned
// candidates, and the existing acceptance checks pass against the same state: this module only COMBINES existing checks through injectable ports (the real ports spawn the existing
// verify commands and read provider metadata); it introduces no new verification mechanism.
import {holdDirectory,pinCandidate,readHold,releaseHold} from './production-publication-hold';

export type ReleaseGate={
 /** Exact accepted-main sha of this clean checkout (throws if not accepted main). */
 acceptedSha():string;
 /** The deployment currently serving production of a Vercel project (the formal alias target), or null. */
 productionDeployment(project:string):Promise<string|null>;
 /** Deployment belongs to the project, is production-targeted and READY. */
 deploymentOk(project:string,deploymentId:string):Promise<boolean>;
 /** Activation marker present and writes enabled on the target. */
 targetActivated(target:string):Promise<boolean>;
 /** POST_SWITCH bindings reconciliation is CONSISTENT (epoch = the hold's placement time). */
 bindingsConsistent(target:string,epochMs:number):Promise<boolean>;
 /** The existing `verify-target` and `verify-group` commands both pass. */
 verifyTarget():Promise<boolean>;
 verifyGroup():Promise<boolean>;
};
export const MAIN_PROJECT_ID='prj_ehUMOzM77em9DVnHJBJffncD5hg7',WEBHOOK_PROJECT_ID='prj_lQD8NCfFfxbgBLBbwtAgFIQV49ka';
const fail=(c:string)=>new Error('PRODUCTION_PUBLICATION_'+c);

/** Pins the webhook candidate. Authorized hold + this checkout is exactly the authorized accepted-main sha + the deployment is the webhook project's own READY production candidate. */
export async function pinWebhookCandidate(gate:ReleaseGate,deploymentId:string,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null||h==='MALFORMED'||h.state!=='PUBLICATION_AUTHORIZED')throw fail('HELD');
 if(gate.acceptedSha()!==h.authorizedSha)throw fail('AUTHORIZATION_MISMATCH');
 if(!(await gate.deploymentOk(WEBHOOK_PROJECT_ID,deploymentId)))throw fail('CANDIDATE_REFUSED');
 return pinCandidate('webhook',deploymentId,dir);
}

export async function releaseAfterAcceptance(target:string,gate:ReleaseGate,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null)return false;
 if(h==='MALFORMED'||h.target!==target||h.state!=='PUBLICATION_AUTHORIZED')throw fail('HOLD_RELEASE_REFUSED');
 if(gate.acceptedSha()!==h.authorizedSha)throw fail('AUTHORIZATION_MISMATCH');
 const main=h.candidates?.main,hook=h.candidates?.webhook;
 if(!h.postAttested||!main||!hook||h.postAttested.deploymentId!==main)throw fail('RELEASE_EVIDENCE_MISSING');
 if((await gate.productionDeployment(MAIN_PROJECT_ID))!==main)throw fail('RELEASE_MAIN_ALIAS_NOT_CANDIDATE');
 if((await gate.productionDeployment(WEBHOOK_PROJECT_ID))!==hook)throw fail('RELEASE_WEBHOOK_ALIAS_NOT_CANDIDATE');
 if(!(await gate.targetActivated(target)))throw fail('HOLD_NOT_ACTIVATED');
 if(!(await gate.bindingsConsistent(target,Date.parse(h.placedAt))))throw fail('HOLD_BINDINGS_NOT_CONSISTENT');
 if(!(await gate.verifyTarget()))throw fail('RELEASE_VERIFY_TARGET_FAILED');
 if(!(await gate.verifyGroup()))throw fail('RELEASE_VERIFY_GROUP_FAILED');
 return releaseHold(target,dir);
}
