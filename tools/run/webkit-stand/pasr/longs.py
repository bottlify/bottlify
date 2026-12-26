import json,os
S=os.environ['STAND']+'/pasr/'
for n in sorted(os.listdir(S)):
    if n.startswith('ln-') and os.path.exists(S+n+'/counts.json') and os.path.getsize(S+n+'/counts.json')>10:
        c=[x['count'] for x in json.load(open(S+n+'/counts.json'))]; L=[x for x in c if x.get('who')=='long']; w={x['who']:x['at'] for x in c if x.get('who') in('level','walk begins','walk ends')}
        print(n,'rounds',sum(x.get('who')=='round' for x in c),'frames',sum(x['n'] for x in c if x.get('who')=='frames'),'gaps',sum(bool(x['gap']) for x in c if x.get('who')=='frames'),'over 100:',sum(x['over100'] for x in c if x.get('who')=='frames'),'worst',sorted([round(x['worst']) for x in c if x.get('who')=='frames'])[-6:],'page stood',[round(x['ms']) for x in c if x.get('who')=='page stood'][:9],[x for x in c if x.get('who')=='framesError'][:1])
        for x in L: print('    long %.0f ms, frame %d, told %.0f s after the walk began;'%(x['ms'],x['index'],(x['at']-w['walk begins'])/1000 if 'walk begins' in w else -1),'near',[round(y['ms']) for y in x['near']])
