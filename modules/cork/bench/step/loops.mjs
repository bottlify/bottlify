const [,,T,WASM]=process.argv; const I=f=>import(T+'/modules/cork/src/'+f); const { readFileSync }=await import('node:fs');
const {ownLayout,pagesFor,tablesSize,pageFlagsAt,codeRangesAt,mmuAt,Tables}=await I('runtime/layout.js'); const W=await I('interp-wasm.js'); const {createPageTable}=await I('runtime/pages.js');
await W.loadInterpreter({bits:32}); const layout=ownLayout({ramSize:1<<20,hashSlots:1<<16}); const area=layout.tables+tablesSize(layout); const SLOTS=1<<14, STAT=65536;
const extra=SLOTS*32+STAT+65536; const pages=pagesFor(layout,tablesSize(layout)+W.WASM_INTERPRETER_AREA+extra); const memory=new WebAssembly.Memory({initial:pages,maximum:pages}); createPageTable(memory,layout);
const tier=W.createWasmInterpreter({memory,layout,statics:W.WASM_INTERPRETER_STATICS_AT,area,hotThreshold:255,trapPort:0xb077,parkBase:0x100000});
const v=new DataView(memory.buffer),by=new Uint8Array(memory.buffer); const table=area+W.WASM_INTERPRETER_AREA+63&~31, stat=table+SLOTS*32;
const g=(x,m=false)=>new WebAssembly.Global({value:'i32',mutable:m},x);
const x=new WebAssembly.Instance(new WebAssembly.Module(readFileSync(WASM)),{env:{memory,__memory_base:g(stat),__table_base:g(0),__stack_pointer:g(stat+STAT,true),__indirect_function_table:new WebAssembly.Table({initial:8,element:'anyfunc'})}}).exports; x.__wasm_apply_data_relocs?.();
x.configure(layout.ramBase,pageFlagsAt(layout),codeRangesAt(layout),layout.tables+Tables.HASH,layout.hashShift??16,layout.regs,layout.eip,layout.eflags,layout.fsBase,area,W.HOT_SLOTS,255,0xb077,0x100000,mmuAt(layout),table,SLOTS);
const K={mem:[[0x8b,0x43,0x10, 0x01,0x43,0x20, 0x33,0x53,0x24, 0x89,0x54,0x33,0x08, 0x83,0xc0,0x07],5],reg:[[0x01,0xc2, 0x31,0xd0, 0xc1,0xe0,0x03, 0x83,0xc0,0x07, 0x39,0xd0],5],stack:[[0x50,0x52,0x5a,0x58,0x50,0x58],6]};
const LOOPS=300000; const med=a=>a.sort((p,q)=>p-q)[a.length>>1];
for (const [k,[body,count]] of Object.entries(K)){
 const code=[...body,0x83,0xe9,1,0x75,-(body.length+5)&0xff,0xf4]; by.set(code,layout.ramBase+0x1000);
 const once=(run,ret)=>{ by.fill(7,layout.ramBase+0x7000,layout.ramBase+0xa000); [1,LOOPS,2,0x8000,0x9000,0,0x40,0x8100].forEach((val,r)=>v.setUint32(layout.regs+4*r,val,true)); v.setUint32(layout.eflags,2,true); v.setUint32(layout.eip,0x1000,true); let c,n=0; const t=performance.now(); do { c=run(1<<30); n+=ret(); } while(c!==3&&c!==2&&c!==4); const d=performance.now()-t; if(c!==3) throw new Error(k+' ended by '+c+' at '+v.getUint32(layout.eip,true).toString(16)); return { d, state:[n,...Array.from({length:8},(_,r)=>v.getUint32(layout.regs+4*r,true)),v.getUint32(layout.eflags,true)&0xcd5,v.getUint32(layout.eip,true),Buffer.from(by.subarray(layout.ramBase+0x7000,layout.ramBase+0xa000)).toString('base64')].join() }; };
 const a=[],b=[]; for(let i=0;i<21;i++){ const p=once(z=>tier.run(z),()=>tier.retired()), q=once(z=>x.run(z),()=>x.retired()); if(p.state!==q.state) throw new Error(k+' differs\n'+p.state.slice(0,200)+'\n'+q.state.slice(0,200)); a.push(p.d); b.push(q.d); }
 const per=1e6/(LOOPS*(count+2)); const f=l=>`${(Math.min(...l)*per).toFixed(1)}/${(med([...l])*per).toFixed(1)}`; console.log(k,'C',f(a),'Rust',f(b),'ns min/median; ratio',(med([...b])/med([...a])).toFixed(2),'missed',x.missed()); }
process.exit(0);
