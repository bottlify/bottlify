# A call into the guest made as its thread is sent elsewhere

Status: plan, a first piece written and held back (`548985083`), 2026-12-24.

A host call that has given up the processor may call the guest on its thread by a promise. Where
another such call had just sent the thread to a routine, the second took its place: the routine
never ran, and whoever waited for its return waited for ever. Wine's `jscript:activex` met it in
`exit`, whose atexit handler was lost to a script engine's late word to its site. The engine is
cured by itself: it closes inside its last Release (`6528ff87e`).

The first piece makes the second call wait until the thread is back in a host call that waits for
its answer, first come, first run (`callback.js`, `sentAlready`). It is not to land as it is:

1. **A call that never runs is dropped and said.** A thread that ends with calls waiting leaves
   their promises for ever, and nobody hears of it: it should be a divergence.
2. **`transfer` drops what the abandoned calls asked for.** A thread sent on for good, by a catch or
   a longjmp, runs a waiting call at its next wait, though what asked for it is gone.
3. **No closures where nothing waits.** Every `call` makes two more than before, in a hot place;
   not measured.
4. **`finish` is covered, or named.** The rule holds only while a host call further out waits. A
   thread sent back to its own code with none further out can still be sent elsewhere first.

Wanted with it: all of core's `*.itest.js`, and `jscript` of Wine's tests at both widths, with the
cure and without.
