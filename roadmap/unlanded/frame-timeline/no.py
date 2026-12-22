import json,urllib.request,urllib.parse,time,sys
B='http://127.0.0.1:8099/'
def get(p,**q): 
    return urllib.request.urlopen(B+p+('?'+urllib.parse.urlencode(q) if q else ''),timeout=60).read().decode()
def ev(js):
    r=json.loads(get('eval',js='(async()=>JSON.stringify('+js+'))()'))
    return json.loads(r) if isinstance(r,str) else r
for i in range(60):
    try: w=ev("(await window.__bottlify__.standing()).processes[0].windows")
    except Exception as e: time.sleep(3); continue
    box=[x for x in w if 'Optimal' in x['title']]
    if box:
        b=box[0]; kids=[x for x in w if x['parent']==b['hwnd']]; print([(k['className'],k['title'][:20],k['x'],k['y'],k['width'],k['height']) for k in kids])
        n=[k for k in kids if k['title'].replace('&','').lower()=='no'][0]; dx=3; dy=22
        print(get('click',x=b['x']+dx+n['x']+n['width']//2,y=b['y']+dy+n['y']+n['height']//2))
        time.sleep(3); continue
    if any(x['className']=='CoD4' for x in w): print('game window'); break
    time.sleep(3)
