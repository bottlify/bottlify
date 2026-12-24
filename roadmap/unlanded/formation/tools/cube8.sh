S=SCRATCH; export PATH=$S/n24/off/bin:$PATH; cd $S/bt; mkdir -p $S/res
N='"loopBlocks":100000'; T='"translateOnce":false'; U='"stops":false'
for r in vm-sse vm-x64 entities-sse entities-x64 containers-sse containers-x64 spread-sse lua-frame32 lua-frame64 sqlite32; do
k(){ node tools/translator/translator-bench.mjs --stand $S/stand --base $S/ok --new $S/ok --jobs 4 --rows "^$r\$" --cork-base "{$2}" --cork-new "{$3}" --json $S/res/cube-$r-$1.json > $S/res/o 2> $S/res/e && { echo "[$2] [$3]"; sed -n '/^program/,/geomean/p' $S/res/o | grep -v "^program\|geomean"; } || echo "$r $1 FAILED $(tr '\r' '\n' < $S/res/e | grep -m1 'Error:' | cut -c1-160)"; }
k 1 "" "$U"; k 2 "$T" "$N"; k 3 "$U,$T" "$U,$N"; k 4 "$T,$N" "$U,$T,$N"; done; date; echo cube-end
