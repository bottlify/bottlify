import os
import json,sys,collections,re
S=os.environ['STAND']+'/'; N=sys.argv[1]; d=json.load(open(S+'out/made-%s.json'%N)); t0=d[0]['ns']; rows=json.load(open(S+'out/run-%s.json'%N))['rows']
G=collections.Counter(); E=collections.Counter()
for r in d:
    if 'graphics/remote/worker' in r['place']: G[r['thread']]+=1
    if 'cork-host.js' in r['place']: E[r['thread']]+=1
g,e=G.most_common(1)[0][0],E.most_common(1)[0][0]; f=lambda s:min(rows,key=lambda x:abs(x['s']-s))['frames']
print('graphics',g,'engine',e)
for nm,a,b in (('1 the same draws',22,54),('2 states and textures changed',57,88),('3 16 new buffers',92,123),('4 16 new textures',127,158),('5 both',162,193)):
    n=f(b)-f(a); q=lambda t:sum(r['bytes'] for r in d if r['thread']==t and r['kind']!='a count alone' and a<=(r['ns']-t0)/1e9<b)/2**20
    print('%-32s %d-%d s, frames shown %5d; graphics %7.1f MB, %.2f MB/s, %.0f KB a frame; engine %.1f, %.2f MB/s, %.0f KB a frame'%(nm,a,b,n,q(g),q(g)/(b-a),q(g)*1024/max(1,n),q(e),q(e)/(b-a),q(e)*1024/max(1,n)))
