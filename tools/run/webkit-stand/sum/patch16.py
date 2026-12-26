# patch14, whose round is put aside for three changes of level by the console: the cellar, Mars City, Mars City again, the cellar; turning and stepping in each; cork's numbers told 6 s before each look.
import os
import subprocess, sys
S=os.environ['STAND']+''; t = sys.argv[1]; subprocess.check_call(['python3', '-I', S+'/sum/patch14.py', t]); q = t + '/tools/run/webkit.mjs'; w = open(q).read()
a = "setTimeout(()=>{ mode = 'round'; began = Date.now();"; i = w.index(a); e = "88000); }, WAIT);"; j = w.index(e, i) + len(e)
new = """setTimeout(()=>{ mode = 'round'; const go = (at, f)=>setTimeout(f, at * 1000); const move = at=>{ for (let k = 0; k < 8; k++) { go(at + k * 3, ()=>hold('ArrowRight', true)); go(at + k * 3 + 1.2, ()=>{ hold('ArrowRight', false); hold('ArrowUp', true); }); go(at + k * 3 + 2.6, ()=>hold('ArrowUp', false)); } };
          move(0); go(28, ()=>numbers('A')); go(50, ()=>{ tell({ who: 'map', to: 'mars_city1' }); tap('F9'); }); move(120); go(150, ()=>numbers('B')); go(172, ()=>{ tell({ who: 'map', to: 'mars_city2' }); tap('F11'); }); move(245); go(275, ()=>numbers('C')); go(297, ()=>{ tell({ who: 'map', to: 'underground' }); tap('F12'); }); move(370); go(400, ()=>{ mode = 'done'; void numbers('D'); }); }, 5000);"""
w = w[:i] + new + w[j:]; b = 'bind "%s" "setviewpos'; c = 'files: [{ path: \'C:\\\\App\\\\demo\\\\round.cfg\', bytes: new TextEncoder().encode("'; assert w.count(c) == 1, 'the cfg'; w = w.replace(c, c + 'bind \\"F9\\" \\"map game/demo_mars_city1\\"\\nbind \\"F11\\" \\"map game/demo_mars_city2\\"\\nbind \\"F12\\" \\"map game/demo_mc_underground\\"\\n')
open(q, 'w').write(w)
