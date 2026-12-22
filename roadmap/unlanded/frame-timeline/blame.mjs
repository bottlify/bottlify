const m=await import('./path.mjs');const src=(await import('node:fs')).readFileSync(new URL('./crit.mjs',import.meta.url),'utf8');
const {W,E,seg,life,presents,end,th,tr,nm,pc}=m;const t0=E.ev[0];
const pre=src.slice(src.indexOf('// segments of every thread'),src.indexOf('const cr=new Map()')).replaceAll('origin-origin-t0','origin-E.origin-t0');
const {segs,ex}=new Function('life','W','E','t0','end',pre+';return {segs,ex};')(life,W,E,t0,end);
const idx=(arr,t,f)=>{let a=0,b=arr.length;while(a<b){const k=a+b>>1;if(f(arr[k])<=t)a=k+1;else b=k;}return a;};
const engine=(a,b,add)=>{for(let i=idx(seg,a,s=>s[1]);i<seg.length&&seg[i][0]<b;i++){const s=seg[i],v=Math.min(b,s[1])-Math.max(a,s[0]);if(v>0)add(s,v);}};
const doing=s=>s[2]==='phase'?(s[3]==='ring-drain'?'draining the ring':'turn bookkeeping'):s[2]==='guest'?'running '+s[3]:s[2]==='call'?(s[6]?'answering':'host call of '+th[s[4]]):s[2]==='wait'?'standing':s[2]==='choose'?'choosing/placing':s[2]==='answer'?'answering':s[2];
export function blame(root,from,to){const out=new Map();const add=(k,v)=>{if(v>0)out.set(k,(out.get(k)??0)+v);};const slices={};
 const go=(X,a,b,stack)=>{const o=segs.get(X);const n=th[X];for(let i=idx(o,a,s=>s.to);i<o.length&&o[i].from<b;i++){const s=o[i],f=Math.max(a,s.from),g=Math.min(b,s.to);if(g<=f)continue;
  if(s.state==='here')engine(f,g,(q,v)=>add(q[2]==='guest'?`${n}: guest code, on the engine's thread`:q[2]==='call'&&!q[6]?`${n}: its host calls, on the engine's thread`:`${n}: on the engine's thread, held by ${doing(q)}`,v));
  else if(s.state==='exec'){const q=ex[s.x]?.waits??[];let w=0;for(let j=idx(q,f,z=>z[1]);j<q.length&&q[j][0]<g;j++){const c=Math.max(f,q[j][0]),d=Math.min(g,q[j][1]);w+=d-c;engine(c,d,(z,v)=>add(`${n}: waits for an answer while the engine's thread is ${doing(z)}`,v));}add(`${n}: guest code, on an executor`,g-f-w);}
  else if(s.state==='ready')engine(f,g,(z,v)=>add(`${n}: ready, no processor; the engine's thread is ${doing(z)}`,v));
  else if(s.state==='blocked'){const nx=o[i+1];const y=nx?.state==='ready'?nx.woke:undefined;if(y>=0&&y!==X&&!stack.includes(y)&&segs.has(y))go(y,f,g,[...stack,X]);else add(`${n}: waits ${y>=0&&stack.includes(y)?'in turn for '+th[y]:'by itself, '+s.x}`,g-f);}
  else add('unknown',g-f);}};go(root,from,to,[]);return out;}
const id=n=>+Object.entries(th).find(e=>e[1]===n)?.[0];const a=presents[0][0],b=presents[presents.length-1][0],F=presents.length-1;
if(process.argv[1].endsWith('blame.mjs'))for(const n of (process.argv[3]??'thread-5,main').split(',')){const o=blame(id(n),a,b);console.log(`\nFRAME SEEN FROM ${n}: ${((b-a)/F).toFixed(1)} ms, ${F} frames`);for(const [k,v] of [...o].sort((x,y)=>y[1]-x[1]).slice(0,24))console.log(pc(v,b-a).padStart(8),(v/F).toFixed(2).padStart(7)+' ms',k);}
export { ex, segs, F, a, b, id, idx, engine };
