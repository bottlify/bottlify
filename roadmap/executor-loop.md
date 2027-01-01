# An executor's loop, whole in Rust

Status: plan, no code. 2027-01-01. For the kernel and the translator together; agreed by neither yet.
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

## What still goes to JavaScript

Each is an exit with a name, counted in the report: a call that is not one of these waits; a fault; a
frame's bytes on their way; a turn of the event loop, by which translations land; a timer whose handler
is JavaScript (sound, windows); a routine queued to a thread (APC); a debugger; a thread's first slice
and its end. With nobody ready the slices are closed and the thread sleeps by its bell.

There is no second way in JavaScript. What is not written yet stops the program and says its name, and
`cpu.loop: 'rust'` stays off until the list of those is empty; then the old way goes in one change.

## Parts, each with its gate

1. **The choice among executors** (`choose`, `homeOf`, `waitsHere`, the recall, who is let go on),
   called from JavaScript as the run queue is. First it is parted in two in JavaScript, what is decided
   and what is done, the same to the letter; that is the reference.
2. **Waits whole**: `Sleep` and a wait for one object, their time and their wake (`trap_waits`), the
   answer and the stack put into the saved block.
3. **The loop on the process's own thread.**
4. **The loop on the others**: each takes its next itself. By the same rules, asked for one executor.

**The gate of all**: seeded random schedules, the old order against the new, the same decision at every
step and the same words after it: 1 to 4 executors, masks, priorities, starvation, waits that run out,
a thread suspended, ended or called back; 32 and 64 bits. Of the fourth, where two choose at once, the
schedule says who comes first, and real threads race for the lock beside it.

## Whose files

- Kernel: `kernel/internal/sched-rust/*`, `threads.js`, `scheduling.js`, `sync.js`, `wait-rows.js`.
- Translator: `emit-rust/run_slice.rs` and the loop beside it, `cork-host.js`, `executor.worker.js`.
- A change of a struct both read is one commit with both sides' tests.

## Open, for the translator

- What of a change of threads is not in the saved block: the thread block's base, the stack's window,
  debug registers, what `watchStack` looks at.
- One module or two: a call between modules is 3 ns, so it is who builds it that decides.
- Whether an executor may take a thread whose code it never ran without JavaScript being asked.
