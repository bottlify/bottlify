# When a second executor is opened

Status: plan, no code. 2026-12-24. Its values are to be measured (`not measured`).

**What is there now.** The scheduler asks for as many executors as it has ready threads without
one, at the first turn that leaves one over (`threads.js`, `cpu.wantExecutors(remotes.length +
unplaced)`). The most that ever ran at once is kept for the program, and its next run opens as many
at its start (`ranOnExecutors`, `learnExecutors`). One that ran nothing between two looks,
`executorIdleMs` apart, is closed. So one moment with two ready threads costs an executor for the
run, and every later run of the program from its first second.

**What it costs.** Counted on 600 functions two threads call in orders of their own (one run a
side): 1,194 regions translated for 1,020, 17.1 million instructions interpreted for 2.4, every
region's entries and instances held twice. In Doom 3 the tab was 190 to 270 MB larger and the level
began 15 to 20 s later (Cork Master's runs in containers, 2026-12-23), at the same frame rate; Call
of Duty 4 went from 11 to 25 frames a second.

**The figure.** *Unplaced share*: of a window of `UNPLACED_WINDOW` of the guest's clock, the part
in which at least one thread that may run elsewhere was ready and had no executor. The scheduler
has `readySince` of each thread; it adds the time between two of its turns while `unplaced > 0`, as
one sum, however many threads wait. A thread bound to the host does not count.

**The rule.**
- *Opened*: the share is at or over `OPEN_SHARE` in `OPEN_WINDOWS` windows in a row. A third by the
  same figure, taken with two open, and only where the host has `CORES_BESIDE` cores over.
- *Closed*: the time in which all open executors ran a thread at once is under `CLOSE_SHARE` in
  `CLOSE_WINDOWS` windows in a row. `CLOSE_SHARE` lies under `OPEN_SHARE`, or it opens and closes
  round one value. Idleness stays a reason of its own.
- *Named by the program*: a thread whose affinity mask names another processor opens it at once,
  as now: without it that thread does not run.
- *Learned*: not the most at once but the share of the last run in which the second was worth
  having by this rule. It is opened at the start only from `LEARNED_SHARE` on.

**A thread starved only while a level loads.** The rule cannot know it is a load. With
`OPEN_WINDOWS` short it opens, pays for its translations when translation is dearest, and closes
after `CLOSE_WINDOWS` with its memory given back but for what V8 keeps; with it long, the load runs
as on one processor. So `OPEN_WINDOWS` times the window has to be longer than what opening and
warming up cost, which the stand can say (a level's start on one and on two), and a load that is
over by then opens nothing. Of the next run it is asked by the learned share: a load of 20 s in ten
minutes of play is a thirtieth.

**The gate.** A program of three threads on the guest's own clock, whose second is starved for a
given part of every window: under the share none opens, over it one, it closes after, a mask opens
at once, and what the threads compute is the same in all of them. Beside it `executor-sweep.mjs`
on the owner's machine for the values.
