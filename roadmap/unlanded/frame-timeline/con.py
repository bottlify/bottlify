import json,urllib.request,urllib.parse,time,sys
B='http://127.0.0.1:8099/'
def ev(js):
    r=json.loads(urllib.request.urlopen(B+'eval?'+urllib.parse.urlencode({'js':'(async()=>'+js+')()'}),timeout=60).read().decode()); return r
t0=time.time(); last=''
while time.time()-t0<float(sys.argv[1]):
    r=ev("(async()=>{let t='';for(const a of [0x8082b8,0x8092b8,0x80a2b8]){const b=await window.__bottlify__.debug('read',a,0x1000);t+=typeof b==='string'?b:b?String.fromCharCode(...new Uint8Array(b.buffer??b,b.byteOffset??0,b.byteLength??b.length)):'?';}return t.replace(/[^\\x0a\\x20-\\x7e]+/g,' ');})()")
    L=[l.strip() for l in str(r).split('\n') if l.strip()]; hit=[l for l in L if 'Load time' in l]
    if hit: print(round(time.time()-t0),hit[-1][:120]); break
    if L and L[-1]!=last: last=L[-1]; print(round(time.time()-t0),last[:140])
    time.sleep(5)
