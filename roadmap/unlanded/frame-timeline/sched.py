import glob,sys,time,json
def snap():
    r={}
    for p in glob.glob('/proc/[0-9]*/task/[0-9]*'):
        try:
            n=open(p+'/comm').read().strip(); a,b,c=map(int,open(p+'/schedstat').read().split()); cmd=open(p.rsplit('/task',1)[0]+'/cmdline').read()
        except Exception: continue
        if 'chrome' in cmd: r[p]=(n,a,b)
    return r
s=float(sys.argv[1]); x=snap(); t=time.time(); time.sleep(s); y=snap(); d=time.time()-t
o=[(v[0],(v[1]-x[k][1])/1e7/d,(v[2]-x[k][2])/1e7/d,k.split('/')[2]) for k,v in y.items() if k in x]
o.sort(key=lambda z:-z[1]); print('kernel: thread, % on a processor, % ready and waiting for one')
for n,a,b,p in o[:12]: print(f'  {n:16s} {a:6.1f} {b:6.1f}  pid {p}')
print('  all threads on processors',round(sum(z[1] for z in o)),'% of one')
