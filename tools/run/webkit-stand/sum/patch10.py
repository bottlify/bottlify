# patch5, opened with CONC processes at once, and the cache's own account at 95, 122 and 140 s: its peak among it.
import os
import subprocess, sys
t = sys.argv[1]; subprocess.check_call(['python3', '-I', os.environ['STAND']+'/sum/patch5.py', t]); q = t + '/tools/run/webkit.mjs'; w = open(q).read()
a = "cpu: { cores: executors }, "; assert w.count(a) == 1; w = w.replace(a, a + "concurrency: CONC, ")
w = w.replace('async function start({', 'async function start({ CONC = 1,').replace('({ ...program,', '({ ...program, CONC: Number(process.env.CONC ?? 1),')
assert 'CONC: Number' in w and 'CONC = 1' in w
d = "        for (const when of [95, 122, 150])"; assert w.count(d) == 1
w = w.replace(d, "        for (const when of [95, 122, 140]) setTimeout(async()=>{ try { const all = await app.debug.tables(); say({ count: { who: 'cache', when, at: Date.now(), names: all.map(one=>one.name).join(), metrics: all.find(one=>one.name === 'cache')?.metrics ?? null, store: all.find(one=>one.name === 'system-store')?.metrics ?? null, longPass: JSON.stringify(all.find(one=>one.name === 'graphics')?.metrics ?? null).match(/\"longPass\":\"[^\"]*\"/g) } }); } catch (e) { say({ count: { who: 'cache', when, error: String(e) } }); } }, when * 1000 + 300);\n" + d); open(q, 'w').write(w)
