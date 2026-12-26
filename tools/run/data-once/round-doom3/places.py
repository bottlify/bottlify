import sys; sys.path.insert(0,'SCRATCH/walk')
from nav import *
s=(3848,-1216,240); D={2:(0,s)}; q=[(0,2)]
while q:
    d,k=heapq.heappop(q)
    if d>D[k][0]: continue
    for t,to,a,b,tm in A[k][2]:
        n=d+math.dist(D[k][1],a)+math.dist(a,b)
        if to not in D or n<D[to][0]: D[to]=(n,b); heapq.heappush(q,(n,to))
# places that stand well: an area with four ways out and more, by the farthest from those taken
P=[(k,v) for k,v in D.items() if len(A[k][2])>=4]; T=[min(P,key=lambda p:p[1][0])]
while len(T)<22: T.append(max(P,key=lambda p:min(math.dist(p[1][1],t[1][1]) for t in T)))
T.sort(key=lambda p:p[1][0]); print(round(min(math.dist(a[1][1],b[1][1]) for a in T for b in T if a is not b)))
json.dump([[round(c,1) for c in v[1]] for k,v in T],open('round.json','w')); [print(round(v[0]),[round(c) for c in v[1]]) for k,v in T]
