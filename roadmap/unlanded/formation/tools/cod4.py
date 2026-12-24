import sys,collections as C
def load(f):
    R=[]
    for l in list(open(f))[1:]:
        e,m,mb,mf,fo,fl,en,top,h,mk,sp=l.rstrip('\n').split('\t')
        sp=[tuple(int(x,16) for x in s.split('-')) for s in sp.split()]
        R.append(dict(e=int(e),m=int(m),mb=int(mb),mf=int(mf),fl=int(fl),en=int(en,16),top=int(top),h=h,mk=int(mk),sp=sp,g=sum(b-a for a,b in sp),starts=set(a for a,_ in sp)))
    return R
def main(f):
    R=load(f); print('=====',f)
    MB=1/1048576
    mods=C.defaultdict(list)
    for r in R: mods[r['e'],r['m']].append(r)
    for e in (0,1):
        M=[(k,v) for k,v in mods.items() if k[0]==e]
        tot=sum(v[0]['mb'] for k,v in M); fn=sum(v[0]['mf'] for k,v in M); lv=sum(len(v) for k,v in M)
        print('executor',e,'modules',len(M),'MB %.1f'%(tot*MB),'functions',fn,'live',lv)
        H=C.defaultdict(lambda:[0,0,0,0])
        for k,v in M:
            s=len(v)/max(1,v[0]['mf']); q=min(4,int(s*4)+ (0 if s*4%1==0 and s<1 and s>0 else 1)); big='big' if v[0]['mf']>=100 else 'small'
            b=H[big,q]; b[0]+=1; b[1]+=v[0]['mb']; b[2]+=v[0]['mb']*max(0,1-s); b[3]+=len(v)
        for k in sorted(H): print('   ',k[0],'live share <= %d/4'%k[1],'modules',H[k][0],'MB %.1f'%(H[k][1]*MB),'dead MB %.1f'%(H[k][2]*MB),'live regions',H[k][3])
    # share of wasm per region
    for v in mods.values():
        live=v[0]['mb']*min(1,len(v)/max(1,v[0]['mf'])); known=[r for r in v if r['fl']>=0]
        w=sum(r['g'] for r in v) or 1
        for r in v: r['w']=r['fl'] if r['fl']>=0 else live*r['g']/w
    for e in (0,1):
        L=[r for r in R if r['e']==e]; W=sum(r['w'] for r in L); lately=lambda r:(r['mk']&3)!=0
        print('executor',e,'live wasm MB %.1f'%(W*MB),'entered lately %.1f'%(sum(r['w'] for r in L if lately(r))*MB),'marks0 %.1f'%(sum(r['w'] for r in L if r['mk']==0)*MB))
        by=C.defaultdict(list)
        for r in L: by[r['en']].append(r)
        ag=[x for v in by.values() if len(v)>1 for x in v]; ex=sum(sum(sorted((r['w'] for r in v))[:-1]) for v in by.values() if len(v)>1)
        kinds=C.Counter()
        for v in by.values():
            if len(v)>1:
                t=len(set(r['top'] for r in v)); hs=len(set(r['h'] for r in v)); kinds['tops differ' if t==len(v) else 'same top','hash same' if hs==1 else 'hash differs']+=len(v)-1
        print('   same entry again: entries',sum(len(v)>1 for v in by.values()),'extra regions',sum(len(v)-1 for v in by.values()),'extra MB %.1f'%(ex*MB),dict(kinds))
        hold=C.defaultdict(list)
        for r in L:
            for a in r['starts']: hold[a].append(r)
        gone=set(); whole=[]
        for a in sorted(L,key=lambda r:r['g']):
            c=[b for b in hold[a['en']] if b is not a and id(b) not in gone and (b['top']==a['top']) and a['starts']<=b['starts']]
            if c: gone.add(id(a)); whole.append(a)
        print('   wholly inside another, same top: regions',len(whole),'MB %.1f'%(sum(r['w'] for r in whole)*MB),'not entered lately MB %.1f'%(sum(r['w'] for r in whole if not lately(r))*MB))
        g=sum(r['g'] for r in L); once=sum(max(b-a for x in v for a,b in x['sp'] if a==s) for s,v in hold.items())
        print('   guest KB %.0f'%(g/1024),'once %.0f'%(once/1024))
    k0=set((r['en'],r['h'],r['top']) for r in R if r['e']==0); both=[r for r in R if r['e']==1 and (r['en'],r['h'],r['top']) in k0]
    print('executor 1 regions the same as one of executor 0:',len(both),'MB %.1f'%(sum(r['w'] for r in both)*MB))
if __name__=='__main__':
    for f in sys.argv[1:]: main(f)
