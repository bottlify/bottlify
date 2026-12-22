curl -s -m 60 -G http://127.0.0.1:8099/eval --data-urlencode "js=(async()=>await window.__bottlify__.frameReport())()" > $S/out/fr.json
python3 - <<'P'
import json,os
t=open(os.environ['S']+'/out/fr.json').read().strip(); r=json.loads(t); r=json.loads(r) if isinstance(r,str) else r; r=json.loads(r) if isinstance(r,str) else r
print(list(r.keys())[:30]);
for k,v in r.items():
    if isinstance(v,(int,float,str)): print(k,str(v)[:100])
f=r.get('frames');
if isinstance(f,list) and f: print(len(f),str(f[-1])[:400]); ms=[x.get('frameMs',x.get('ms',0)) for x in f[-40:]]; print([round(m) for m in ms if isinstance(m,(int,float))])
P
