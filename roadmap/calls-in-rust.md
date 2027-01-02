# A call an executor answers by itself, in Rust

Status: agreed between the calls' side and the scheduler's, 2027-01-01. In the product since 2027-01-02: the
table with three rows, `SetEvent`, `ReleaseSemaphore` and `ReleaseMutex` of an object somebody waits for
(`kernel/internal/sched-rust/calls.rs`). The sleep and the call from a region are not written.

**What for.** A call of a program's on another executor than the process's stands until the process's
thread answers. Call of Duty 4, 125 s, two runs of the stand (dfaa4e869d): some 95,000 such calls took the
second executor 16.8 and 17.5 s, that is 180 us each, where the answer itself takes a few.

| Call | Times | Seconds | What it is |
| --- | --- | --- | --- |
| `PeekMessageA` | 16,845 and 17,685 | 6.0 and 6.7, of it one stop of 1.1 to 1.4 at a level's load | nearly always an empty queue: the guest's own code answers that since 2027-01-02, by default (A386) |
| `WaitForSingleObject` | 33,679 and 32,196 | 4.3 | nearly all have to sleep: 115,527 of 116,365 in an earlier run on one executor |
| `UpdateTexture` | 1,813 and 2,145 | 1.1 and 1.2 | Direct3D's |
| the rest | some 43,000 | some 5 | **not told yet**: the list is asked of the stand |

Nobody has measured what of it a game's frame would get back.

## The table

One a process, in the run's memory, a row a trap by its number. **Written** by the process's thread as it
binds the export, its function last; **read** by every executor; a row once written does not change.

| In a row | |
| --- | --- |
| what it does | a number the module chooses the function by; its place in the thread's one table of functions ([wasm-to-wasm.md](wasm-to-wasm.md)) once cork calls it |
| how many arguments | so that one reader serves both widths; the bytes a 32-bit call pops are the trap's stub's to pop till then |
| takes a lock | it is not called by an executor that holds another: no row does yet |

```rust
unsafe extern "C" fn answers(table: u32, call: u32) -> i32;
```

`call` is a place of the executor's own: the place of its thread; the trap; the answer, two words; the
arguments, two words each whatever the width. The TEB joins it with the first row that fails a call. What it says:

- **0**: not mine, and nothing was touched. The process is asked, as now.
- **1**: answered. The answer is in the record, and the last error in the TEB, which no other thread writes.
- **2**: the thread sleeps. The function writes no answer: who wakes the thread writes it in the thread's row,
  and the executor moves it into the record.

`trap_waits` of the slice's contract is a row of this table, and there is no second one.

**Who calls it.** First `executor.worker.js`, where a `SetEvent` is posted today: one function of
JavaScript between, and no wait. Later cork from the region itself; the table and the functions stay.
The process's own thread answers as now, and may ask the same functions.

## Rules

- **Only what any thread may touch.** A function reads and writes words that have a rule for it already, as an
  event's has its HOST bit and its exchange. State that one thread keeps moves first: into words, under
  Cellar's owned lock. No lock is held over a sleep, a ring or a call up.
- **Order.** An executor's own `SetEvent` may still be posted and not done. While the word of posted calls
  stands (`POSTED_AT`), a function says 0 of an object the host keeps.
- **The process reads once.** What a row may change on an executor - who owns a mutex - may change between any
  two looks of the process's thread: it is read once and handed on. Who waits is queued first, and what is
  posted is done by the same thread after that, so no wake is lost. `posted-steps.test.js` gives the object
  at every step of the process and from a thread of its own; a new row takes its cases there.
- **Pointers.** A guest's address becomes a place by one piece of code for all of them. A page that is away,
  closed or held is 0, before anything is written.
- **Both widths** from one source: an argument and an answer are read as two words, and a handle by its low
  one, as Windows does.
- **The report** counts by call how many were answered here and how many said 0, and why.

## Sleeping on the executor

The scheduler's, as the first piece of its second part: one object or a time, and nobody ready to run. It
wants four things.

1. **Who queues the thread.** The object's queue is written by the process's thread alone today: a short lock
   over the queue and the threads' rows.
2. **Who wakes it.** A mark in its row, "asleep on executor N": it runs at once where it is, and N's bell is rung.
3. **Who ends it by its time.** The executor: it sleeps no longer than that, and settles with one exchange who
   came first, the time or the one that woke it.
4. **When it is given up.** A thread is ready and has no executor, or the sleeper is stopped, ended or handed an
   APC: it is rung, takes itself off the queue and says 0.

What to expect: waits are 21 % of the second executor's idle time in Call of Duty 4 and 2 to 5 % in Crysis,
and one that ran out costs 42 to 58 us today (the scheduler's measurements, in node).

## Order

1. `PeekMessage`: done, in the guest's own code.
2. The table, by three calls whose answer is known before whom they wake: done. *Gate:* `posted-words.test.js`,
   3,000 seeded programs of three threads whose calls are the guest's, the table's or the host's, played
   again with the host alone; `posted-wakes.itest.js`, programs on two executors. It found one loss as it was
   written: a mutex given up hands on an event waited for with it, so that word is out of date too.
3. The sleep, by the scheduler, in the same table.
4. Cork calls the table from the region.
