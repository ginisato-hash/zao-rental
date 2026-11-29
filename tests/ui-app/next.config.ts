import type {NextConfig} from 'next';
// subset-font (invoice PDF) loads a harfbuzz wasm from its own package directory: not bundled, exactly as in apps/web/next.config.ts.
const config:NextConfig={serverExternalPackages:['subset-font','harfbuzzjs'],poweredByHeader:false,devIndicators:false};
export default config;
