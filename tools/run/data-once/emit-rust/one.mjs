// one process, one arm: WORK=DIR node|bun one.mjs head|other|rust [run|check|garbage] [passes]; garbage wants --expose-gc --min-semi-space-size=256 --max-semi-space-size=256
import {readFileSync} from 'node:fs';
const S=process.env.WORK+'/';
const arm=process.argv[2],mode=process.argv[3];
const images=JSON.parse(readFileSync(S+'regions.json','utf8')).map(({code,entries})=>({code:new Uint8Array(Buffer.from(code,'base64')),entries}));
const RAM=1<<24,AT=0x401000,HOST={simd:true,tailCalls:true,sharedMemory:true,defaultNaNNegative:true,armHost:false};
const list=[];for(let k=0,more=true;more;k++){more=false;images.forEach((im,i)=>{if(k<im.entries.length){more=true;list.push([i,im.entries[k]]);}});}
let one,times={};let sum=0;
if(arm==='rust'){
  const {compileRustEmitter,createRustEmitter}=await import(S+'rust.mjs');
  let t=performance.now();const module=compileRustEmitter();times.compile=performance.now()-t;
  t=performance.now();const rust=createRustEmitter(module);times.instantiate=performance.now()-t;
  t=performance.now();const from=images.map(im=>rust.load(im.code));times.load=performance.now()-t;
  const {emit,words}=rust;const length=images.map(im=>im.code.length);
  one=(i,entry)=>{if(emit(from[i],length[i],AT,entry,RAM)!==0)throw Error('refused');return words[3]+words[8];};
  one.bytes=()=>rust.wasm();
}else{
  let t=performance.now();
  const p=await import(S+`${arm}.mjs`);times.compile=performance.now()-t;await p.placeTestWorkspace();
  const layout=p.ownLayout({ramSize:RAM});let last;
  const reads=images.map(({code})=>address=>{const o=address-AT;return o>=0&&o<code.length?code[o]:0xf4;});
  const form={once:true};const opts={entryTop:0,checked:true};
  one=(i,entry)=>{const region=p.formRegion(reads[i],entry,form);const m=new p.ModuleBuilder();const c=p.prepareModule(m,layout,HOST,{},{});const made=p.emitRegion(c,region,opts);p.finishModule(c,[made.functionIndex]);m.exportFunction('region',made.functionIndex);last=m.toBytes();return last.length+made.instructions;};
  one.bytes=()=>last;
}
if(mode==='check'){const {createHash}=await import('node:crypto');const h=createHash('sha256');for(const[i,e]of list){one(i,e);h.update(one.bytes());}console.log(arm,list.length,h.digest('hex').slice(0,16));process.exit(0);}
if(mode==='garbage'){ // bytes a region once warm (V8)
  const passes=6;for(let k=0;k<passes;k++)for(const[i,e]of list)sum+=one(i,e);globalThis.gc();
  const out=[];for(let r=0;r<3;r++){globalThis.gc();const a=process.memoryUsage();for(let n=0;n<list.length;n++)sum+=one(list[n][0],list[n][1]);const b=process.memoryUsage();out.push([Math.round((b.heapUsed-a.heapUsed)/list.length),Math.round((b.external-a.external)/list.length)]);}
  console.log(arm,'heap,external bytes a region',JSON.stringify(out));process.exit(0);}
const n=list.length;const step=86;const curve=[];
for(let at=0;at<n;at+=step){const t=performance.now();for(let k=at;k<Math.min(n,at+step);k++)sum+=one(list[k][0],list[k][1]);curve.push((performance.now()-t)/Math.min(step,n-at));}
times.cold=curve.reduce((a,b)=>a+b)/curve.length;times.passes=[];
const PASSES=+(process.argv[4]??12);
for(let p=0;p<PASSES;p++){const t=performance.now();for(let k=0;k<n;k++)sum+=one(list[k][0],list[k][1]);times.passes.push((performance.now()-t)/n);}
times.curve=curve;console.log(JSON.stringify({arm,...times,sum}));
