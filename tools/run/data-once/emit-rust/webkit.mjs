import http from 'node:http';import{spawn,execFileSync}from'node:child_process';import{readFileSync,readdirSync,mkdtempSync,rmSync,mkdirSync}from'node:fs';import{setTimeout as sleep}from'node:timers/promises';import{tmpdir}from'node:os';import{join}from'node:path';
// one tab, one worker, one arm: WORK=DIR WHOLE_TAB=DIR node webkit.mjs none|head|other|rust PASSES; WHOLE_TAB holds the built fullgc of whole-tab
const D=process.env.WORK+'/web/',WT=process.env.WHOLE_TAB+'/',HERE=new URL('./',import.meta.url).pathname;const[arm,passes]=[process.argv[2],+process.argv[3]];const port=8100+Math.floor(process.pid%800);
let done,close;const isDone=new Promise(r=>done=r),toClose=new Promise(r=>close=r);
const page=`<script type=module>const w=new Worker('/worker.mjs',{type:'module'});w.onmessage=e=>fetch('/done',{method:'POST',body:JSON.stringify(e.data.done)});w.onerror=e=>fetch('/done',{method:'POST',body:JSON.stringify({error:e.message})});w.postMessage({arm:'${arm}',passes:${passes}});await fetch('/close');w.terminate();</script>`;
const server=http.createServer(async(q,r)=>{const h={'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'};if(q.url==='/'){r.writeHead(200,{...h,'content-type':'text/html'});r.end(page);return;}
 if(q.url==='/done'){let t='';for await(const c of q)t+=c;done(JSON.parse(t));r.end();return;}if(q.url==='/close'){await toClose;r.writeHead(200,h);r.end('x');return;}
 try{const b=readFileSync(q.url==='/worker.mjs'?HERE+'worker.mjs':q.url==='/regions.json'?D+'../regions.json':D+q.url.slice(1));r.writeHead(200,{...h,'content-type':q.url.endsWith('mjs')?'text/javascript':'application/json'});r.end(b);}catch{r.writeHead(404);r.end();}}).listen(port);
const home=mkdtempSync(join(tmpdir(),'wk-'));mkdirSync(home+'/r',{mode:0o700});const display=':'+(100+process.pid%800);
const x=spawn('Xvfb',[display,'-screen','0','800x600x24'],{stdio:'ignore'});await sleep(700);
const b=spawn('/usr/lib/x86_64-linux-gnu/webkitgtk-6.0/MiniBrowser',[`http://localhost:${port}/`],{env:{JSC_useWasmIPIntSIMD:'1',...process.env,DISPLAY:display,HOME:home,XDG_RUNTIME_DIR:home+'/r',XDG_DATA_HOME:home,XDG_CACHE_HOME:home,WEBKIT_DISABLE_COMPOSITING_MODE:'1',WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS:'1',LIBGL_ALWAYS_SOFTWARE:'1',JSC_useSharedArrayBuffer:'1'},stdio:'ignore',detached:true});
const pids=()=>{const m=new Map();for(const p of readdirSync('/proc'))if(/^\d+$/.test(p)){try{const s=readFileSync(`/proc/${p}/stat`,'utf8');const e=s.lastIndexOf(')');m.set(+p,[s.slice(s.indexOf('(')+1,e),+s.slice(e+2).split(' ')[1]]);}catch{}}return m;};
const web=()=>{const m=pids();const under=p=>{for(let k=0;p>1&&k<20;k++){if(p===b.pid)return true;p=m.get(p)?.[1]??0;}return false;};return[...m].filter(([p,[n]])=>n.startsWith('WebKitWebProces')&&under(p)).map(([p])=>p);};
const look=p=>{const t={rss:0,dirty:0,code:0,anon:0};let f='',perm='';for(const l of readFileSync(`/proc/${p}/smaps`,'utf8').split('\n')){const m=/^[0-9a-f]+-[0-9a-f]+ (\S+) \S+ \S+ (\d+)\s*(.*)$/.exec(l);if(m){perm=m[1];f=m[3];continue;}const v=/^(\w+):\s+(\d+) kB/.exec(l);if(!v)continue;const kb=+v[2];if(v[1]==='Rss'){t.rss+=kb;if(perm[2]==='x'&&!f)t.code+=kb;else if(perm.startsWith('rw')&&!f)t.anon+=kb;}else if(v[1]==='Private_Dirty')t.dirty+=kb;}for(const k in t)t[k]=+(t[k]/1024).toFixed(1);return t;};
let pid=0;for(let k=0;k<100&&!pid;k++){await sleep(100);pid=web()[0]??0;}
const rssOf=p=>{try{return +/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`,'utf8'))[1]/1024;}catch{return 0;}};let peak=0,run=true;(async()=>{let ps=[],k=0;while(run){if(k++%20===0)ps=web();for(const p of ps){const r=rssOf(p);if(r>peak){peak=r;}}await sleep(30);}})();
const said=await Promise.race([isDone,sleep(90000).then(()=>({error:'timeout'}))]);run=false;pid=web().sort((a,b)=>rssOf(b)-rssOf(a))[0];
const gc=async()=>{for(let k=0;k<2;k++){execFileSync(WT+'fullgc',[String(pid)]);await sleep(3000);}};
await gc();await sleep(1000);const A=look(pid);
close();await sleep(6000);await gc();const B=look(pid);
const d=k=>+(A[k]-B[k]).toFixed(1);
console.log(JSON.stringify({arm,passes,error:said.error,h:said.h,times:said.times,peak:+peak.toFixed(1),A,B,left:{rss:d('rss'),dirty:d('dirty'),code:d('code'),anon:d('anon')}}));
process.kill(-b.pid,'SIGKILL');x.kill('SIGKILL');server.closeAllConnections();server.close();await sleep(300);rmSync(home,{recursive:true,force:true});process.exit(0);
