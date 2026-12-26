import os
import json,re,sys,collections
S=os.environ['STAND']+'/pasr/'
for N in sys.argv[1:]:
    r=json.load(open(S+N+'/run.json')); R=r['rows']; c=[x['count'] for x in json.load(open(S+N+'/counts.json'))]; m=[(x['at'],x['text']) for x in c if x.get('who')=='scene']; L=r.get('log') or []; print('##',N,'losses',str(r.get('losses'))[:200])
    near=lambda t:min(R,key=lambda x:abs(x['d']-t)); G=collections.defaultdict(list)
    for l in L:
        for q in re.finditer(r"\[GC<(0x\w+)>: START M (\d+)kb => (\w+?)Collection",l):
            t=re.match(r'([\d.]+)',l); G[q[1]].append(float(t[1]) if t else 0)
    t0=R[0]['d']-1000
    for (a,x),(b,y) in zip(m,m[1:]+[(R[-1]['d'],'scene - frames '+'0')]):
        fr=int(y.split()[-1])-int(x.split()[-1]) if y.split()[-1]!='0' else 0; q,p=near(a),near(b); top=max(z['rss'] for z in R if a<=z['d']<=b)
        s0,s1=(a-t0)/1000,(b-t0)/1000; print('%s: %.0f s, the program\'s frames %d (%.0f a second), shown %d; tab %.0f -> %.0f MB, highest %.0f; collections by heap %s'%(x[:7],(b-a)/1000,fr,fr/max(1,(b-a)/1000),p['frames']-q['frames'],q['rss']/2**20,p['rss']/2**20,top/2**20,sorted([sum(s0<=t<s1 for t in v) for v in G.values()],reverse=True)[:5]))
