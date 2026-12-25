# Compiled modules a translator's worker still owns

2026-12-25, 58435fc47, Cellar f466fa2, Doom 3, 512 MB, one executor, Chrome 159, 115 s from the
start. For reading and for the gate of its cure; not to be landed.

- `counter.patch`, over 58435fc47: the worker keeps a `WeakRef` of each `WebAssembly.Module` it
  hands over and says with every answer how many are not collected yet, their wasm bytes, and how
  many it made (`sentAlive`); the engine's side keeps a row an answer: milliseconds, relink or
  not, regions in the batch, those four, modules held and regions running.
- `four-runs.txt`: `ta1`, `ta2` by the Rust alone, `tb1`, `tb2` without it; `alive.py` prints it.

A module counted may still be held by the engine too, so the count is the most that is dead. A
`deref` keeps its module to the end of that job, so the count is taken before the new one is added.
