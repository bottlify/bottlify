import fs from 'node:fs'; const dir=process.argv[2]; const W=[];for(const f of fs.readdirSync(dir).filter(f=>f.endsWith('.json'))){const m=JSON.parse(fs.readFileSync(dir+'/'+f));const b=fs.readFileSync(dir+'/'+f.replace('.json','.bin'));W.push({...m,ev:new Float64Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length))});}
const E=W.find(w=>w.who==='engine'); const ev=E.ev,N=ev.length/4; const t0=ev[0]; const T=i=>ev[i*4]-t0; const nm=E.names, th=E.threads, tr=E.traps; const end=T(N-1);
// 1. the engine's thread: exclusive time by what is innermost; and segments [from,to,kind,detail,runningThread]
const st=[];const seg=[];let last=0;const top=()=>st.length?st[st.length-1]:null; const labelOf=()=>{const x=top();return x?x.k+(x.d!==undefined?' '+x.d:''):'nothing said';};
let here=-1;const push=t=>{if(t>last){const x=top();let cross=null,ans=null;for(let i=st.length-1;i>=0;i--){if(!cross&&st[i].k==='call')cross=st[i];if(st[i].k==='answer'){ans=st[i];break;}}seg.push([last,t,x?x.k:'none',x?.d,here,cross?.d,ans?.d,ans?.th]);}last=t;};
const open={1:'guest',8:'call',10:'wait',13:'phase',15:'answer',17:'choose'},close={2:'guest',9:'call',11:'wait',14:'phase',16:'answer',18:'choose'};
const life=new Map();const L=id=>life.get(id)??life.set(id,[]).get(id); // per thread: [t,state,extra]
const presents=[];
for(let i=0;i<N;i++){const t=T(i),c=ev[i*4+1],a=ev[i*4+2],b=ev[i*4+3];
 if(open[c]){push(t);const o={k:open[c]};if(c===1){here=a;o.d=th[a];L(a).push([t,'here']);}if(c===8)o.d=tr[a]??a;if(c===13)o.d=nm[a];if(c===15){o.d='exec '+a;o.th=b;}st.push(o);}
 else if(close[c]){push(t);const k=close[c];for(let j=st.length-1;j>=0;j--)if(st[j].k===k){st.length=j;break;}if(c===2){L(a).push([t,'off']);here=-1;}}
 else if(c===3)L(a).push([t,'exec',b]);else if(c===4)L(a).push([t,'off']);else if(c===6)L(a).push([t,'block',nm[b]]);else if(c===7)L(a).push([t,'wake',b]);else if(c===12)presents.push([t,here]);}
const engine=new Map();for(const [a,b,k,d,h] of seg){const key=k==='guest'?'guest of '+d:k==='phase'?'phase '+d:k==='call'?'host calls':k;engine.set(key,(engine.get(key)??0)+b-a);}
const pc=(x,y)=>(100*x/y).toFixed(1)+' %';console.log('window',(end/1000).toFixed(1),'s, presents',presents.length,'by',[...new Set(presents.map(p=>th[p[1]]))].join(','),'frame ms',(end/presents.length).toFixed(1));
console.log('\nENGINE THREAD, exclusive');for(const [k,v] of [...engine].sort((a,b)=>b[1]-a[1]).slice(0,26))console.log(' ',pc(v,end),k);
// 2. threads: running here, on executors, ready, blocked
const stateAt=new Map();for(const [id,l] of life){const o=[];let cur=null,run=null,bl=false;for(const [t,s,x] of l){if(s==='here'||s==='exec'){o.push([t,s==='here'?'here':'exec '+x]);run=s;}else if(s==='off'){o.push([t,bl?'blocked '+bl[0]:'ready']);run=null;}else if(s==='block'){bl=[x];if(!run)o.push([t,'blocked '+x]);else o.push([t,'blocking '+x,1]);}else if(s==='wake'){bl=false;if(!run)o.push([t,'ready','woken by '+x]);else o.push([t,'rewoken','']);}}stateAt.set(id,o);}
console.log('\nTHREADS, share of the window');for(const [id,o] of stateAt){const s={here:0,exec:0,ready:0,blocked:0};let p=null;for(const [t,k] of [...o,[end,'end']]){if(p){const kk=p[1].startsWith('exec')?'exec':p[1].startsWith('blocked')?'blocked':p[1].startsWith('here')||p[1].startsWith('blocking')||p[1]==='rewoken'?p[3]??'here':'ready';s[kk]+=t-p[0];}p=[t,k,0,k.startsWith('here')?'here':k.startsWith('exec')?'exec':p?.[3]];}console.log(' ',(th[id]??id).padEnd(12),'engine',pc(s.here,end).padStart(7),'others',pc(s.exec,end).padStart(7),'ready',pc(s.ready,end).padStart(7),'blocked',pc(s.blocked,end).padStart(7));}
export { W,E,seg,life,stateAt,presents,end,th,tr,nm,pc,T };
