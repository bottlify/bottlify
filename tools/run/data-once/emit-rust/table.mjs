// the rounds, a line each: ENGINE JSON
import {readFileSync} from 'node:fs';const rows=readFileSync(process.argv[2],'utf8').trim().split('\n').map(l=>{const i=l.indexOf(' ');return{e:l.slice(0,i),...JSON.parse(l.slice(i+1))};});
const med=l=>[...l].sort((a,b)=>a-b)[l.length>>1];const f=x=>x.toFixed(x<0.1?4:3);
for(const e of['node','bun'])for(const a of['head','other','rust']){const r=rows.filter(x=>x.e===e&&x.arm===a);if(!r.length)continue;
 const cold=r.map(x=>x.cold),warm=r.map(x=>med(x.passes.slice(-3)));
 console.log(e,a,'cold ms/1000:',f(med(cold)*1000/1000*1000/1000),'raw',cold.map(f).join(' '),'| warm',f(med(warm)),'raw',warm.map(f).join(' '),'| compile',med(r.map(x=>x.compile)).toFixed(1),'inst',(med(r.map(x=>x.instantiate??0))).toFixed(1),'load',med(r.map(x=>x.load??0)).toFixed(2));
 console.log('   curve',r[0].curve.map(f).join(' '));console.log('   passes',r[0].passes.map(f).join(' '));}
