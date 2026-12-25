#!/bin/bash
# PID OUTDIR [bottle]: a whole look at a WebKit tab standing still; with a third word the largest range is left out.
R=$(cd "$(dirname "$0")" && pwd); O=$2; mkdir -p $O; kill -STOP $1; t0=$(date +%s.%N)
cat /proc/$1/smaps > $O/smaps; cat /proc/$1/status > $O/status; $R/pasread $1 $O/pieces /usr/lib/x86_64-linux-gnu/libjavascriptcoregtk-6.0.so.1 19adfe0 1996470 1997770 248 186e0f0 1ea3691 2> $O/err; $R/snap $1 $O/snap $3
kill -CONT $1; echo "stood $(echo "$(date +%s.%N) - $t0" | bc) s"
