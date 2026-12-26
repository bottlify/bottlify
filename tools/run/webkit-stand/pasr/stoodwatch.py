# OUT: told by the page that no frame came for 350 ms, looks at what each thread of its process does, by its system call, 40 times 25 ms apart. Puts nothing into the page and stops nothing.
import http.server,sys,os,time,threading,json,subprocess
out=open(sys.argv[1],'a',buffering=1)
def pid():
    b=(0,0)
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                if open('/proc/%s/comm'%p).read().startswith('WebKitWebProces'):
                    r=int(open('/proc/%s/statm'%p).read().split()[1]); b=max(b,(r,int(p)))
            except OSError: pass
    return b[1]
rd=lambda p:open(p).read().strip()
def look(at):
    P=pid(); L=[]
    for k in range(40):
        t=time.time(); one={}
        for i in os.listdir('/proc/%d/task'%P):
            try:
                c=rd('/proc/%d/task/%s/comm'%(P,i)); s=rd('/proc/%d/task/%s/syscall'%(P,i)).split(); f=rd('/proc/%d/task/%s/stat'%(P,i)).rsplit(')',1)[1].split()
                if 'Worker' in c or c.startswith('WebKitWebProc') or f[0]=='R': one[i]=[c[:15],f[0],s[0] if s else '',(s[1][-5:]+' '+s[4]) if len(s)>4 else '',int(f[11])+int(f[12])]
            except OSError: pass
        L.append([round(t*1000),one]); time.sleep(max(0,0.025-(time.time()-t)))
    out.write(json.dumps({'at':at,'load':os.getloadavg()[0],'looks':L})+'\n')
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(s):
        n=int(s.headers.get('content-length',0)); at=s.rfile.read(n).decode(); threading.Thread(target=look,args=(at,)).start(); s.send_response(204); s.send_header('Access-Control-Allow-Origin','*'); s.send_header('Cross-Origin-Resource-Policy','cross-origin'); s.end_headers()
    def log_message(s,*a): pass
http.server.ThreadingHTTPServer(('127.0.0.1',8765),H).serve_forever()
