# How the graphics thread sleeps

**Status: a plan and a measurement, 2027-01-01.** Nothing of it is built. One bell for the thread is a
branch of its own, later. Sleep in wasm comes with a graphics loop in Rust, not before.

The graphics thread waits on its event loop with `Atomics.waitAsync`, which makes a promise at each
sleep. A sleep in wasm would make nothing. It keeps to
[the word a thread sleeps on](wasm-to-wasm.md#the-word-a-thread-sleeps-on).

## What it listens to

Each has a bell of its own today:

- the ring of calls of every root (`placeRings`, read by `serve` in `layers/graphics/remote/ring.js`);
- the run's link, on the bell Cellar gives every thread of a run;
- the link of every other process (`client` in `remote/worker.js`);
- a frame said shown (`remote/shown.js`), while one is on its way;
- the page's going (`system/leaving.js`).

The browser rings none of them: the GPU's answers, a canvas shown, timers, messages, a GPU lost.

## One bell

Cellar needs no change. A ring takes another's bell (`bell`), a link too (`bellA`), and each is opened
by its place. Who places a root's rings is told where the graphics thread's bell lies. One loop then
takes the count, gives each source a step, and sleeps on that count where none had anything.

## Asleep in wasm only with nothing owed

`webgpu/internal/device-answers.js` counts most of what the GPU owes. What by reading goes past it
has to be counted there too: `gputime.js`, `remote/screen-watch.js`, `ready-pipelines.js` and the
uploads' error scopes. Two debts are added: a picture put on a canvas and not shown yet, and a timer.
A lost GPU is waited for always, so it is no debt, and is heard of at the end of a sleep, 50 ms at most.
With any debt, or any doubt, the sleep is today's.

By the browsers' sources, not tried: `submit` leaves the thread at once in Chrome and in WebKit.
Chrome sends `onSubmittedWorkDone` and `writeBuffer` only once the thread's microtasks run. A canvas
is shown at an update of the rendering, which needs the thread back on its event loop: one asleep in
wasm before that shows no picture.

## What was measured

Doom 3 (`demo_mars_city2`) in WebKitGTK on Linux, some 20 frames a second, the last 80 s of play. About 100
sleeps a second: 70 to 77 on the ring of calls, 21 to 23 for a frame shown, 5 or 6 on the link. At some 150
bytes a sleep, a figure for Chrome taken from Cellar's source and not measured here, that is about
0.9 MB a minute.

- **One bell** saves at most the sleeps that are not the ring's: a quarter, 0.2 MB a minute.
- **Sleep in wasm** could take the ring's sleeps that begin with nothing owed:

| The GPU answers after | Of the ring's sleeps |
| --- | --- |
| 2 ms | 67 to 69 % |
| 5 ms | 62 to 64 % |
| 10 ms | 55 or 56 % |
| 20 ms | 37 to 44 % |

These shares are too high. The GPU there is a stand-in that answers at once, and the delay was put in
by arithmetic. Only `mapAsync` was counted as a debt, neither the canvas nor `onSubmittedWorkDone`.
Chrome and a Mac were not measured.

## Why not now

A bell that is lost is a picture that stands still, and the garbage saved is small. In a loop in Rust
the sleep has another use: the thread need not come back to JavaScript between two batches.

Whoever builds it begins with its gate: random programs with every source ringing, and one bell left
out on purpose, which the gate must find.
