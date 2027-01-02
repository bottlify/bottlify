# A run's resources: who owns them, who ends them
<!-- covers: modules/core/src/core.js modules/core/src/system/run-scratch.js modules/core/src/process/outlived.js -->

A page plays one program after another in one tab, so whatever a run leaves behind is added to the
next one. Nobody frees a run's memory by a call: it is one WebAssembly memory, and the browser
gives it back once nothing refers to it. One view kept in a module's variable, one closure in a
page's listener, keeps all of it - the size of the bottle.

So every resource has one owner, and the owner's end is where it goes.

| Resource | Owner | Ended by |
| --- | --- | --- |
| The run's memory (Cellar's `createMemory`) | the run, `startApp` in [`app.js`](../../modules/core/src/app.js) | nothing referring to it after `dispose()`; `run.close()` where the start itself fails |
| A place in it (`run.place`, a scratch, a ring) | what took it | its owner's `dispose` or `close`, which gives it back while the run goes on |
| A process's layers | the process | [`core.js`](../../modules/core/src/core.js) `dispose`: the modules in the reverse of the order they were made, each asked though another failed, the failures told together |
| What a killed process left | the run | [`outlived.js`](../../modules/core/src/process/outlived.js), once its worker has ended: its spaces and pages |
| The bundle, the page file, the run's cache, the translation store | the run | the run's `dispose`, after its last process and its last save, which reads them; the cache last, as it saves the store's records |
| A worker that has joined the run (a process's, an executor) | the thread that made it | `run.end(worker)`, which ends it and lets go of what it held in the run |
| A worker that has not joined, or is lent a port alone (the translators) | the pool or the starter | `terminate()` |
| The graphics worker | the canvas, not the run: a canvas is given to a worker for good | it leaves the run (`leaveRun`), its GPU device destroyed, and with a canvas waits for the next, else is ended; a page that is left (`pagehide`), kept by the browser or not, says so on a bell in the run's memory (`system/leaving.js`), which whoever has a device listens on itself: the devices are destroyed and nothing else ended, as a browser's graphics process may keep them past the page; one that does not come out in 5 s is ended and the canvas lost, said in the console. With none it is ended with its run |
| cork's workspace, the tables of a translation | the thread, shared by its runtimes | `leaveWorkspace` as each runtime ends; with the run's last, its ranges go back |
| What a module keeps for every run (a view it read last) | the module | what it told `atRunsEnd` ([`run-scratch.js`](../../modules/core/src/system/run-scratch.js)), called by `runOver` |
| The graphics worker, where there is a canvas | the page's canvas ([`create.js`](../../modules/core/src/host/create.js), [`page-graphics.js`](../../modules/core/src/host/page-graphics.js)) | the canvas being out of the page for a second, `dispose({ canvas: 'over' })`, or its not coming out of a run |
| The engine's worker | its program ([`create.js`](../../modules/core/src/host/create.js)) | `dispose()`, or its failure. Where the engine shows the frames itself the canvas is its own, and it lives as long as that |
| The controller `createApp` answered | the page | nothing: it may be kept for ever, and holds none of the run's memory after `dispose()` |

## The order of an end

`dispose()` of a run, in [`app.js`](../../modules/core/src/app.js):

1. Every child is told to end, and every machine of the run disposed of, the page's program last.
   Each hands its session what was written before its layers go.
2. The last save is waited for. It reads files of the bundle and of the page file, so neither
   goes before it.
3. The bundle stops, the page file closes, then the translation store, then the run's cache.
4. The presenter goes, then the pool of translators.
5. `runOver()`: the modules let go of what they kept.

Every step is done whatever failed before it; `dispose()` then rejects with the first failure, and
each is told as an `error` event. A second `dispose()` waits for the first. After it a call that needs the engine is refused, the error's `reason` `disposed`, and never answered
with nothing as though there were nothing.

## Adding a resource

- **Say who owns it, by when it must go.** With a process: a layer's `dispose`. With the run: the
  run's, at the step after its last reader. If it outlives the run, it holds nothing of the run's.
- **A module's own variable is every run's.** If it can hold a view, a buffer, a reader or a
  closure over them, say `atRunsEnd(() => ...)` beside it.
- **A worker that joins ends by `run.end`.** `terminate()` alone leaves what it held taken.
- **A listener or a timer is an owner too.** One left on the page or on a clock keeps all it
  closes over.
- **Prove it.** Add the program that uses it to
  [`dispose-memory.itest.js`](../../modules/core/src/dispose-memory.itest.js), which plays a program
  and waits for the collector to take every memory of the run: the plain one, one of each
  graphics API, and one whose controller the page keeps. What is refused after an end is in
  [`create.itest.js`](../../modules/core/src/host/create.itest.js).
