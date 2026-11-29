// READ ONLY readback of the ONE encrypted object a backup run produced, through the pinned wrapper that is the only allowed `wrangler r2 object get` (production-backup-object-get.ts).
// Returns the ciphertext SHA-256 of the object as it exists in R2 now, or null when it cannot be read. The downloaded file is removed afterwards; nothing is decrypted (no age key involved).
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {evidenceDirectory} from './production-backup-credential';
import {downloadBackupObject,parseObjectKey} from './production-backup-object-get';

/** The pinned wrapper reads its key from `<root>/.local/evidence/production-backup/object-key.txt`, a file other evidence (the restore drill) depends on: it is NEVER touched here.
 * Each readback runs in its own throw-away root, so the key file, the downloaded object and any leftover are private to this call and removed afterwards. */
export function r2ObjectSha256(download:typeof downloadBackupObject=downloadBackupObject){
 return async(key:string):Promise<string|null>=>{
  let root:string|undefined;
  try{
   parseObjectKey(key);
   root=mkdtempSync(join(tmpdir(),'zao-readback-'));
   const dir=evidenceDirectory(root);mkdirSync(dir,{recursive:true,mode:0o700});
   writeFileSync(join(dir,'object-key.txt'),key+'\n',{mode:0o600});
   return (await download(root)).ciphertextSha256;
  }catch{return null;}
  finally{if(root)rmSync(root,{recursive:true,force:true});}
 };
}
