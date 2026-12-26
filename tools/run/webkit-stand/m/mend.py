# The stand's garbage mended in a tree: the disk of 11d1ab6b5 and the card of fcf5915ec, by hand where the patch does not fit. mend.py TREE
import os
import sys, subprocess
t = sys.argv[1]; r = os.environ['REPO']
open(t + '/tools/lib/webkit-disk.mjs', 'wb').write(subprocess.check_output(['git', '-C', r, 'show', '11d1ab6b5:tools/lib/webkit-disk.mjs']))
p = t + '/modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js'; s = open(p).read()
if 'const detach = ' in s: print('card mended before'); sys.exit()
a = "        buffer.getMappedRange = ()=>buffer.bytes.buffer;\n"; b = "                if (empty && !mappable)\n                {\n                    buffer.bytes = null;\n                }\n"; c = "            buffer.destroyed = true;\n            buffer.bytes = null;\n"
assert s.count(a) == 1 and s.count(b) == 1 and s.count(c) == 1, 'the card is another'
s = s.replace(a, a + "        const detach = (keeps)=>{ const bytes = buffer.bytes?.buffer.transfer(keeps ? undefined : 0); buffer.bytes = keeps && bytes ? new Uint8Array(bytes) : null; };\n").replace(b, "                detach(!empty || mappable);\n").replace(c, "            buffer.destroyed = true;\n            if (quiet || initial) detach(false);\n            buffer.bytes = null;\n")
open(p, 'w').write(s); print('mended')
