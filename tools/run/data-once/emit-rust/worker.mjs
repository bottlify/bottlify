const RAM=1<<24,AT=0x401000,HOST={simd:true,tailCalls:true,sharedMemory:true,defaultNaNNegative:true,armHost:false};
onmessage=async({data:{arm,passes}})=>{try{
 const images=(await (await fetch('/regions.json')).json()).map(({code,entries})=>({code:Uint8Array.from(atob(code),c=>c.charCodeAt(0)),entries}));
 const list=[];for(let k=0,more=true;more;k++){more=false;images.forEach((im,i)=>{if(k<im.entries.length){more=true;list.push([i,im.entries[k]]);}});}
 let one,out;const times=[];
 if(arm==='rust'){const{compileRustEmitter,createRustEmitter}=await import('/rust.mjs');const t=performance.now();const rust=createRustEmitter(compileRustEmitter());times.push(performance.now()-t);const from=images.map(im=>rust.load(im.code));const length=images.map(im=>im.code.length);const{emit,words}=rust;one=(i,e)=>{if(emit(from[i],length[i],AT,e,RAM)!==0)throw Error('refused');return words[3];};out=()=>rust.wasm();}
 else if(arm==='none')one=()=>0;
 else{const p=await import('/'+arm+'.mjs');const memory=new WebAssembly.Memory({initial:16,maximum:16,shared:true});p.placeWorkerWorkspace(memory,0,512*1024);const layout=p.ownLayout({ramSize:RAM});const reads=images.map(({code})=>a=>{const o=a-AT;return o>=0&&o<code.length?code[o]:0xf4;});const form={once:true},opts={entryTop:0,checked:true};let last;
  one=(i,e)=>{const r=p.formRegion(reads[i],e,form);const m=new p.ModuleBuilder();const c=p.prepareModule(m,layout,HOST,{},{});const made=p.emitRegion(c,r,opts);p.finishModule(c,[made.functionIndex]);m.exportFunction('region',made.functionIndex);last=m.toBytes();return last.length;};out=()=>last;}
 let sum=0,h=0;
 for(let p=0;p<passes;p++){const t=performance.now();for(const[i,e]of list){sum+=one(i,e);if(p===passes-1&&out){const b=out();for(let k=0;k<b.length;k+=97)h=Math.imul(h^b[k],16777619)>>>0;}}times.push(+(performance.now()-t).toFixed(1));}
 self.keep=one;postMessage({done:{arm,n:list.length,sum,h,times}});
}catch(e){postMessage({done:{error:String(e.stack||e)}});}};
