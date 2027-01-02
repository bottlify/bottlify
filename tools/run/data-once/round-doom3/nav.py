import re,heapq,math,sys,json
L=open('SCRATCH/walk/maps_game_demo_mc_underground.aas48').read()
sec=L[L.index('areas 1325 {'):L.index('nodes 4493')]
A={}
for m in re.finditer(r'^\t(\d+) \( (\d+) (\d+) \d+ \d+ -?\d+ \d+ \) (\d+) \{(.*?)^\t\}',sec,re.S|re.M):
    R=[]
    for r in re.finditer(r'^\t\t(\d+) (\d+) \(([^)]*)\) \(([^)]*)\) (\d+) (\d+)',m[5],re.M):
        R.append((int(r[1]),int(r[2]),tuple(map(float,r[3].split())),tuple(map(float,r[4].split())),int(r[6])))
    A[int(m[1])]=(int(m[2]),int(m[3]),R)
print(len(A),sum(len(a[2]) for a in A.values()),file=sys.stderr)
def ents():
    t=open('SCRATCH/walk/maps_game_demo_mc_underground.map').read(); out=[]
    for e in re.split(r'^// entity \d+\n',t,flags=re.M)[1:]:
        head=e.split('// primitive')[0]; out.append(dict(re.findall(r'^"([^"]+)" "([^"]*)"',head,re.M)))
    return out
