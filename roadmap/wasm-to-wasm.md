# How our wasm modules call one another

**Status: the contract, 2027-01-01.** The order, the one table, the call back and the trap below were
tried in small modules of Rust (see [What was measured](#what-was-measured)); no module of ours is
joined this way yet but cork's helpers, which every region imports.

Cellar, cork, the kernel and the graphics each become Rust over one memory. This page is how they
reach each other with no JavaScript between, and what each owes the rest.

## In one thread

**Below and above.** Cellar is under all, then the kernel (heap, scheduler), then cork and the
graphics. A module imports functions only of those below it. JavaScript makes the instances in that
order, each given the exports of the ones before it as its imports: `low.exports` is the import
module `low` of the next. The engine then calls straight from one to the other.

**Back up, by the table.** What is below never imports what is above: it is told whom to call. All the
modules of a thread share **one table of functions**. Each is built position-independent and given its
own range of it (`__table_base`), so the address of a Rust function is its place in that table, and
is good in any module:

```rust
// Above, in the graphics:                  // Below, in Cellar:
on_record(told, self_word);                  let f: unsafe extern "C" fn(u32, u32) = ...;
unsafe extern "C" fn told(whose: u32, ..)    f(whose, record);
```

The second argument is a word of the caller's own, given back to it: there are no closures. Place 0
of the table is never given out, for Rust's `Option<fn>` holds nothing by it. Cork's table of regions
stays apart: it is large, and is filled and emptied as the program runs.

**What may cross.** `i32`, `f32` and `f64`, and places in memory told as the number of their 32-bit
word, which is one form for either width. An `i64` never where JavaScript could be the caller: there it
is a `BigInt`, made anew each time. No slices, strings or structures: a place and a length.

## A crate or a module

| Linked inside each module that uses it (a crate) | One module a thread, called |
| --- | --- |
| small, hot, all its state in shared words: room (`buddy`), a ring's record, a doorbell, a lock, a table's `get`, copies and clears | what has state of the thread's own, or is large: the frames' choice of what leaves, the keeper, the translator, a graphics API |

A crate has no statics, no stack of its own and no allocation, so two modules with a copy each are two
callers of the same words, as two threads are. Its price is its bytes again in each module: `buddy` is
under 8 KB whole, and a linker leaves out what is not called. Both sides must be of one version,
as two threads must: the layout words say so, and a wrong one is refused as it is opened.

## Between threads

- **A record in a ring of Cellar's, and its doorbell.** The writer writes, moves the count and rings:
  `memory.atomic.notify`, from wasm, with no JavaScript. It wakes a thread asleep in wasm
  (`memory.atomic.wait32`), one asleep in `Atomics.wait` and one waiting in `Atomics.waitAsync` alike.
- **A thread that may sleep** (an executor, a graphics worker that has nothing to do for its event
  loop) waits in wasm, a slice at a time: what the thread serves while it waits - its link, a close,
  a thread said gone - is asked between the slices.
- **JavaScript keeps the threads with an event loop:** the page's own, which may not sleep, and any
  worker while it waits for OPFS, WebGPU or a message. There JavaScript waits (`Atomics.waitAsync`)
  and calls in once: "take what has come". It does not carry the records.

### The word a thread sleeps on

Agreed between what sleeps (Cellar's bell) and what decides who runs (the kernel's scheduler):

1. A host's thread sleeps on one word, the count of its own doorbell. No word of a kernel object is
   slept on: those are data. To wake a thread is to write what it will find, then to ring. Another
   bell that is a reason to wake rings this one too, so no thread waits on two.
2. Who sleeps takes the count first, looks at the data then, and sleeps on that count: a ring
   between the look and the sleep moves it, and the sleep does not begin.
3. No lock is held over a sleep or a ring. A trap, or a thread's end, lets go of none.
4. The scheduler's state is one, in words, and who holds its lock writes it
   ([executor-loop.md](executor-loop.md)); the lock is held for a choice, never over a slice, a sleep or
   a ring. Till every executor chooses for itself the engine's thread alone does: another that wakes a
   thread leaves its ask in a record of its own and rings.
5. Asleep in wasm only in a worker, and only with nothing due from the browser: no call that waits
   for the host, no fetch, nothing posted to the thread. JavaScript asks that before it goes in.
   On a page's own thread such a sleep is a trap.
6. What crosses a link rings, so it ends the sleep at once. A sleep has an end, 50 ms or the next
   deadline, for what does not ring: timers, messages posted past the link.
7. A deadline is in nanoseconds from now, below zero for none. A wake is no reason: the data are
   looked at again after each.

## Memory

- **One memory,** the run's, imported by every module, shared. `d3d9.wasm` still has one of its own,
  not shared, and must leave it before anything can call it over a place in memory.
- **An instance is a thread's.** Each (thread, module) has a place of its own for the module's
  statics and its stack, from `run.place(bytes, { name })`, given by whoever makes the instance, as
  the emitter and the OpenGL core are now. Statics of zeros are not in the bytes of a module: the place is
  cleared first. It is given back when the thread ends.
- **Stacks are not shared.** Each module has its own pointer (`__stack_pointer`). A call between modules
  uses the callee's. Nothing guards a stack's end: a module's stack lies so that one too deep runs
  into its own statics, never into another's place.
- **State that outlives a call** lies in the run's memory, told by its word; what threads share is
  never a static.
- **32 and 64 bits:** each module is built twice from one source, and a run has modules of one width.

## When it goes wrong

- **A refusal is an answer:** a number below zero, which the caller looks at. JavaScript puts it in
  words where it is told to a person. Nothing in Rust makes text.
- **A trap is a fault of ours.** It ends every wasm call down to the JavaScript that made the first
  one, through every module; wasm cannot catch it. So what those calls held stays held: in the trial
  the lock stayed taken, and the stack's pointer 272 bytes lower than before the call.
- **So JavaScript's entries are few and each is the one place that catches.** It puts the stack
  pointers back to what they were, has Cellar mend what this thread held (the repair of a thread
  that is gone: its locks broken, its half-made changes undone), and ends the run with the report. It
  does not go on: unlike an exception of JavaScript's, a trap ran no `finally`.
- **A lock is never held over a call up.** What is below gives back its locks before it calls what was
  given to it, or a trap there, or a call back in, finds the lock its own.

## The slice: what the scheduler's loop calls of cork

Agreed 2027-01-01, no code yet. The loop is the kernel's, all that happens within a slice is cork's.

```rust
unsafe extern "C" fn run_slice(head: u32, thread: u32, asked: i32, out: u32) -> i32;
```

- `out` is the word of a place for the answer, and the caller's: a call into the host is made from
  within a slice and may run the guest's code, another slice in the first, so one place an executor
  would be written over. In it: the instructions run (`i32`), the work past them, as of a long copy
  (`i32`, wrapping), where it stands (`u64`, two words), and a word and an address that say more of
  the reason.
- **It answers why it ended:** 0, its length is run; 1, its thread waits or gave its turn; 2,
  JavaScript is needed first, the word saying for which: a call into the host, or cork's own asks,
  which are others; 3, its thread ended; 4, it was told to stop; 5, a page of its memory is on its
  way: the same thread goes on once it is there, and has given no turn; 6, `hlt`: the slice ends and
  not the thread. Below zero is a fault: the word has its vector, and then the address and whether
  it was read or written.
- **Told to stop** is a word in memory, which the regions read at their back edges, as now. Who looks
  at it between slices where there are several executors is not settled.

## A wait: what cork calls of the scheduler

Agreed 2027-01-01, no code yet on either side, and put off the same day: it is taken where one
executor runs the process, and games have a second one open nearly always (Crysis in 98 % of its
turns, Call of Duty 4 in 89, the stand's reports). The choice among several executors goes to Rust
before it, and then any of them may ask it. A loop over slices that end by their
length is not built ([scheduler-in-rust.md](scheduler-in-rust.md)).

```rust
unsafe extern "C" fn trap_waits(head: u32, thread: u32, trap: u32, regs: u32, call: u32) -> i32;
```

- **Cork's import for a trap** looks at a table of the kernel's: a trap's number, what it is
  (`WaitForSingleObject`, `Sleep`) and how many bytes its 32-bit call pops. One that is there is
  asked of `trap_waits`, the registers and the instruction pointer written in the block `regs`;
  `call` has its first two arguments, where it returns to and its stack after that, as the scheduler
  reads no memory of the program's.
- **0**: not the scheduler's, and nothing was touched: JavaScript is called as now. So it is for a
  wait an APC may end, one for several objects, an object with no word, and under a debugger.
- **1**: the thread sleeps. The region leaves and `run_slice` answers 1. The scheduler takes the
  next, `switch_to(from, to)`, and asks for its slice. An object that is free never comes here: the
  guest's own code took it.
- **Who wakes** has its instruction pointer, stack and answer written into its saved block before it
  is switched to, whole at 64 bits. `hlt`'s flag is not among them: this way has none.
- **With nobody ready** the loop ends, and the slices are closed (`closeSlices`) before JavaScript
  sleeps: a section of the frames held asleep keeps them from every other executor.
- `openSlices` may refuse: a run partly in its file whose code reads its stack untested. The way of
  now is taken there.

## What was measured

2027-01-01, a 4-core VM, Chrome 158 and WebKitGTK 2.52.6: two modules of Rust over one shared memory of
32-bit addresses. The function called reads a word, changes it and writes it. ns a call, the median of 9
times 3 million; two runs of each browser agreed within 0.3, but by the table in Chrome once (4.1 and 5.0)
and through JavaScript (WebKit's 11.3 and 12.5).

| The call goes | Chrome | WebKit |
| --- | --- | --- |
| nowhere: a crate, in place | 2.1 | 0.7 |
| to a function of the same module | 2.0 | 1.8 |
| to another module, by import | 3.4 | 2.8 |
| to another module, by the table | 4.1 | 3.4 |
| to another module, through a function of JavaScript | 11.0 | 12.5 |
| to a module, from JavaScript | 3.0 | 2.1-2.5 |

A turn there and back between two threads, each asleep until the other rings: 32-33 us in both, whether
they wait and ring in wasm or in JavaScript. In both, a page's own thread may not wait in wasm: it traps
(WebKit calls it a memory access out of bounds). `buddy`, a place and a give: 156 ns from JavaScript to
JavaScript and to wasm alike, 145 with the crate linked into the module that calls (node 24.22).

Not measured: Safari on a Mac and an iPhone, calls before the engine's last tier has the code, and
memory64.

What follows from it:

- A module between costs about 1 ns, JavaScript between about 8 to 10: a hundred thousand calls a second
  are 1 ms of it. **It is not for the nanoseconds that JavaScript goes from between, but for what it
  makes there**, and for its own code and tables.
- So what is linked in and what is called is chosen by state and by size, not by speed.
- Waiting in wasm makes no hand-off faster. It is taken where the thread is in wasm already, so as not to
  come out for it.

## Order

1. A ring's record and its doorbell in Cellar's crate, held to the JavaScript (Cellar).
2. One table a thread and the ranges of it given out where the instances are made; the emitter and
   the OpenGL core take theirs from it. Nothing calls through it yet.
3. The graphics' Rust links the crate and reads its ring itself; `d3d9.wasm` moves into the run's memory.
4. The kernel's scheduler ([scheduler-in-rust.md](scheduler-in-rust.md)) is called by cork's loop,
   and calls Cellar.
