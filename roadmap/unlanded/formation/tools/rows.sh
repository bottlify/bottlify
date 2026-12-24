# rows.sh TAG BASE NEW ROWS... : each pattern a run of its own
S=SCRATCH; export PATH=$S/n24/off/bin:$PATH; T=$1; B=$2; N=$3; shift 3; mkdir -p $S/res; cd $S/bt; node --version
for r in "$@"; do node tools/translator/translator-bench.mjs --stand $S/stand --base $S/$B --new $S/$N --jobs 4 --rows "^($r)\$" --json "$S/res/$T-${r//[^a-z0-9]/_}.json" > $S/res/o 2> $S/res/e; c=$?; if [ $c = 0 ]; then sed -n '/^program/,/geomean/p' $S/res/o | grep -v "^program\|geomean"; else echo "$r FAILED $(tr '\r' '\n' < $S/res/e | grep -m1 'Error:' | cut -c1-200)"; fi; done; date; echo rows-end
