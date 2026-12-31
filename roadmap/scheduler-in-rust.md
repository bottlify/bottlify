# The scheduler and the waits in Rust

Status: plan, no code. 2026-12-31. The numbers are measured on that day (node 24.24, one executor, a
4-core VM) unless marked as an estimate. It waits for the graphics and the translator, and is
begun only by one who means to go as far as step 3.

## Why

Not for garbage, and not for a share of the frame: `threads.js` is 1.4 % of the engine's thread in
Doom 3 on one executor and 0.7 % on two. For two things.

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
- The queue of an object's waiters, a list in JavaScript now. The hardest place: a thread may wait
  for 64 objects at once, so it takes records of a thread and an object from one store, linked
  both ways.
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
inside a slice, starvation, the order of answers; 1, 2 and 4 executors; both widths. Dropped if a
sleep is not under 13 us: what is left is then the way out of the guest, the translator's.

The risk is a game that hangs, not one that is slow. `threads.js`, `sync.js` and `run-queue.js` are
6 777 lines with their comments; how many of them decide was not counted.
