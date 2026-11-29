import type { NextConfig } from 'next';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';

// Digest of the sources this build compiles (see scripts/lib/build-manifest.cjs); inlined so /api/release can report it. Not an operator-supplied value.
const buildRoot=existsSync(join(process.cwd(),'apps/web/next.config.ts'))?process.cwd():join(process.cwd(),'..','..');
// Resolved from the build root at run time. createRequire works whether this file is loaded as ESM (tests, tsx) or compiled to CJS by Next, and needs no import.meta.
const {buildDigestFromTree}=createRequire(join(buildRoot,'package.json'))('./scripts/lib/build-manifest.cjs') as {buildDigestFromTree:(root:string)=>string};
const config: NextConfig = {
  poweredByHeader: false,
  // subset-font loads a wasm module (harfbuzz) from its own package directory at run time; it must not be bundled.
  serverExternalPackages:['@node-rs/argon2','subset-font','harfbuzzjs'],
  // The invoice generator reads its fonts and the official logo from apps/web/assets/invoice at run time: ship them with the routes that render invoices (staff PDF and the notification worker tick).
  outputFileTracingIncludes:{'/api/staff/groups/**':['./assets/invoice/**/*'],'/api/internal/worker-tick':['./assets/invoice/**/*']},
  logging: false,
  env:{RELEASE_BUILD_DIGEST:buildDigestFromTree(buildRoot)},
  async headers() {
    // Page indexing is decided per request by proxy.ts from PublicationAuthority (noindex unless
    // installed, exact origin and allowlisted path). A static page-wide X-Robots-Tag here would
    // make that authority unreachable; APIs stay statically noindex below.
    return [{ source: '/:path*', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Frame-Options', value: 'DENY' },
    ] }, {source:'/api/:path*',headers:[{key:'X-Robots-Tag',value:'noindex, nofollow'},{key:'Cache-Control',value:'private, no-store'}]}];
  },
};
export default config;
