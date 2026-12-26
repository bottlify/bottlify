#!/bin/bash
# HASH NAME: the five scenes with no counter: the tab's weight, the collections, the program's own frames
export S=${STAND:?the folder of the stand} REPO=${REPO:?the checkout} PATH=$PATH; H=$1; O=$S/pasr/$2; T=$S/z$H; [ -e $O ] && exit 1; mkdir -p $O; git -C $T checkout -- tools/run/webkit.mjs; python3 -I $S/m/mend.py $T && python3 -I $S/sum/patch10.py $T || exit 1; python3 -I - $T <<'P'
import sys
q=sys.argv[1]+'/tools/run/webkit.mjs'; w=open(q).read(); a="        app.on('loss',"; assert w.count(a)==1; w=w.replace(a,"        app.on('debug', ({ text })=>{ if (/^scene/.test(text)) say({ count: { who: 'scene', text, at: Date.now() } }); });\n"+a)
for z in ["for (const when of [95, 122, 140])", "for (const when of [95, 122, 150])"]: assert w.count(z)==1; w=w.replace(z,"for (const when of [])")
open(q,'w').write(w)
P
cd $T; CONC=1 SAIDS=$O/counts.json node tools/run/webkit.mjs ${EXE:-$REPO/modules/core/test/fixtures/churn9.exe} --dist $T/modules/core/dist --seconds ${3:-215} --every 1 --memory 512 --executors 1 --cork '{"emitRust":"alone"}' --gc --json > $O/run.json 2> $O/run.err; echo $2-done >> $S/out/r7.done
