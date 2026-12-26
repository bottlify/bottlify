# A clean webkit.mjs with: counts handed out (patch.py), cork's numbers told at 95, 122 and 150 s alone, a disk that stays (DISKDIR), and the app closed at its end (CLOSES) so its cache is saved whole.
import os
import sys, subprocess
t = sys.argv[1]; subprocess.check_call(['git', '-C', t, 'checkout', '--', 'tools/run/webkit.mjs']); subprocess.check_call(['python3', '-I', os.environ['STAND']+'/sum/patch.py', t])
q = t + '/tools/run/webkit.mjs'; w = open(q).read(); c = "await openDisk(join(home, 'disk'))"; assert w.count(c) == 1
w = w.replace(c, "await openDisk(process.env.DISKDIR ?? join(home, 'disk'))")
d = "        setTimeout(async()=>{\n            const { metrics }"; assert w.count(d) == 1
w = w.replace(d, "        for (const when of [95, 122, 150]) setTimeout(async()=>{ const t = (await app.debug.tables()).find(one=>one.name === 'cpu')?.metrics; if (!t) return; const all = [t.cork, ...(t.executors ?? []).map(one=>one.cork ?? one)]; const flat = {}; const walk = (o, at, deep)=>{ for (const [k, v] of Object.entries(o ?? {})) { if (typeof v === 'number') flat[at + k] = v; else if (v && typeof v === 'object' && deep < 2 && !Array.isArray(v)) walk(v, at + k + '.', deep + 1); } }; all.forEach((o, i)=>walk(o, i + ':', 0)); say({ count: { who: 'corkAll', when, at: Date.now(), flat } }); }, when * 1000);\n" + d)
e = "            const lives = metrics.cork.moduleLives;\n"; assert w.count(e) == 1
w = w.replace(e, e + "            if (/closes/.test(location.search) || CLOSES) { const a = performance.now(); try { await app.dispose(); } catch (x) { say({ count: { who: 'closed', error: String(x) } }); } say({ count: { who: 'closed', at: Date.now(), ms: performance.now() - a } }); }\n")
w = w.replace("async function start({", "async function start({ CLOSES = false,").replace("({ ...program,\n    entry:", "({ ...program, CLOSES: Boolean(process.env.CLOSES),\n    entry:") if "({ ...program,\n    entry:" in w else w
assert 'CLOSES: Boolean' in w and 'CLOSES = false' in w
open(q, 'w').write(w)
p = t + '/tools/lib/webkit-disk.mjs'; s = open(p).read()
if 'existsSync' not in s:
    a = "    mkdirSync(directory);"; b = "openSync(join(directory, encodeURIComponent(name)), 'w+');"; assert s.count(a) == 1 and s.count(b) == 1
    s = "import { existsSync } from 'node:fs';\n" + s.replace(a, "    mkdirSync(directory, { recursive: true });").replace(b, "openSync(join(directory, encodeURIComponent(name)), existsSync(join(directory, encodeURIComponent(name))) ? 'r+' : 'w+');"); open(p, 'w').write(s)
