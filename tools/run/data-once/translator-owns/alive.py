import json,sys,statistics as st
for n in sys.argv[1:]:
    d=json.load(open('/tmp/claude-0/s/767380309069/scratchpad/walk/%s.why.json'%n)); A=d['left']['alive'] if 'left' in d else d['every'][0]['alive']; F=[r for r in A if not r[1]]; R=[r for r in A if r[1]]; t0=A[0][0]
    print('==',n,'batches',len(F),'relink',len(R),'regions asked',sum(r[2] for r in F),'size median',st.median(r[2] for r in F),'mean %.2f'%st.mean(r[2] for r in F),'ones',sum(r[2]==1 for r in F),'over 16',sum(r[2]>16 for r in F))
    G=[r for r in A if len(r)>=9]
    if G:
        m=max(G,key=lambda r:r[4]); drops=sum(1 for a,b in zip(G,G[1:]) if b[3]<a[3]*0.5 and a[3]>10); print('   own at once most %d modules %.1f MB at %d s; made in all %d, %.1f MB; big drops %d'%(m[3],m[4]/2**20,(m[0]-t0)//1000,G[-1][5],G[-1][6]/2**20,drops))
        last=-9
        for r in G:
            s=(r[0]-t0)//1000
            if s-last>=8: last=s; print('    %3d s own %4d %5.1f MB | made %4d %5.1f MB | held %4d regions %d'%(s,r[3],r[4]/2**20,r[5],r[6]/2**20,r[7],r[8]))
