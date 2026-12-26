import sys
p = sys.argv[1] + '/tools/run/webkit.mjs'; s = open(p).read()
if 'EXTRA' in s: sys.exit()
a = "        + (disk ? diskScript(disk.port) : ''));"; b = "rows.push({ s: now.s, rss: now.rss, frames });"; c = "        const words = wordsOf(said);\n        return { agent:"
assert s.count(a) == 1 and s.count(b) == 1 and s.count(c) == 1
s = s.replace(a, a[:-2] + " + (process.env.EXTRA ? readFileSync(process.env.EXTRA, 'utf8') : ''));").replace(b, "rows.push({ s: now.s, rss: now.rss, frames, d: Date.now() });").replace(c, "        const words = wordsOf(said);\n        if (process.env.SAIDS) writeFileSync(process.env.SAIDS, JSON.stringify(words.filter(x=>x.count)));\n        return { agent:")
open(p, 'w').write(s)
