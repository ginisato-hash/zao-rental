// READ ONLY readback of the ONE encrypted object a backup run produced, through the pinned wrapper that is the only allowed `wrangler r2 object get` (production-backup-object-get.ts).
// Returns the ciphertext SHA-256 of the object as it exists in R2 now, or null when it cannot be read. The downloaded file is removed afterwards; nothing is decrypted (no age key involved).
import {existsSync,lstatSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {evidenceDirectory} from './production-backup-credential';
import {downloadBackupObject,parseObjectKey,plannedOutput} from './production-backup-object-get';

export function r2ObjectSha256(root:string=process.cwd(),download:typeof downloadBackupObject=downloadBackupObject){
 return async(key:string):Promise<string|null>=>{
  try{
   parseObjectKey(key);
   const dir=evidenceDirectory(root),out=plannedOutput(root,key);
   // An existing file with that name is somebody else's evidence: never delete or overwrite it.
   try{lstatSync(out);return null;}catch{/* absent: proceed */}
   mkdirSync(dir,{recursive:true,mode:0o700});
   writeFileSync(join(dir,'object-key.txt'),key+'\n',{mode:0o600});
   try{return (await download(root)).ciphertextSha256;}finally{if(existsSync(out))rmSync(out,{force:true});}
  }catch{return null;}
 };
}
