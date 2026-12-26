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

`one-owner.txt`, 2026-12-26: 9021955f3 (`yn1`, `yn2`, and `yph` by the phone's settings) and its
base 4419bfa72 (`yb1`, `yb2`), by `own-new.patch` and `own-base.patch`. Here every module that
comes into the worker is watched, made there or sent to it, and one sent several times is counted
once (`distinct`, against `handles`), with why it came. A stored module's bytes are not known (0).
