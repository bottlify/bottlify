import sys,collections as C
sys.path.insert(0,'SCRATCH'); from cod4 import load
MB=1/1048576; lately=lambda r:(r['mk']&3)!=0
for f in sys.argv[1:]:
    R=load(f); print('=====',f)
    same=C.defaultdict(list)
    for r in R:
        if r['fl']>=0: same[r['h'],r['top'],r['en']].append(r['fl'])
    d=[max(v)/max(1,min(v)) for v in same.values() if len(v)>1]; d.sort()
    print('the same region at the same top in both executors, lengths apart by: median %.1f, ninth tenth %.1f, n %d'%(d[len(d)//2],d[len(d)*9//10],len(d)))
    mods=C.defaultdict(list)
    for r in R: mods[r['e'],r['m']].append(r)
    for v in mods.values():
        live=v[0]['mb']*min(1,len(v)/max(1,v[0]['mf'])); w=sum(r['g'] for r in v) or 1
        for r in v: r['w']=live*r['g']/w
    tot=0
    for e in (0,1):
        L=[r for r in R if r['e']==e]; by=C.defaultdict(list); hold=C.defaultdict(list)
        for r in L:
            by[r['en']].append(r)
            for a in r['starts']: hold[a].append(r)
        gone=set(); whole=[]
        for a in sorted(L,key=lambda r:r['g']):
            if any(b is not a and id(b) not in gone and b['top']==a['top'] and a['starts']<=b['starts'] for b in hold[a['en']]): gone.add(id(a)); whole.append(a)
        W=sum(r['w'] for r in L)*MB
        tops=0; hs=0
        for v in by.values():
            if len(set(r['top'] for r in v))>1:
                s=sorted((r['w'] for r in v),reverse=True); tops+=sum(s[1:])
                g=C.defaultdict(list)
                for r in v: g[r['h']].append(r['w'])
                hs+=sum(sum(sorted(x,reverse=True)[1:]) for x in g.values())
        print('executor',e,'live %.1f'%W,'| whole inside another %d, %.1f'%(len(whole),sum(r['w'] for r in whole)*MB),'| more tops of an entry %.1f, of them same code %.1f'%(tops*MB,hs*MB),'| not lately %.1f'%(sum(r['w'] for r in L if not lately(r))*MB))
    k0=set((r['en'],r['h'],r['top']) for r in R if r['e']==0); print('in both executors %.1f'%(sum(r['w'] for r in R if r['e']==1 and (r['en'],r['h'],r['top']) in k0)*MB),'sum of module bytes %.1f'%(sum(v[0]['mb'] for v in mods.values())*MB))
