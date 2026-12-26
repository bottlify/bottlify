import json,sys,statistics as st
for n in sys.argv[1:]:
    A=json.load(open('/tmp/claude-0/s/767380309069/scratchpad/walk/%s.why.json'%n))['alive']; G=[r for r in A if len(r)>=14]; t0=A[0][0]; m=max(G,key=lambda r:r[3]); b=max(G,key=lambda r:r[4])
    print('==',n,'answers',len(A),'most distinct %d at %d s, most bytes %.1f MB at %d s; distinct in all %d; handles %d'%(m[3],(m[0]-t0)//1000,b[4]/2**20,(b[0]-t0)//1000,G[-1][5],G[-1][7])); last=-9
    for r in G:
        s=(r[0]-t0)//1000
        if s-last>=8: last=s; print('   %3d s distinct %4d %5.1f MB | handles %4d: made here %d, lists %d, one function %d, stored %d | engine holds %d'%(s,r[3],r[4]/2**20,r[6],r[8],r[9],r[10],r[11],r[12]))
