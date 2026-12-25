import sys; sys.path.insert(0,'SCRATCH/walk')
from nav import *
s=(3848,-1216,240); start=2; D={start:(0,s,None,None)}; q=[(0,start)]
while q:
    d,k=heapq.heappop(q)
    if d>D[k][0]: continue
    for t,to,a,b,tm in A[k][2]:
        n=d+math.dist(D[k][1],a)+math.dist(a,b)
        if to not in D or n<D[to][0]: D[to]=(n,b,k,a); heapq.heappush(q,(n,to))
goal=min((k for k,v in D.items() if 3900<v[0]<4200), key=lambda k:D[k][1][0]); P=[]; k=goal
while k is not None: P.append(D[k][1]); k=D[k][2]
P.reverse(); out=[P[0]]
for p in P[1:]:
    if math.dist(p[:2],out[-1][:2])>45: out.append(p)
for p in out: print([round(c) for c in p])
json.dump([[round(c) for c in p] for p in out[1:]],open('route.json','w'))
