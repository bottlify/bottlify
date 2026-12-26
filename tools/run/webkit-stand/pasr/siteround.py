# What the graphics thread makes by site over 85 s of the round, counted from 3 s past the load's end (the last large ownedBuffer), as the load ends 87 to 116 s into a run. python3 -I siteround.py NAMES
import os
import json,re,collections,sys
S=os.environ['STAND']+'/out/'
SITES={'findSet and bindSet, all under them':r'\b(findSet|bindSet) ','createDynamicBuffer, all under it':r'\bcreateDynamicBuffer ','newBufferRecord, the rest':r'\bnewBufferRecord ','scratch: renew, roomOf, leave':r'\b(renew|roomOf|leave) .*scratch','the readback (left out of the sum)':r'\b(readPixels|send|present) .*remote/worker|remote/worker.js:70[0-9]','hold, cacheWrites, reserve, keep':r'^(hold|cacheWrites|reserve|keep) ','createBufferObject, installArrayCalls':r'\b(createBufferObject|installArrayCalls) '}

nice=lambda y:y.split(' ')[0]
for n in sys.argv[1:]:
    d=json.load(open(S+'made-%s.json'%n)); rows=json.load(open(S+'run-%s.json'%n))['rows']; t0=d[0]['ns']; W=collections.Counter(x['thread'] for x in d if 'graphics/remote/worker' in x['place']); E=collections.Counter(x['thread'] for x in d if 'cork-host.js' in x['place']); g=W.most_common(1)[0][0]; e=E.most_common(1)[0][0]
    a=3+max((x['ns']-t0)/1e9 for x in d if x['thread']==g and 'ownedBuffer' in x['place'] and x['bytes']>200000); last=(d[-1]['ns']-t0)/1e9
    if last<a+85: print(n,'THE RUN ENDS BEFORE THE ROUND: load over at %.0f, told until %.0f'%(a-3,last)); continue
    f=lambda s:min(rows,key=lambda x:abs(x['s']-s))['frames']
    for who,t in(('graphics',g),('engine',e)):
        C=collections.Counter(); O=collections.Counter(); K=collections.Counter()
        for x in d:
            s=(x['ns']-t0)/1e9
            if x['thread']!=t or x['kind']=='a count alone' or not a<=s<a+85 or 'fake-device' in x['place']: continue
            K[x['kind']]+=x['bytes']; o=' < '.join(nice(y) for y in x['place'].split(' < ')[:3]); O[(o,'opengl/' in x['place'].split(' < ')[0])]+=x['bytes']
            for k,p in (SITES.items() if who=='graphics' else ()):
                if re.search(p,x['place']): C[k]+=x['bytes']; break
            else: C['all else']+=x['bytes']
        T=sum(v for k,v in C.items() if 'left out' not in k); js=T-(K['compiled code'] if who=='engine' else 0)
        print(n,who,'%.1f MB (without compiled code %.1f), frames %d'%(T/2**20,js/2**20,f(a+85)-f(a)),{k:round(v/2**20,1) for k,v in C.most_common()} if who=='graphics' else {k:round(v/2**20,1) for k,v in K.most_common(8)})
        print('     top',[(k[0],round(v/2**20,2)) for k,v in O.most_common(8)]); print('     opengl',round(sum(v for k,v in O.items() if k[1])/2**20,2),[(k[0],round(v/2**20,2)) for k,v in O.most_common() if k[1]][:14])
