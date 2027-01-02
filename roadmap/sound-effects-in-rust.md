# DirectSound's place in space and its effects, in Rust

Status: plan, no code, put off by the owner's order until the graphics are in Rust (2027-01-02). By reading; nothing measured.
The crates are there, off: [`spatial-rust`](../modules/core/src/layers/audio/dsound/spatial-rust/README.md) and
[`effects-rust`](../modules/core/src/layers/audio/dsound/effects-rust/README.md).

**Today** a 3D buffer keeps its place and is heard as an ordinary one (a divergence), and the nine standard effects keep
their parameters and change nothing (A264). Joined, every program with 3D sound is heard otherwise: quieter far off, to a
side, shifted as it moves. The formulas were chosen, and were not compared with Windows: the gates hold that Rust counts
what was meant. So the owner listens to a build before it goes to dev.

## Place in space, first

The crate's table in the run's memory is the one owner, written by the process's thread; `spatial.js` stays as the
reference. The device is as it is: it is given four words, and `project` counts them. To be done:

- a buffer has two rates: the one GetFrequency answers, and the one it plays at, which moves the cursor, the queue and the
  notifications. `buffers.js` has one;
- a listener that moved has all its buffers counted again, and CommitDeferredSettings all at once; `dwApply` is not looked
  at today;
- the table has a number of voices given as it is opened, and never moves. It has to grow.

## Effects, second

The audio thread runs them, in the order the sound is played: run at Unlock, an echo hears a buffer as it was written. The
crate wants one owner for a voice, and the parameters are the process's. So there are two: the process's, with the
parameters and COM's answers, and the audio thread's, with the history. The parameters go over by a seqlock and are taken
as a block begins. The process's needs a record without a history, which the crate has not: an echo's is 2 s a channel.

A program's own effect is its x86 code and cannot run there: it runs at Unlock, as now. A chain of both is a divergence.
