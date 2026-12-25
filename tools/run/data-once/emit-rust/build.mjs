import {spawnSync} from 'node:child_process';import {writeFileSync} from 'node:fs';
// the arms as minified bundles in WORK: this tree's JavaScript, another tree's (OTHER, its path), the Rust; for node, and in WORK/web for a page
import {fileURLToPath} from 'node:url';const ROOT=fileURLToPath(new URL('../../../../',import.meta.url));const S=process.env.WORK+'/';const HEAD=ROOT+'modules/cork/src/',OTHER=process.env.OTHER+'/modules/cork/src/';
const js=(root,web)=>[...web?[['emit/workspace.js','placeWorkerWorkspace']]:[['testing/workspace.fixture.js','placeTestWorkspace']],['region.js','formRegion'],['emit/region.js','emitRegion, finishModule, prepareModule'],['wasm/encoder.js','ModuleBuilder'],['runtime/layout.js','ownLayout']].map(([f,n])=>`export { ${n} } from ${JSON.stringify(root+f)};`).join('\n');
for(const web of[false,true])for(const[name,text]of[['head',js(HEAD,web)],['other',js(OTHER,web)],['rust',`export { compileRustEmitter, createRustEmitter } from ${JSON.stringify(HEAD+'emit-rust.js')};`]]){
 writeFileSync(S+name+'.entry.mjs',text);
 const r=spawnSync(ROOT+'node_modules/.bin/esbuild',[S+name+'.entry.mjs','--bundle','--minify','--format=esm',web?'--platform=browser':'--platform=node','--log-level=error','--define:import.meta.BOTTLIFY_DIAGNOSTICS=false','--outfile='+S+(web?'web/':'')+name+'.mjs'],{encoding:'utf8'});if(r.status)throw Error(r.stderr);}
