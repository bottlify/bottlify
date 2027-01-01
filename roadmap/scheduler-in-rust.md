# The scheduler and the waits in Rust

Status: begun 2027-01-01. In the product: the run queue, the choice of who runs, a slice's length
and its account, and the deadlines of its threads' waits and timers
(`kernel/internal/sched-rust/lib.rs`, taken by `scheduling.js` and `rust-deadlines.js`; Win32's own
timers keep `system/deadlines.js`). The JavaScript of the first four is in the tests as the
reference (`*.reference.fixture.js`): whole schedulers over random programs are held to it, in a
memory of either width. A sleep costs 3 % more with them (31.7 and 30.8 us, four pairs, node 24.24,
a 4-core VM), and no more with the deadlines: each is a call from JavaScript yet, which the third
part ends.

The waits are there too: who waits for what, who is handed it and in what order (`waits.rs`, by
`wait-rows.js`), and the calls other executors leave to be done (`posts.rs`), over the words the
guest reads. `sync.js` says what an object is, answers what needs no wait, and wakes. **Owed**: a
wait by itself is dearer so, each of its steps a call from JavaScript: one wait and its wake 46 ->
263 ns, any of three 173 -> 636, four waiters of a semaphore 319 -> 1358 (node 24.24, medians of
seven, other work beside). Which objects' words the host has is told by the
words themselves and a list beside them (`owned.rs`), a mutex's owner and count too, but where
the word has no room for them. What pays the debt is a wait made in Rust whole, its thread changed for the
next with no JavaScript between. A loop over slices that end by their length would not, as
these end by a wait; it is not built. Games have many such slices (Call of Duty 4: 275 thousand
asks for an end by the budget in 304 thousand turns), and either would save under 1 % of the time by
an estimate of 750 turns and 300 to 400 waits a second: what is to be had is garbage and delay.

The order of the parts is the owner's: the turn (with the need of executors, not begun), then waits
and wakes, then the loop that calls cork from wasm ([wasm-to-wasm.md](wasm-to-wasm.md)). What is
measured is what the compiled code of the whole kernel holds in Safari: 2.0 to 2.6 MB of FTL's
records before the queue and the choice moved and 2.05 to 2.63 after (Doom 3's demo, WebKitGTK
2.52.6, 200 s, two runs each): what moved whole was lighter, and `account` and `runHere` stayed the
heaviest. Their sums for the report are in Rust since, and both are in parts. The numbers below are
of 2026-12-31 (node 24.24, one executor, a 4-core VM) unless marked as an estimate.

## Why

For the compiled code of its large functions, which Safari past 1.5 GB throws away and makes again
every half minute, and not for a share of the frame: `threads.js` is 1.4 % of the engine's thread in
Doom 3 on one executor and 0.7 % on two. And for two things more.

- What a sleep or a wake costs, 17.5 to 19.4 us, has no one large part (shares of a profile): the
  scheduler 4.5, the wait and its event 2, guest memory from the host 2.5, out of the guest and
  back 6, clocks 1, the loop 1, the rest 3. The first three, 9 us, would go to Rust. An estimate,
  not measured: 19 -> 10 to 12.
- JavaScript is left with the glue that decides nothing.

It does not make a game faster: Call of Duty 4's 115 000 sleeps in 150 s at 7 to 9 us are 1 s of
the 150 (an estimate), most of it in a thread that waits anyway.

## What lies in words

One thread writes them, the process's own, unless said otherwise.

- A thread's row, as now (`slot-rows.js`), and with it: its place in the queue, its places in the
  lists, one word of flags for some 15 fields of the object, the number of its wait.
- A head: the queue's ends, how many are ready, the two that had most by priority, the count of
  answers (A311).
- A heap of deadlines.
- The queue of an object's waiters. A thread may wait for 64 objects at once: it has a link for
  each, in the queue of its object, and an object a place only while somebody waits.
- The words of events, mutexes, semaphores and handles as they are: the guest writes them too.

The executors' words and Cellar are not touched.

## What stays in JavaScript

The sleep of the browser's thread and its wake; calls that wait for a file, the network or the
graphics, which say only that a thread is answered; the entry into guest code; timers whose handler
is JavaScript (sound, windows); which executor a thread is given; the report.

The border is three calls: `block(thread, objects, deadline)`, `wake(object or thread)` and
`next(time)`, which gives a thread, how long it runs and whether JavaScript is asked first. A module
of its own, built as the heap and inflate are (`build-rust-bytes.mjs`).

## Steps

1. All of the above in rows, in JavaScript still: it becomes the reference. It gives nothing alone.
2. `next` in Rust.
3. `block` and `wake` in Rust, with waits for many objects.
4. The old way goes.

## Gates

Random programs of threads down both ways: the same threads for the same time, the same rows after
every step; waits for any and for all, an abandoned mutex, a suspended thread, an APC, a deadline
inside a slice, starvation, the order of answers; 1, 2 and 4 executors; both widths. It is left
only where a game is seen to run slower for it.

The risk is a game that hangs, not one that is slow. `threads.js`, `sync.js` and `run-queue.js` are
6 777 lines with their comments; how many of them decide was not counted.
