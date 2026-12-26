#!/bin/bash
# HASH NAME: what each thread makes in the five scenes of d9/churn.exe, both builds there already
export S=${STAND:?the folder of the stand} REPO=${REPO:?the checkout} PATH=$PATH; H=$1; N=$2; T=$S/z$H; git -C $T checkout -- tools/run/webkit.mjs; python3 -I $S/m/mend.py $T || exit 1; python3 -I - $T <<'P'
import sys
q=sys.argv[1]+'/tools/run/webkit.mjs'; w=open(q).read(); a="        app.on('loss',"; assert w.count(a)==1; open(q,'w').write(w.replace(a,"        app.on('debug', ({ text })=>{ if (/^scene/.test(text)) say({ count: { who: 'scene', text, at: Date.now() } }); });\n"+a))
P
for f in tools/run/webkit-made.mjs tools/run/made-ledger.c tools/lib/jit-names.mjs tools/lib/source-names.mjs tools/run/webkit-holds.mjs; do cp $REPO/$f $T/$f; done; cd $T
timeout 900 node tools/run/webkit-made.mjs $S/d9/churn.exe --symbols $S/dbg/x --seconds 210 --windows 0-20,20-200 --memory 512 --dist $T/modules/core/dist --names ${T}m/modules/core/dist --cork '{"emitRust":"alone"}' --args '' --top 40 --rows $S/out/made-$N.json --run $S/out/run-$N.json > $S/out/made-$N.txt 2>&1; echo $N-done >> $S/out/r7.done
