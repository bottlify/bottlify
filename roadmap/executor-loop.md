# An executor's loop, whole in Rust

Status: taken 2027-01-01. `switch_to` and `run_slice` are there, and the product changes threads by the first
since 2027-01-02; the loop is not written. The kernel's part and the translator's are each its own's.
What is not measured is marked so.

**What it is.** A slice, its end by a wait or by its budget, the choice of a thread, the change to it,
the next slice: on every executor, with no JavaScript between. Now each step is the process's thread's,
in JavaScript, and a thread of another executor that waits asks it and stands until it is answered.

**What is to be had.** In 125 s of Call of Duty 4: 82 thousand waits that ran out, 42 to 58 us each in
node, some 3 % of the engine's thread (an estimate, two machines). 100 thousand waits for events stand
beside 146 thousand calls of the second executor's in another run of the game: how many of those calls
are waits is **not measured**, and is asked of the stand first (`awaitedAnswers`), as the fourth part
below is worth what they are. No frame rate is promised.

## Who calls whom

```rust
// The kernel's. `exec` is the executor asking, `at` the guest's time in ms.
fn sched_next(head: u32, exec: u32, at: f64, out: *mut Turn) -> i32; // GO, NOBODY, or an exit's name
fn sched_ended(head: u32, exec: u32, thread: u32, retired: f64, why: u32);
fn trap_waits(head: u32, thread: u32, trap: u32, regs: u32, call: u32) -> i32;
// The translator's.
fn switch_to(from: *mut u8, to: *const u8);
fn run_slice(head: u32, thread: u32, asked: i32, out: *mut u32) -> i32;
```

The loop is the translator's: `sched_next`, `switch_to`, `run_slice`, `sched_ended`, round. `Turn` has
the thread's row, its saved block and how long it runs. `trap_waits` is as agreed in
[wasm-to-wasm.md](wasm-to-wasm.md), of any executor.

## One owner

All the scheduler decides by is in words, and nothing of it in JavaScript beside: a field of a thread's
object reads the word. Today one thread writes them. From the fourth part each executor does, under one
lock of the head (Cellar's owned lock), held for a choice and never across a slice, a sleep or a call.

**Who holds it may be stopped by the browser in the middle of a choice.** The lock says whose it is. Another
looks for a short while, then gives its own thread one more short slice, which is always lawful, or with
none to run sleeps on it with an end; at each end it asks whether the holder's thread is
still there. Alive, it is waited for: nobody takes a choice half made from a thread that will go on with it.
Gone, its lock is broken as Cellar breaks those of a thread that left, and the program is stopped with the
name of what was half done. How long the look and the sleep are, and how long one waited at the most, are
numbers of the report. The gate holds one executor inside the lock and has another come for it.

**Who stands where is read from the words alone**, by whoever asks, with nothing asked of a loop: each
executor's thread, since when, and whether it is in a slice, in a call (which), in a choice, asleep, or waits
for the lock. An executor at work for seconds answers no message, and a report said so and no more.

## What a change of threads has beside the saved block

Every register, flags, x87, vectors and the thread block's base are in it. Not in it:

| What | Where it goes |
| --- | --- |
| the processor is in `hlt` | a word of `Turn`; a parked call and a `hlt` are told apart by it |
| where the thread goes on, its stack and its answer | written into the saved block by who wakes it (agreed) |
| a call parked in its stub goes back through the stub's `ret`, two reads and a write of the program's stack | the translator's, in `switch_to`: the kernel's module reads no memory of the program's |
| the processor `cpuid` names, by the thread's mask | a word of `Turn` |
| the stack's two ends, looked at for an overflow | two words of the thread's row; outside them is an exit with a name |
| routines no slice ends inside | the table of them in words; the slice goes on to the routine's end |

No debug register is kept by the cpu layer or by cork. What a slice is asked of the process's memory (the
run whole or not, its end, the switches, code written by another executor) is four words looked at
before each slice, and is no thread's.

**A thread whose code an executor never ran is taken with nothing asked.** Cork keeps nothing by
thread: code with no translation there is interpreted, as at a first run. So the fourth part may take
any thread. What it costs is that code is translated on each executor it runs on, as now.

**Two modules.** The regions call the trap's function of cork's module, which asks `trap_waits`; the
kernel's is made first and imported, by the order of [wasm-to-wasm.md](wasm-to-wasm.md).

## What still goes to JavaScript

Each is an exit with a name, counted in the report. With nobody ready the slices are closed and the
thread sleeps by its bell.

| Exit | How often | Whose, and can it go |
| --- | --- | --- |
| a call that is not one of these waits | Call of Duty 4's second executor: 146 thousand in a run; what they are is **not measured**. Doom 3 in play, one executor: some 350 a second | the layers'; each goes as its function does |
| a turn of the event loop, by which translations, messages of the browser's and timers land | 20 a second an executor since 2027-01-01, and 250 while the translator waits for something of it (`awaitsTurn`); before, 250 whether anything came or not | none is left where the loop is told by a word that something is posted |
| a start found hot, a batch to form or to publish | with new code alone; in steady play none | translator: the list of starts goes to Rust, publishing stays |
| the section of the frames left, so that another thread may put a frame out | within 2 ms of its entry (a number to be held by a test, and measured first: a region's run to its next look at the budget is added to it): a loop that never leaves it holds every other executor's wait for room | translator, by Cellar's crate; until then an exit by the clock |
| counts of hot starts halved | once in 2^26 instructions interpreted | translator: a loop over bytes |
| the memory grew, a word of the four above changed, code was written by another | rare; a page with code and data beside it is an exception | stays |
| a fault, a closed or held page, a frame's bytes on their way | rare in play | stays |
| an instruction the interpreter leaves (a port, `cpuid`, `rdtsc`) | `rdtsc` may be thousands a second in a protected program: **not measured** | `rdtsc` goes; the rest stay |
| a timer whose handler is JavaScript, an APC, a debugger, a thread's first slice and its end | **not measured** | stays |

Doom 3's figure is a difference of two runs, of 40 and 100 s (183,522 and 162,722 calls; 260,513 and 94,202
turns, 2,770 a second), the same tree, a 4-core VM with no card. Turns there end by their length: such a turn
is a slice, a choice and no exit at all. Crysis: **not measured**, asked of the stand with its island.

**Where the loop cannot run yet**, and the key cannot be on: a 64-bit process of two blocks of code (an image
past 4 GiB), a run partly in its file whose stack is read untested, a memory64, a slice timed or traced.
The first two are work of this plan; a timed slice keeps the host's loop, as a tool's.

There is no second way in JavaScript. What is not written yet stops the program and says its name, and
`cpu.loop: 'rust'` stays off until the list of those is empty; then the old way goes in one change.

## What a slice asked of JavaScript

Doom 3's demo in play, two executors, fake GPU, a 4-core VM, 10 s from the 72nd, calls counted by V8 (`Profiler`'s
precise coverage), one run, 2027-01-02. The other executor: 2,166 slices a second and 462 thousand calls of JavaScript
functions, 213 a slice. The process's own: 324 slices of its own a second. A call's time is **not measured** here.

| Road | Calls a second | Functions | What it holds | How it goes |
| --- | --- | --- | --- | --- |
| a slice begun and ended, its rounds readied (`runSlice`, `runSliceInside`, `readyRounds`, `followRun`, `notePace`) | 178 thousand, 82 a slice | 174, some 900 lines | a dozen flags in variables, the section of the frames, the ring of the last slices | 1. whole, one call of wasm a slice; the flags are words |
| Cellar's from there: the section entered and left, the frames' queue looked at, words read | 95 thousand, 44 a slice | 274, all its callers' | words alone | 1. the section with the slice; the rest with who calls it |
| a store through a stack or past the run looked at (`countHeld`, `holdsIn`) | 47 thousand | 11 | regions' spans, in the run already | 4. with the exits |
| code another executor wrote over (`takeCodeWrites`, `pageWritten`) | 36 thousand | 15 | marks in words already | 2. the look and a page with no code of this one; a region let go stays |
| the translator asked every 4 ms (`formPending` and the 20 it asks) | 39 thousand | 195 | its queues | 5. one word says there is nothing |
| why a region left, and the entry of the next (`regionLeft`, `missAt`, `entryOf`) | 15 thousand | 44 | rows of targets, in the run already | 3. the exits `rounds` does not answer yet |
| `rdtsc`'s clock | 6 thousand | 6 | a scale and its last answer | 6. an import of the clock alone |
| the registers changed with another executor's (`swap`) | 203 on the process's | 1 | two blocks | 1. a loop in wasm |

**Made since (2027-01-02), and the road is closed for the other executor.** `whole_slices` of `run_slice.rs` begins
and ends slices itself, the section of the frames with them, one after another while the thread may go on, nothing is
the host's and no more than 4 ms went by (1); the host's own begin is left for tools, the tests' reference, a process of
two blocks of code and a slice it is to look at first, 97 of 20,574 of the process's, and the report counts them. A
store into code is told only who holds code on its page (2): of 30 thousand calls a second 1 is left, and none was
worth a move to Rust. An exit the host answers goes on from where it stood (3). The regions an access missed in are
looked for once (4). The translator is asked every 4 ms, the calls it learns from read in wasm between (5).

What it was worth, by profiles of ten seconds, one run each on trees not the same: JavaScript of the cpu layer and cork
took 4.33 % of the other executor's thread before and 2.47 after, and its calls went from 434 thousand a second to some
150. Frames a second did not change past the noise of four pairs. What is left has no function past 0.4 % of the
thread: `rdtsc`'s clock (6) is 0.05 to 0.1 and is not worth its own road.

What the last run translated was being written out in the same ten seconds, 28 thousand calls, and is no slice's.

## Parts, each with its gate

1. **The choice among executors** (`choose`, `homeOf`, `waitsHere`, the recall, who is let go on),
   called from JavaScript as the run queue is. First it is parted in two in JavaScript, what is decided
   and what is done, the same to the letter; that is the reference.
2. **Waits whole**: `Sleep` and a wait for one object, their time and their wake (`trap_waits`), the
   answer and the stack put into the saved block.
3. **The loop on the process's own thread.** Before it, of the translator's: the word for the event loop, the
   section left from wasm, two blocks of code, the run partly in its file.
4. **The loop on the others**: each takes its next itself. By the same rules, asked for one executor.

**The gate of all**: seeded random schedules, the old order against the new, the same decision at every
step and the same words after it: 1 to 4 executors, masks, priorities, starvation, waits that run out,
a thread suspended, ended or called back; 32 and 64 bits. Of the fourth, where two choose at once, the
schedule says who comes first, and real threads race for the lock beside it.

## Whose files

- Kernel: `kernel/internal/sched-rust/*`, `threads.js`, `scheduling.js`, `sync.js`, `wait-rows.js`.
- Translator: `emit-rust/run_slice.rs` and the loop beside it, `cork-host.js`, `executor.worker.js`.
- A change of a struct both read is one commit with both sides' tests.

## Open

- **A call that runs the program's code and waits in it** (a window's procedure, a callback) is no bound:
  the program's code is run from the kernel's turn alone, never from within a call's JavaScript, so such a
  thread waits as any other (read by the kernel's side). `run()` of `cork-host.js`, which runs slices by
  itself, is for a bare machine.
- **The wasm stack.** A call from within a region keeps the region, `run_slice` and the loop on the stack till
  it is answered, as a region alone is now. A thread that is to wait leaves the region first, with its
  registers in the block: no thread's frames stay below another's.
- **`run_slice` on another executor** is the same module over the same words and is opened by the same
  `openSlices`; its gates run it on the process's own thread alone. That it is right beside a second
  executor's stores into code is to be held by a gate before the fourth part.
- **A sleep with the slices open** is never: a section held asleep keeps frames from every other executor.
- **Code that does not pay for itself.** Of the process's own executor in Doom 3's demo (c5751bbb35, 90 s,
  one run, a count of every block in another) the regions run less than 100 times a second hold 49 % of the
  live wasm and do 1.4 % of its work. They are written as the hot ones are, 20.6 and 20.5 bytes of wasm for a
  byte of the program's. Without callees formed in, the wasm for a byte of distinct code is 22 % less, with
  regions of 32 blocks at most 15 %, both together 18 %. To be tried: a start is made into code for what it
  costs to interpret against what its code takes, both ways of the rule in `decayHot`.
