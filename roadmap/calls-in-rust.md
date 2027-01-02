# A call an executor answers by itself, in Rust

Status: agreed between the calls' side and the scheduler's, 2027-01-01. In the product since 2027-01-02: the
table with three rows, `SetEvent`, `ReleaseSemaphore` and `ReleaseMutex` of an object somebody waits for
(`kernel/internal/sched-rust/calls.rs`). Since the same day a fourth,
`WaitForSingleObject`, which its executor sleeps through (below). The call from a region is not written.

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

In the product since 2027-01-02, a row of the table that says 2 (`sched-rust/sleeps.rs`): `WaitForSingleObject`
of an event or a semaphore, and `WaitForMultipleObjects` of up to five of them, for one or for all. Their Ex forms too:
an alertable one is over once the word that counts the calls queued to threads is not 0, whoever they are for,
and the process is asked. The executor looks at it after its thread is in the queue; who queues a call writes the
word first and then wakes the sleeper.

1. **Who queues the thread.** The executor, under the lock on the queues, the threads' rows and the list of the
   words the host keeps (`lock.rs`). An object is slept on once somebody waited for it by the process's doing:
   from then on it keeps its place while it has its word.
2. **Who wakes it.** The process's thread, which hands out as to anyone: a row that sleeps is not put to run anew,
   its executor is rung.
3. **Who ends it by its time.** The executor, at the millisecond of the guest's clock the process would.
4. **When it is given up.** Somebody waits for an executor, the thread is stopped or ended, or 20 ms went by:
   it leaves the queue, and the process is asked for what is left of the time.

`Sleep` and `SleepEx` are rows too, for nothing but their time. Time passed with nothing run: the thread's next
look at a clock is a new one (`timePassed`), or its program would find its sleep shorter than it asked.

A wait is asked of the process where something posted and not done yet changes what it waits for: done with the
thread in the queue already, a signal made before would go to it, or past one that waits for two together. Why each
wait was asked is counted (`waitsAsked` of the cpu's report). With more threads at work than executors nearly
all are asked as `others wait`, and rightly: in a program of a pair handing a turn to and fro beside one or three
more threads, two executors, node, a ready thread without an executor was there at 97 % of some 9,000 such
and more. What would spare the asking is an executor that takes the next thread itself (executor-loop.md).

An executor never changes what an object is: a word the host keeps and that can be taken is the process's to
answer. A call that does change one, as a mutex let go is, may do so between the process's look at it and its
thread's joining the queue, so the rule is one for every object: who waits joins the queue and then looks again
(`wait_missed`), who lets go writes the word and then looks at the queue. *Gate:* `kernel/let-go-meanwhile.test.js`.

*Gates:* `kernel/sleeps.itest.js`, 1, 2 and 4 workers beside the process's own waits; `sleeps-elsewhere.itest.js`,
whole programs, both ways. *In node*, a turn handed to and fro 400 times: the process asked 34 and 16 times (32 and
64 bits) where it was 403 and 368. Not measured in a game. A program's clock left behind by its start
is brought up, never past the machine's, where the process finds everybody idle; one asleep by itself waits as
long as the machine's clock says, so such a start is not made up for: 0.6 s once in that program.

**Left as it is.** A signal posted wakes a thread of a higher priority after the caller went on. Of two bound to
one processor of two, the woken had run by the setter's next instruction in 0 of 24 runs (32 and 64 bits, node,
2027-01-02), where on Windows it has. A call that looks at who waits, and asks the process where that one ranks
above, would cure it at some tens of microseconds each such call; not taken, as no program was seen to need it.

## Order

1. `PeekMessage`: done, in the guest's own code.
2. The table, by three calls whose answer is known before whom they wake: done. *Gate:* `posted-words.test.js`,
   3,000 seeded programs of three threads whose calls are the guest's, the table's or the host's, played
   again with the host alone; `posted-wakes.itest.js`, programs on two executors. It found one loss as it was
   written: a mutex given up hands on an event waited for with it, so that word is out of date too.
3. The sleep, by the scheduler: done for one object and for a few.
4. Cork calls the table from the region.
