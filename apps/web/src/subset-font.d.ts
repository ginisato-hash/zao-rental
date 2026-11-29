// Ambient typing for `subset-font` (no bundled types). It lives under apps/web/src so that BOTH the root typecheck and the web app's own build typecheck (include: src/**) see it.
declare module 'subset-font' {
 /** Harfbuzz subsetter: keeps only the glyphs needed for `text` and returns the font in `targetFormat` (default: the input's format). */
 export default function subsetFont(font:Uint8Array|Buffer,text:string,options?:{targetFormat?:'sfnt'|'truetype'|'woff'|'woff2';variationAxes?:Record<string,number|{min:number;max:number;default?:number}>;preserveNameIds?:number[]}):Promise<Buffer>;
}
