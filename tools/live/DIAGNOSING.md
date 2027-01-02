# Diagnosing a slow or broken run

The order to look in, for an agent handed "it is slow", "it flickers", "it stops". Every step
names the instrument in this folder that answers it ([README](README.md) has the full list). The
rule behind all of it: **a hypothesis is a measurement away from a fact; take the measurement
before building on it.** One decisive experiment beats an hour of argument, and a fix built on an
unmeasured cause is a second bug.

## 1. Know what you are reading

- **Which process answers.** `app.diagnostics()` is the first process of the run, and what its layers count; `app.debug.tables()` has the rest too, what is found by walking the regions, the textures and the handles, for some tens of milliseconds of the program's thread. A launcher that
  started a child (a setup's game, a benchmark's test runner) has the work in the child:
  `app.debug.processes()` lists them, beside ones included, `app.debug.diagnosticsOf(id)` reads one, `app.debug.readOf(id, address, length)` its memory, a process in a worker of its own (concurrency 2, the launcher's default) included. `app.debug.accounts()` (and
  `report().processes`) has what every process made its processor do, those that ended too, and the sum. Numbers from the
  wrong process look plausible and say nothing.
- **Which build is loaded.** A minified build names functions `a`, `Ze`; build readable for a
  profile (`BOTTLIFY_READABLE=1 BOTTLIFY_DIAGNOSTICS=1 npm run build`). `npm run
  test:integration` rebuilds the dist as production, so rebuild readable after it.
- **A window, not a total.** A run's totals mix its menus and loads into the scene. Read the
  difference of two readings over the scene itself (`live.mjs phases`, `live.mjs diff`),
  and compare scenes that are the same scene.

## 2. Who works and who waits

Profile every thread at once, not only the one you suspect: `live.mjs profile <seconds>`
samples every worker over one window and prints a line each (busy, guest code, host calls out
of it, waiting, collection), executors named by index with the threads placed there. A guest
thread is often placed on an executor, and each of its host calls crosses back to its process:
the executor waiting for answers and the process busy answering are one cost seen from two
sides. A slow frame is one thread working and the others waiting for it; find which. No
restart with fewer cores is needed to see it.

What froze is in the report after the run: `slowFrames` of the `log` layer's metrics has the 16
longest frames, each with the second it began at, the program's share, and what was waited for:
`main waited: event "#48" x1 ended by thread-3 261ms` is the thread that shows the frames, and
`executors waited on` and `executors asleep in` are the calls of every thread on another executor.
`code of the last run without room: 40 regions` is code the program came to that was on the list of
its last run and not translated for it, as `knownHeld` had no room.
What they do not add up to is work, the program's or ours.

`live.mjs modules` says of each executor how many wasm modules were made and let go by the half
minute, and which regions it is in with the nanoseconds an instruction of each: one several times
slower than the rest is code the engine has not compiled.

`live.mjs phases` gives each process over a window: the frames shown, each executor's time in
slices, waiting for answers and idle, each thread's time and where it was placed, and the
engine thread's phases:

| phase | means | usually the cure |
| --- | --- | --- |
| `guest` | translated program code ran | the translator (blocks, regions, caching) |
| `trap` | a host function answered a guest call | the call is hot: write it as guest code (`@guestCode`), or count it in guest memory as AddRef/Release do |
| `idle-host` | the thread parked on a host call that answers later (a promise, `host.callGuest`) | each park costs a scheduler turn; a call made thousands of times a frame drives its guest steps in place (`host.drive`) instead of awaiting them |
| `yield` / `idle-message-wait` | the program itself waited | look at what it waits for, not at speed |

A frame rate that is well and a run that still hitches is another question: which work each long
frame held. `tools/read/long-frames.mjs` answers it by name, frame by frame and slice by slice. A
slice of many milliseconds and few instructions is often V8 compiling wasm functions as they are
first called: `tools/read/first-calls.mjs` says which, from the browser's own trace.

A frame that stands is often one call of the program's: the report's "calls of 8 ms or more once it
played" names each with its second and what held it - the engine at work on it, an answer that came
later (a file, the network), or the engine at something else. In a run that stands it is
`app.debug.figures('longCalls')`.

The host calls under the phases name the function. Count them per frame: thousands of crossings a
frame for one method is the defect, whatever each one costs.

### The figures by name

`app.debug.figures('NAME,NAME...')` answers any part of the layers' diagnostics as JSON, of every
process standing, at every place it is found, and what the run keeps (`run`); a name found nowhere
is in `missing`, and no name at all lists the names. A process that does not answer in five
seconds says so (`failed`), and one in a worker of its own has its counters read from the run's
memory instead (`from: 'counters'`): nothing nested, no text, and most as the last frame shown
left them. In a `game.mjs --control PORT` run it is
`/eval?js=window.__bottlify__.debug('figures','sharedTime,runCache')`. Each is a total since the
start: take two and subtract. The ones that answered most:

| name | answers |
| --- | --- |
| `parallel` | how much of its slices' time a process ran with 0, 1, 2, 3 or more other threads ready to compute (`ms`), and the most of any five seconds together (`most`): what an executor more could take off it; the report's "two threads ready to compute at once" |
| `executorNeed` | when an executor was opened by need or let go, and by what share of the window (`changes`), how many came back within a minute (`soonAgain`: more than 0 says the rule swings), and the threads that ran whole windows with no call into the host (`spun`): a spinner can have one opened for nothing |
| `sharedTime` | with several executors, where the process's own thread went: its slices (`hereMs`), answering the others (`answerMs`), waiting with nothing to run (`waitMs`), between turns (`betweenMs`); and of the others' slices the time held (`heldMs`) and the gaps to their next (`gapMs`); threads begun on another executor than their last slice (`moved`, `movedAlone` where nobody else could run), and slices begun on another executor than the one before with nothing beside them (`handed`, nobody running for `handedMs` in all): many of these are executors that take turns |
| `spent` | the same from each executor's side: its slices, its traps and faults, and what waiting for their answers took |
| `runCache` | the run's cache: `holdMsPeak` is the longest it held the engine's thread, by what for; `roomAsked`, `roomRefused`, `cooled` and `raised` say it is short of room |
| `runCacheHeldFor` | what the run cache's memory is held for, by space, in bytes: `kept` by a reader, `held` or being written, and the rest by how long ago it was last read (`byAge`: within 10, 30, 60 s, longer); of that, `onDisk` leaves with nothing written, `onlyCopy` is written first, `stay` goes only for room. A walk of every body: ask it now and then |
| `runPlaces` | what the run's memory holds beside the programs' frames and the cache: each range (`ranges`, the longest first), its `bytes` and those `touched` (4 KiB parts not all zero), a long one's by MiB (`byMib`). A range asked for and never touched costs the tab nothing. A process's own tables (some 20 MB, and as much again for each executor more) are counted in `cache`, not listed. It reads every byte of them: tens of milliseconds |
| `pageHolds` | stores of the program that waited on a page the graphics worker was lent: `waitedMs`, `maxWaitMs`, and by what was lent (`waitedBy`) |
| `readSwitches` | 1 once translated reads test their pages after a fault, which every read then pays for |
| `runHomes`, `runLeft` | how the frames of a flat process lie: `strays` are out of their place; `runLeft` is null until its code left flat addressing, then says why and when; whose pages lie in the homes is the report's `homes:` line (`frames.away`) |

**How much of the memory it holds a program uses** is not among the figures, as it takes a minute and
marks every page: `/eval?js=window.__bottlify__.debug('memoryUse')`, or `webkit.mjs --memory-use S`. It
tells, 10, 30 and 60 seconds after the mark, what was read or written since, and where the rest lies. A
limit (`residentMemory`) costs nothing down to what a minute uses. Not measured where code reads memory
by a constant (Chrome): `cork.config.flatSpace: false` there.

## 3. Work that should not be there

The usual cause of a slideshow is not slow code but code that runs when it should not: something
made per frame that should be made once (a shader, a pipeline, a table), a cache that never hits,
a copy of a buffer nobody changed, a background task that wakes on every frame. Look for a
counter that grows with frames where it should stay flat (shaders compiled, pipelines created,
buffers uploaded, objects made) and for a host call whose count is a multiple of the draws.

## 4. Memory and the collector

Count the workers before blaming a heap: every process opens executors and translators, each a
worker of its own, so a run with processes that never exit holds gigabytes no heap shows.
`processes()` names them; their `kernel.waiting` and `win32.pipes` say what each waits for.

### The collector

A collector pause is paid by whatever allocates; it is a symptom of allocation, not a cause by
itself. Two readings:

- `live.mjs memory alloc`: who allocates, garbage included, with callers. Allocation per
  call in a hot path (a spread, a closure, an array per call) is the thing to remove.
- `live.mjs memory gc`: which collections ran and why, per thread, and the "global" sum V8
  schedules full collections by against its limit. A thread whose global sum sits at its limit
  collects whole every few megabytes: then the question is what holds that memory, not who
  allocates (`live.mjs memory holders`, `live.mjs memory watch`).

Raising the heap limit or hiding memory pressure is not a fix; it was measured and moved nothing.
- **A number past 2^30 handed to a function is an object** in a browser, as a fraction is: 12 bytes
  each time, unless the function is inlined (Chrome's middle compiler: 0 bytes at 0x3fffffff, 12.0
  at 0x6f000000). Guest addresses past 1 GB are such numbers, and node, which boxes only past
  2^31, does not show it. Hand over an index or an offset, or read it where it lies.

## 5. What the person sees

- A page screenshot in a cross-origin-isolated tab can show the WebGPU canvas black while the
  screen shows a picture. `live.mjs cast` records what the compositor sent, every frame; two
  frame sizes taking turns is a flicker, and the index says how often.
- The headed browser's `devicePixelRatio` is not 1: a click in CSS pixels is the screenshot's
  pixel divided by it.
- Judge pictures on SwiftShader on a machine whose GPU driver distorts (a VM); judge speed on the
  hardware adapter.
- `app.debug.pick(x, y)` reads the running program's next frame; never resume a game a person
  paused for it, ask them to.

## 6. Things that hurt

- Never patch a worker's globals from outside (a `Proxy` over a typed array constructor, a
  wrapped `postMessage`): it crashed the renderer and measured nothing.
- Never close or restart the browser a person is using; attach to it.
- An instrument that cannot answer says so ("not measured"), never zero. If the evidence is not
  there, the instrument is the bug: widen it, then look again.
- What did not pay goes into [`roadmap/negative-results.md`](../../roadmap/negative-results.md)
  with its conditions, so the next agent does not measure it again.
