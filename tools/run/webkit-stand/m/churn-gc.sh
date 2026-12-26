#!/bin/bash
# HASH NAME: the five scenes with no counter: the tab's weight, the collections, the program's own frames
export S=${STAND:?the folder of the stand} REPO=${REPO:?the checkout} PATH=$PATH; H=$1; O=$S/pasr/$2; T=$S/z$H; [ -e $O ] && exit 1; mkdir -p $O; git -C $T checkout -- tools/run/webkit.mjs; python3 -I $S/m/mend.py $T && python3 -I $S/sum/patch10.py $T || exit 1; python3 -I - $T <<'P'
import sys
q=sys.argv[1]+'/tools/run/webkit.mjs'; w=open(q).read(); a="        app.on('loss',"; assert w.count(a)==1; w=w.replace(a,"        app.on('debug', ({ text })=>{ if (/^scene/.test(text)) say({ count: { who: 'scene', text, at: Date.now() } }); });\n"+a)
for z in ["for (const when of [95, 122, 140])", "for (const when of [95, 122, 150])"]: assert w.count(z)==1; w=w.replace(z,"for (const when of [])")
open(q,'w').write(w)
P
cd $T; touch $O/start; CONC=1 SAIDS=$O/counts.json node tools/run/webkit.mjs ${EXE:-$S/d9/churn.exe} --dist $T/modules/core/dist --seconds ${3:-135} --every 1 --memory 512 --executors 1 --cork '{"emitRust":"alone"}' --gc --json > $O/run.json 2> $O/run.err & R=$!
until P=$(ps -eo pid,rss,comm --sort=-rss | awk '$3 ~ /WebKitWebProces/ && $2 > 300000 {print $1; exit}') && [ -n "$P" ]; do kill -0 $R 2>/dev/null || exit 1; sleep 0.3; done; L=$(date +%s); while [ $(( $(date +%s) - L )) -lt ${4:-118} ]; do kill -0 $R 2>/dev/null || exit 1; sleep 0.2; done
$S/pasr/fullgc $P > $O/gc-1.txt; sleep 4; $S/pasr/fullgc $P > $O/gc-2.txt; sleep 4; bash $S/pasr/capture.sh $P $O/u bottle > $O/cap-u.txt 2>&1; wait $R; N="node --max-old-space-size=11000"; $N $S/pasr/owners.mjs $O/u $S/out/nm-all.txt 60 > $O/u/table.txt 2>&1; $N $S/pasr/blocks.mjs $O/u $S/out/nm-all.txt > $O/u/blocks.txt 2>&1; $N $S/pasr/sizes.mjs $O/u $S/out/nm-all.txt > $O/u/sizes.txt 2>&1; CLASS_AT=80 $N $S/pasr/shapes.mjs $O/u $S/out/nm-all.txt 24 > $O/u/shapes.txt 2>&1; echo $2-done >> $S/out/r7.done
