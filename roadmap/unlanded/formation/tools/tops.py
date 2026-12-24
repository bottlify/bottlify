import sys,collections as C
sys.path.insert(0,'SCRATCH'); from cod4 import load
R=load('SCRATCH/cod4/rules-on.tsv')
print('tops',C.Counter(r['top'] for r in R).most_common())
by=C.defaultdict(list)
for r in R: by[r['e'],r['en']].append(r)
P=[v for v in by.values() if len(set(r['top'] for r in v))>1]
print('entries at several tops',len(P),'how many tops',C.Counter(len(set(r['top'] for r in v)) for v in P))
print('pairs of tops',C.Counter(tuple(sorted(set(r['top'] for r in v))) for v in P).most_common(14))
lately=lambda r:(r['mk']&3)!=0
print('entered lately: all of them',sum(all(map(lately,v)) for v in P),'one only',sum(sum(map(lately,v))==1 for v in P),'none',sum(not any(map(lately,v)) for v in P))
# mark is by entry address: shared by tops
print('marks equal within entry',sum(len(set(r['mk'] for r in v))==1 for v in P))
P.sort(key=lambda v:-sum(max(0,r['fl']) for r in v))
for v in P[:14]: print('%x'%v[0]['en'],'exec',v[0]['e'],[(r['top'],r['h'][:4],len(r['sp']),r['g'],r['fl'],r['mk']) for r in sorted(v,key=lambda r:r['top'])])
print('---- where the several-top entries lie, by 64 KB of address, extra regions')
c=C.Counter((v[0]['en']>>16) for v in P for _ in range(len(v)-1)); print([(hex(k<<16),n) for k,n in c.most_common(12)])
sz=C.Counter('blocks<=4' if len(v[0]['sp'])<=4 else '<=16' if len(v[0]['sp'])<=16 else '<=64' if len(v[0]['sp'])<=64 else 'more' for v in P); print(sz)
