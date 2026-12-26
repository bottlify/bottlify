import { writeFileSync } from 'node:fs';
const R=process.cwd(), S=(process.env.OUT ?? '.') + '/';
const { stretchHost } = await import(R+'/tools/lib/stretch-host.mjs'), { imageAt } = await import(R+'/tools/lib/stretch-image.mjs');
const { functionAt } = await import(R+'/modules/cork/src/runtime/code-map.js'), { decode } = await import(R+'/modules/cork/src/decode/decoder.js'), { formOf } = await import(R+'/modules/cork/src/runtime/profile-forms.js');
const h = await stretchHost(R, process.argv[2], { blockProfile: true }); const ran = h.play({ proof: false }).instructions; const host = h.host, d = host.cork().diagnostics();
console.log(Object.keys(d).filter(k=>/block|form|count/i.test(k)));
const images = [imageAt(host, S+'pk/Doom3.exe'), imageAt(host, S+'pk/gamex86.dll@3f10000')];
const blocks = d.blockCounts; writeFileSync(S+'st/blocks.json', JSON.stringify({ blockCounts: blocks, forms: d.forms, mechanisms: d.mechanisms }));
const starts = new Set(blocks.map(b=>b[0])); const F=new Map(), forms=new Map(), pairs={}; let total=0;
const bump=(m,k,n)=>m.set(k,(m.get(k)??0)+n);
for (const [at, count] of blocks) { const im = images.find(i=>at>=i.base&&at<i.base+i.size); const fn = im ? functionAt(im.map, at-im.base) : -1; const name = im ? im.name+'+'+(fn<0?'?':fn.toString(16)) : 'engine '+(at>>>16).toString(16);
  let ip=at, n=0, x87=0, mem=0, br=0, sse=0; for(;;){ let i; try { i=decode((a)=>host.readPhysical(a,1)[0], ip); } catch(e) { break; } n++; const f=formOf(i); bump(forms,f,count); if(/x87|^f/.test(f)) x87++; if(f.includes('[m')) mem++; if(/xmm/.test(f)) sse++; ip+=i.length??i.size; if(i.control||/^(j|call|ret|loop|int)/.test(i.op??f)||starts.has(ip)||n>400) { br++; break; } }
  total+=n*count; const o=F.get(name)??{ins:0,x87:0,mem:0,sse:0,blocks:0,runs:0}; o.ins+=n*count;o.x87+=x87*count;o.mem+=mem*count;o.sse+=sse*count;o.blocks++;o.runs+=count;F.set(name,o); }
console.log('ran',ran,'counted',total); let sum=0;
for (const [k,o] of [...F].sort((a,b)=>b[1].ins-a[1].ins).slice(0,26)) { sum+=o.ins/total; console.log(k.padEnd(24),(100*o.ins/total).toFixed(1).padStart(5)+'%',(100*sum).toFixed(0).padStart(4)+'%','ins/block',(o.ins/o.runs).toFixed(1),'x87',(100*o.x87/o.ins).toFixed(0)+'%','mem',(100*o.mem/o.ins).toFixed(0)+'%','sse',(100*o.sse/o.ins).toFixed(0)+'%'); }
console.log([...forms].sort((a,b)=>b[1]-a[1]).slice(0,40).map(([k,v])=>k+' '+(100*v/total).toFixed(1)).join(' | '));
console.log(JSON.stringify(d.forms)?.slice(0,3500)); process.exit(0);
