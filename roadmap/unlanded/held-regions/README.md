# Live regions of a run

Data, not to be merged: every live region of both executors of Call of Duty 4 in its level bog_a, some
230 s in, under cloud/try-three-rules 43533cca2 with `{"copyCauses":true}`, and with `"translateOnce":false`
besides. One line a region. `entry` and `spans` (start-end) are hex; `entered` is the mark of `entered.js`,
its lowest bit the window of 20 s going on; a function's offset is in its module as a probe saw it compiled,
-1 where the probe could not tell. The `-diagnostics.json` files are the engine's own, seconds later:
executor 1 may have been closed and opened anew between the two.
