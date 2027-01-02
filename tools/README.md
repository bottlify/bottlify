# Tools

<!-- Written by tools/checks/check-catalog.mjs --write from tools/catalog.json: edit those. -->

Every tool by the question it answers. The folder a tool is in is its category; the catalog,
[`catalog.json`](catalog.json), says what each answers, how it is run, its tests and, for an
instrument, a real output from this repository's own data and how to read it.
check:boundaries fails a tool the catalog does not know. When a run is slow, flickers or
stops, [`live/DIAGNOSING.md`](live/DIAGNOSING.md) is the order to look in; the flags of the
runners are in [`run/README.md`](run/README.md), the live switches in
[`live/README.md`](live/README.md).

| folder | what is in it |
|---|---|
| `run/` | start a program and get a report: in a browser, in Node, from a phone |
| `live/` | attach to a game a person is playing |
| `read/` | read what a run left behind: a trace, a capture, shaders, a recording |
| `translator/` | cork's work on a real program: its mix, its code, its calls, its cost |
| `bench/` | cork's stand: the same work on every machine and browser, and its speed on this one; the engine's own costs, measured in Node |
| `bundles/` | make, inspect and audit bottles, archives and installers |
| `gates/` | two paths of the engine compared on a real GPU (npm run cdp:*) |
| `checks/` | the rules of the code check:boundaries holds, and audits of the code run by hand |
| `generators/` | scripts that rewrite a committed file from a specification or a processor |
| `ci/` | the repository's own jobs in its workflows |
| `lib/` | modules the tools share, never run alone |
| `fixtures/` | programs and helpers the packages' tests import |
| `docs/` | the documentation site and its link check |

## Questions

### What garbage does a program that loads make, by function and thread: at the start, and for each megabyte read, unpacked, translated and uploaded?

[`run/load-garbage.mjs`](run/load-garbage.mjs): `node tools/run/load-garbage.mjs [--megabytes 48] [--top 15] [--interval 8192] [--json]`

```
loads of 12 and 48 steps, a MB read and a MB viewed each: 3.8 and 6.9 s, 772 and 3066 regions, 48 MB of the bund

engine: 1963.1 KB a step, 138.13 MB to start
  KB a step
    168.8  (no JS caller)  by (V8 API)
    136.0  handler modules/core/src/layers/win32/kernel32/files.js:5974  by next
     82.2  applyBuilt modules/cork/src/runtime/publish.js:140  by next
     69.4  copied modules/cork/src/runtime/summary.js:528
     64.6  fileNameOf modules/core/src/layers/cpu/internal/translation-store.js:871  by toString
     63.4  regionOfSummary modules/cork/src/runtime/summary.js:503  by slice
...
  MB to start
    8.02   paramsOf modules/core/src/system/signature.js:81  by exec
    7.26   pointerWords modules/core/src/system/signature.js:349  by next
    6.17   returnsPointer modules/core/src/system/signature.js:291
    4.81   shape modules/core/src/layers/bridge/internal/dispatch.js:1858  by values
```

From `The default run on dev e5d3f1aa5 with Cellar 782db88, Node 24.22.3 x64, 4 cores with tests running beside it, 2026-12-24; cut to its first lines`. A step is a MB read from a bundle (half by 64 KB, half by 4 KB) and a MB of a mapped file looked at, unpacked by the program, 64 routines met for the first time, a 1 MB texture and a frame. Two loads, one four times the other, each in a process of its own: a step is the slope between them, the start what is left. So a start's figure takes in the first compiling of the code, and a site of a few KB a step is within the noise: three runs gave the engine 2012 to 2066 KB a step, its sites within a tenth or two. `(no JS caller)` is the VM's own work: scripts read at the start, wasm modules made after. The GPU and the graphics worker's port are stand-ins and left out, and so are node's own web streams, zlib and files, which are JS there and not in a browser.

### How many views over the run's shared memory does the engine's thread make a step, to start, and keep, and who makes them? Safari weighs a hold of the shared memory as the whole of it.

[`run/shared-views.mjs`](run/shared-views.mjs): `node tools/run/shared-views.mjs [SCENE ...] [--seconds 3] [--top 25] [--json]`

```
files: 1.00 views a step, 11494 to start and settle, 282 kept
  1.00 a step  foldPieces modules/core/src/layers/cpu/internal/cork-host.js:2820 < foldPhysical modules/core/src/layers/cpu/module.js:1645 < foldBytes modules/core/src/layers/memory/internal/accessors.js:242
  35 to start  coming cellar/src/pages.js:4606 < answerDemand cellar/src/keeper.js:4368
  2 kept  openQuiet cellar/src/quiet.js:82 < openPages cellar/src/pages.js:4757 < makeRun cellar/src/memory.js:379
gdi: 0.34 views a step, 2280 to start and settle, 339 kept
  0.33 a step  readRow modules/core/src/layers/graphics/gdi/dib.js:350 < bitBlt modules/core/src/layers/graphics/gdi/blit.js:249
```

From `node tools/run/shared-views.mjs files gdi --top 3 --seconds 2 on cloud/windows-garbage e9d6260c9f, Node 24.24.0, a 4-core Linux VM with tests running beside it, 2026-12-30; cut`. A step is a round of the scene's program (lib/endless-programs.mjs), a file's 4 KB read and written or a frame. A site is who made the view, then who called that from another file, so far up as VIEW_DEPTH says (3). The programs call a few hundred functions between them: a path none of them takes is not counted, and other threads are not. A hundred views are made on purpose in each window, and a count that does not find them is an error.

### Does a title run in a browser, and what did the run do?

[`run/game.mjs`](run/game.mjs): `npm run cdp:game -- <bundle-id> [flags]  (flags: tools/run/README.md)`

```
The Swapper undefined -- TheSwapper.exe
  ran for 13ms, 4 guest instructions
stopped: exited with 3221225477
errors -- what the engine did not do:
  mscoree.dll!_CorExeMain: not implemented, answered with nothing
1 imports nothing claimed:
  mscoree.dll  (1)

frames: none has a home, code reads the frame table; 4 mapped (1 paged out) in 2 runs of one delta, 1 distinct deltas; the largest 4 at 0xc1710000; frames/runs by kind: own 4/2, lent 0/0, shared 0/0, unknown 0/0, past 0/0, null 65531/3; backed since open: map 3, ZERO 1, fill 1, disk 0, lend 0; placement: alternate 0, single takes 0, spaces 1
frame audit: 0 of 3890 entries disagree with their frame
    relinked functions: 40: taken 40; held for records on the disk 1 chunks, 10 ms, longest 10 ms; 0 records not there, 0 not waited for
    module lives: instances 41 made, 0 collected, 41 alive, 31 past the 10 held; compiled 41 made, 41 alive; held by kind: batch 4 (5 regions), relinked 5 (35 regions), adopted 1 (16 regions)
  store modules: 12 held (0.0 MiB), 30 added, 5 sent again, 18 let go, of them 18 retired after replacement or eviction
  page file: 8.0 MiB held for 8 pieces being written (at most 9.0 MiB, put past 8.0 MiB), 26 holds taken; 12.0 MiB in 12 pieces in the cache, 12 put (12.0 MiB), 20 brought into memory to be written, 0 copied as another held them; 0 writes refused, 0 contents handed out
```

From `tools/cdp_test/reports/game-2026-11-14T03-28-29-645Z.txt (a run of steam-231160 without its .NET runtime; it printed "undefined" for the missing version, which the title line now leaves out). Separate frames line from Node 26.15.0, image-frames.fixture.js host with 64 MiB RAM, three pages mapped, one discarded and read, one of two source pages read; the frame audit line from a Doom 3 demo run (3f84befac918afe335547b36, --memory 512, 300 s) on core e108ce089 with Cellar 1a915de, 2026-12-19; the relinked functions line from 40 seeded functions in batches of 3, one translation worker, a store in a run's cache (as stored-functions.test.js runs them), Node 24.22.3 x64, 2026-12-22; the module lives line from the second of two executors meeting new code every turn while the first relinks (shared-code.test.js, no collection run), Node 26.15.0, 2026-12-19; the store modules line from the same pieces in 6 waves run by a process over a link to a store that keeps its modules (store-link.test.js), Node 26.15.0, 2026-12-19; the page file line from a 32-bit program writing a word into each MiB of a 20 MiB file of its bundle (tools/fixtures/file-programs.mjs, createApp on one thread), Node 24.22.3 x64, 2026-12-24`. LOUD FIRST: `!!! oneRun: false, THE SLOW ROAD` is a bottle too small for one run (the line names the size), whose 32-bit code reads the frame table at each access (up to 1.45 times slower, 2026-12-24); its speed is not to be set beside a larger bottle's. The first lines are how the run ended (exit 0xC0000005 here); "errors" and "imports nothing claimed" are what the engine lacked, the first thing to implement. The rest of a report is the address space, the last host calls and, with flags, profiles and frames. The frames line shows frames/runs by kind. Changes of kind split local runs only. Null counts holes and past means physical offsets beyond RAM. Backing and placement count events since open, spaces counts the open spaces now. The frame audit line is Cellar's frames.audit at the run's end: entries that map a page not their frame's, or a frame away read with no check; any above 0 is a frame reading another's bytes or a page given back, named with its kind, bits, place and owner. The relinked functions line (cork section) counts a relink's or merge's regions as taken from the store's modules, or emitted again and why (no store to read: its records do not lie in the run's cache; no record or no module: gone, or still on the disk past the wait; other code, other options, another module since: the record is no longer of what runs), and how long relinks were held for records on the disk. The module lives line counts the translator's wasm instances and compiled modules made and collected: alive past held is code a relink replaced that something still keeps; it falls only after a collection, so a report read early overstates it; held by kind splits the held modules into batch (no relink gathered them), relinked here and adopted from another executor's relink, with their regions: many batch modules of a region or two are code no relink reached. The store modules line is what the run's thread keeps compiled for its processes (app.storeModules()): the retired count includes modules the holder dropped on request after replacement or eviction. A module another runtime still uses can stay charged until its last release. The page file line is what the programs wrote to their files: held is memory no disk relieves (its peak is what to look at when the cache ran out of room), in the cache is what may go to the disk; a refusal, a full disk or a piece not brought back ends the line with its reason.

### Does the Rust Direct3D 9 draw the same bytes as the JavaScript device, scene by scene?

[`run/d3d9-compare.mjs`](run/d3d9-compare.mjs): `node tools/run/d3d9-compare.mjs [--safari=PORT] [--preview=out.png] [--software]; one subject alone: node tools/run/d3d9-<subject>-compare.mjs; without a browser: node --test tools/run/d3d9-core.test.mjs tools/run/rust-d3d9-*.test.mjs`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/d3d9-compare.mjs [--safari=PORT] [--preview=out.png] [--software]; one subject alone: node tools/run/d3d9-<subject>-compare.mjs; without a browser: node --test tools/run/d3d9-core.test.mjs tools/run/rust-d3d9-*.test.mjs` and put what it prints here.

### Where does a recorded Direct3D 9 frame part between the JavaScript device and the Rust one?

[`run/d3d9-capture-compare.mjs`](run/d3d9-capture-compare.mjs): `node tools/run/d3d9-capture-compare.mjs CAPTURE.gz FRAME [pair.png] [--passes]; what a recording asks for: node tools/run/d3d9-audit.mjs CAPTURE.gz; which of its shaders translate: node tools/run/d3d9-coverage.mjs CAPTURE.gz [--chrome]`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/d3d9-capture-compare.mjs CAPTURE.gz FRAME [pair.png] [--passes]; what a recording asks for: node tools/run/d3d9-audit.mjs CAPTURE.gz; which of its shaders translate: node tools/run/d3d9-coverage.mjs CAPTURE.gz [--chrome]` and put what it prints here.

### Where is a Chromium whose native frames have names - the Electron release with public breakpad symbols - and is it fetched?

[`run/electron-sym.mjs`](run/electron-sym.mjs): `node tools/run/electron-sym.mjs [fetch]  (then CDP_TEST_CHROME=tools/lib/electron-sym/chromium-sym.mjs node tools/run/game.mjs <id> --native-heap S ...)`

```
fetching https://github.com/electron/electron/releases/download/v45.8.1/electron-v45.8.1-darwin-arm64.zip
fetching https://github.com/electron/electron/releases/download/v45.8.1/electron-v45.8.1-darwin-arm64-symbols.zip
Electron 45.8.1 (darwin-arm64) in <cache>: ready
run a game in it:  CDP_TEST_CHROME=<repo>/tools/lib/electron-sym/chromium-sym.mjs node tools/run/game.mjs <id> --native-heap S ...
```

From `ELECTRON_SYM_DIR=<scratch dir> node tools/run/electron-sym.mjs fetch on an 8 GB Mac (curl's progress lines left out; 995 MB unpacked)`. "ready" is both the binary and its symbols in the cache (ELECTRON_SYM_DIR, or ~/.cache/bottlify/electron-sym-<version>); the last line is the launcher to hand game.mjs. Electron 45.8.1 is Chrome 156: a native heap read there names Chrome's code, not Chrome 159's exact sizes.

### What does a frame cost once a title is up, and where does the time go?

[`run/frames.mjs`](run/frames.mjs): `npm run cdp:frames -- <bundle-id> [--seconds 60] [--settle 20]`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `npm run cdp:frames -- <bundle-id> [--seconds 60] [--settle 20]` and put what it prints here.

### Did a title get worse: does it still reach its game, and do its frames come as evenly as before?

[`run/smoke.mjs`](run/smoke.mjs): `node tools/run/smoke.mjs <bundle-id> [--runs 3] [--against FILE]; on runs already made: smoke.mjs span <presents.json> | drops <frames.json>...`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/smoke.mjs <bundle-id> [--runs 3] [--against FILE]; on runs already made: smoke.mjs span <presents.json> | drops <frames.json>...` and put what it prints here.

### What does the launcher's own page cost while a title runs?

[`run/launcher.mjs`](run/launcher.mjs): `node tools/run/launcher.mjs <bundle-id> (launcher running: npm run ui)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/launcher.mjs <bundle-id> (launcher running: npm run ui)` and put what it prints here.

### Does the launcher lay out on a phone, a tablet and a desktop?

[`run/ui-layout.mjs`](run/ui-layout.mjs): `node tools/run/ui-layout.mjs [card regex] (launcher running)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/ui-layout.mjs [card regex] (launcher running)` and put what it prints here.

### Where does an installer, or an installed program, stop in Node, and what is each process waiting on?

[`run/install-watch.mjs`](run/install-watch.mjs): `node tools/run/install-watch.mjs <setup.exe | disc.iso | archive.zip> | --bundle ID [--which PATH] [--args ARGS]`

```
0.8 OUT stateblock.c:416: Running initial read state tests
0.8 divergence {"api":"Direct3D 8","detail":"GetLightEnable(0x0, 0x81ff948) answered D3DERR_INVALIDCALL"}
0.8 divergence {"api":"Direct3D 8","detail":"GetLight(0x0, 0x81ff8e0) answered D3DERR_INVALIDCALL"}
1.0 OUT stateblock.c:1155: Test failed: Chain stage 0, render state 0x9b: expected 0, got 0x3f800000.
1.6 OUT 16b0:stateblock: 9283 tests executed (0 marked as todo, 0 as flaky, 1 failure), 0 skipped.
1.6 exit {"code":1}
run -> 1
```

From `node tools/run/install-watch.mjs --bundle wine-d3d8 --args stateblock --every 5 --minutes 1`. Each line is seconds since the start and what happened: OUT is what the program printed, divergence a call answered otherwise than Windows would, then how each process ended. `loss` is something the program made that did not happen; NO ROOM names the option that gives a setup larger than its machine the room. Here Wine's stateblock test ran 9283 checks and one failed (render state 0x9b read back 1.0, expected 0).

### What does each thread of the shipped build hold while a program runs: its heap, its buffers, the source it loaded?

[`run/thread-heaps.mjs`](run/thread-heaps.mjs): `node tools/run/thread-heaps.mjs <program.exe | bundle-id> [--dist DIR]... [--runs 5] [--concurrency 2] [--settle 4000] [--real-canvas | --shown-there | --fake-gpu] [--args '...'] [--memory MB] [--snapshots DIR] [--js-flags '...'] [--json]`

```
dist  engine  heap MiB 5.72 [5.72-5.72] of 1
dist  engine  source MB 2.60 [2.60-2.60] of 1
dist  process  heap MiB 24.43 [24.43-24.43] of 1
dist  process  source MB 8.45 [8.45-8.45] of 1
dist  graphics  heap MiB 4.12 [4.12-4.12] of 1
dist  renderer  RSS MiB 277.95 [277.95-277.95] of 1
```

From `node tools/run/thread-heaps.mjs d9.exe --runs 1 (a program of d3d9-frames-program.mjs), headless Chromium 1243 on SwiftShader, a 4-core VM, 2026-12-22; six of its lines`. The median of the runs, then the lowest and the highest. The heap is after a collection and holds no source text, which V8 keeps outside it: a thread's source is counted beside. A difference of one heap between two builds that is about 0.1 to 1 MB may be a function's machine code and not what the program keeps: look at it in a heap snapshot. A run in which the program ended or the GPU was lost is an error, not a figure. A bundle (BOTTLIFY_BUNDLES names where they lie) is a game in its level once --settle is long enough: the frames shown say it ran. --fake-gpu keeps a software card out of the way. --snapshots DIR writes each thread's heap for heap-code.mjs and heap-held.mjs. --js-flags is for a ceiling: with --stress-flush-code V8 lets every idle function's code go at the collection.

### What do a Direct3D 9 program's frames cost the program's thread and the graphics worker's in Node, through this checkout's transport or another's?

[`run/graphics-worker.mjs`](run/graphics-worker.mjs): `node tools/run/graphics-worker.mjs [--root DIR] [--frames N] [--draws N] [--queries N]`

```
{"root":"file:///the/tree/","code":0,"frames":600,"draws":300,"queries":1,"divergences":[],"wallMs":9583,"mainCpuMs":9358,"workerCpuMs":4896,"sent":{"batches":1250,"bytes":32800358,"ms":30,"made":1,"grown":0,"copied":0,"spilled":0,"inPlace":1250,"copiedIn":0,"parts":0,"waited":0,"waiting":0},"received":{"answer":600,"presented":600},"waits":{"GetData":{"count":600,"ms":4911,"maxMs":59,"queuedMs":492,"heldMs":988,"backMs":384}}}
```

From `node tools/run/graphics-worker.mjs --frames 600 --draws 300 --queries 1 on branch c22-graphics-ring2 (rings), Node 22.23, a 4-core Xeon VM at 2.10 GHz under load 3.1, 2026-11-26`. mainCpuMs and workerCpuMs are each thread's processor time over the run (wallMs): in Node the program's thread is mostly the guest, so the transport shows in sent.ms (what publishing the batches cost that thread) and in the worker's time. sent says where the batches' records went (inPlace: built where they were read; spilled, copiedIn, parts, waited: the ring's other paths); waits.GetData is the waited occlusion count, queuedMs its way there, heldMs the worker holding it, backMs its way back. With --root DIR the same program runs on another checkout's engine, for an A/B alternated by hand; Node posts a transferred buffer at a cost of its size, which a browser does not, so a browser A/B (game.mjs --graphics-worker) is the one to judge by.

### How many bytes does the engine allocate a call and a frame of a Direct3D 8, Direct3D 9 or OpenGL program, or a round of threads on several executors, and where?

[`run/allocations.mjs`](run/allocations.mjs): `node tools/run/allocations.mjs [--program d3d8,d3d9,gl,gl-vsync,threads] [--frames 20,80] [--draws 50] [--interval 1064] [--top 15] [--runs 1] [--root DIR] [--json]`

```
node v24.24.0; frames 300 and 1200, 50 draws a frame, sampled every 1064 bytes; the difference of the two runs

threads: 2 calls, 2 host calls a frame
  engine: 2153 bytes a frame (median of 1862, 3857, 2153), 1076 a call
       457  (anonymous) modules/core/src/layers/cpu/module.js:1293
       273  answerExecutors modules/core/src/layers/kernel/internal/threads.js:1895
       189  end modules/core/src/layers/log/internal/profiler.js:435 [set, push]
       123  wait cellar/src/bell.js:1179
       120  (anonymous) modules/core/src/layers/kernel/internal/threads.js:494 [get]
       120  cross modules/core/src/layers/bridge/internal/dispatch.js:1378 [Number, Map]
       115  tell modules/core/src/layers/kernel/internal/time.js:50 [next]
       108  waitingOnHost modules/core/src/layers/bridge/internal/callback.js:864 [next, values]
  executors: 624 bytes a frame (median of -2058, 624, 855), 312 a call
       190  (anonymous) modules/core/src/layers/cpu/internal/executor.worker.js:310 [now, wrappedFn]
       111  serve modules/core/src/layers/cpu/internal/executor.worker.js:173 [now, wrappedFn]
        76  storedInto modules/cork/src/runtime/code-writes.js:306
        75  sleepFrom cellar/src/link.js:3932 [now, wrappedFn]
        44  js-to-wasm:iiiiii:i 40a9e1ae:1
        31  now modules/core/src/layers/cpu/internal/cork-host.js:2126 [now, wrappedFn]
        28  emit modules/cork/src/emit/region.js:2293 [map]
        22  translateStep modules/cork/src/runtime/forming.js:223

node v24.24.0; frames 30 and 120, 50 draws a frame, sampled every 1064 bytes; the difference of the two runs

d3d8: 356 calls, 1 host calls a frame
  engine: 133682 bytes a frame, 376 a call
     24359  entryOf modules/core/src/layers/cpu/internal/cork-host.js:1012
      7133  moveLayer modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js:500 [subarray, set]
      5585  get data modules/core/src/layers/graphics/webgpu/internal/buffers.js:176 [subarray]

gl: 602 calls, 51 host calls a frame
  engine: 255842 bytes a frame, 425 a call
     53166  glVertex4f modules/core/src/layers/graphics/opengl/context.js:1913 [push]
     49336  entryOf modules/core/src/layers/cpu/internal/cork-host.js:1012
     42989  moveLayer modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js:500 [subarray, set]
```

From `node tools/run/allocations.mjs --program threads --frames 300,1200 --runs 3 --top 8; the same with --program d3d8,gl --frames 30,120 --top 3, on 9ba1be320 with Cellar f0dc0b3, node 24.24.0 on a 4-core Linux VM, 2026-12-22`. Bytes a frame are the difference of a run of many frames and one of few over the frames between, so the start and the translation cancel out; what making the machine allocated is left out by a reading taken before it runs. Each thread apart: the engine's, which the program's own thread runs on, and the executors' together. With --runs, the median of the pairs, each beside it, since two differ by a tenth, and that pair's sites, the most a frame first: a built-in (push, subarray, an iterator's next) is charged to the script function that called it and named in brackets. A call is the figure over the program's API calls a frame (most reach the host as a ring's batch, so host calls are fewer). fake-device.fixture.js is the stand-in GPU's, not the engine's. For threads a frame is a round: each worker's 4096 turns and host call, the main thread polling meanwhile; its idle turns, and with them its figure, vary with the machine's timing, and the executors' few bytes a round lie within that. Sampled every 1064 bytes: a site under a few samples is noise.

### What objects does a settled program have JavaScriptCore, Safari's engine, make on the engine's thread, and at which places of our code?

[`run/jsc-objects.mjs`](run/jsc-objects.mjs): `node tools/run/jsc-objects.mjs --bun PATH [--program files,gl,unpack,FILE.exe] [--args '...'] [--kind all|JSLexicalEnvironment,Function] [--top 12] [--root DIR] [--settle 2] [--seconds 1.5] [--program BUNDLE --memory 512 [--after FILE:BYTES]]; or --bun PATH --slope [--root A] [--root B]`

```
Bun 1.4.5, the engine of <checkout>
gl, 1456 steps in 1.5 s, 2.5 KB a frame, objects: Object 13.3, JSLexicalEnvironment 11.0, Function 8.8, BigInt 7.1, Array 4.8, Promise 3.5, FullPromiseReaction 1.3, Cell Butterfly 1.2, Map Iterator 1.1, ArrayIterator 1.0, Immediate 1.0, string 0.2, FunctionCodeBlock 0.2, Structure 0.1
  by file, KB, the bytes of each reckoned by its kind:
      2.90  modules/core/src/layers/graphics/opengl/exports.js
      0.44  modules/core/src/layers/graphics/webgpu/internal/run-screen.js
      0.38  modules/core/src/layers/graphics/opengl/gpu.js
      0.22  modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js
      0.19  modules/core/src/layers/graphics/webgpu/internal/latency.js
      0.14  modules/cork/src/runtime/relink.js
  by place:
      2.90  53.0 JSLexicalEnvironment modules/core/src/layers/graphics/opengl/exports.js:2999 (anonymous) {answered}
      0.22  4.0 JSLexicalEnvironment modules/core/src/layers/graphics/opengl/gpu.js:6790 drawArraysNumbered block {start, type, bytes}
      0.05  1.0 JSLexicalEnvironment modules/core/src/layers/graphics/webgpu/internal/latency.js:102 submittedAt {queuedAt}
      0.05  1.0 JSLexicalEnvironment modules/core/src/layers/graphics/webgpu/internal/latency.js:102 submittedAt {onQueueAt}
      0.05  1.0 Array modules/core/src/layers/graphics/webgpu/internal/run-screen.js:299 showNow
      0.05  1.0 Array modules/core/src/layers/graphics/webgpu/internal/run-screen.js:468 keep
  JSLexicalEnvironment: made 11.0, by place 66.2
     53.00  modules/core/src/layers/graphics/opengl/exports.js:2999 (anonymous) {answered}
      4.00  modules/core/src/layers/graphics/opengl/gpu.js:6790 drawArraysNumbered block {start, type, bytes}
      1.00  modules/core/src/layers/graphics/webgpu/internal/latency.js:102 submittedAt {queuedAt}
      1.00  modules/core/src/layers/graphics/webgpu/internal/latency.js:102 submittedAt {onQueueAt}
      1.00  modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js:1232 (anonymous) {resolve}
      1.00  modules/cork/src/runtime/relink.js:438 relinkStep {store}
```

From `node tools/run/jsc-objects.mjs --bun <bun 1.4.5> --program gl --top 6 --kind all,JSLexicalEnvironment, on cloud/tools, dev 3c83717b4 with the fake GPU's still frames, Cellar 70ff01c5, a 4-core Linux VM, 2026-12-25`. The first line is exact: what the heap grew by, and Bun's own count of every object made a step, by kind, its collections off. A place's figure is how often the expression that makes the object was reached, so places add up to more than was made only where the optimising compiler left some out: the kind's line says both. By weight, the bytes of one are reckoned by its kind, not measured. JSLexicalEnvironment is the scope of a closure, made at each call of a function whose closure catches a variable, reached or not; the cure is the rare road in a function of its own. What the engine's own built-ins make (a promise's reactions, a rope of two strings) is in the kinds and at no place. fake-device*.fixture.js is the stand-in GPU's, not ours. The engine's thread alone: executors and the graphics worker are not counted. The kind 'iterator before the optimiser' is no object of Bun's: WebKitGTK 2.52 makes one for an array taken apart and for each for...of while the function is not compiled by its optimiser, and none after, so it counts only for code that runs seldom or is too large to compile; asked for by --kind, and left out of the weights. A bottle is counted from where a file of its own says, as --after 'C:\App\demo\qconsole.log:12300' with +set logFile 2 says Doom 3's level is open: before it, the frames are the loading screen's. Its graphics are drawn on the engine's thread there. A place's count says where to look, not what it made: a gain is the total's slope falling, which --slope measures (unpack of 16 and of 48 MB, five rounds by turns, medians) and tells of two trees only from 4 % on and where no round of one falls among the other's. Bun 1.4.5 is the steadier: 1.5.0 scattered by some 10 % from round to round.

### How many bytes does one call of a function leave for the collector in JavaScriptCore, Safari's engine?

[`run/jsc-bytes.mjs`](run/jsc-bytes.mjs): `node tools/run/jsc-bytes.mjs --bun PATH MODULE [--calls 1000000]`

```
    32.0 bytes a call,    35 collections  control: an object kept
     0.0 bytes a call,     0 collections  control: nothing
     0.0 bytes a call,     0 collections  applied
     0.0 bytes a call,     0 collections  fraction
    55.1 bytes a call,    61 collections  keyInAndOut
     0.0 bytes a call,     0 collections  restParameter
    32.0 bytes a call,    36 collections  spreadCall
```

From `node tools/run/jsc-bytes.mjs --bun <bun 1.4.4> tools/run/jsc-bytes/ways.mjs, a million calls each, the same to half a byte in two runs, a 4-core Linux VM with a test suite on it, 2026-12-25`. Every function a module exports, called twice as often as counted first, then counted between two whole collections by what the engine's log says each of them found allocated. The two controls have to read as an object and as nothing, or nothing is measured. The figure is of compiled code: a call reached a few times a frame runs long before that and may make what the compiler leaves out (a rest parameter reads 0 here). A list spread into a call is made again, applied it is not. Bytes held outside the heap, a typed array's, are in the figure as the engine counts them.

### Which places put a new key into a Map or a Set, or take one out, in a settled program, by thread and a frame?

[`run/map-keys.mjs`](run/map-keys.mjs): `node tools/run/map-keys.mjs [--program gl,gl-lists,ddraw] [--settle 12] [--seconds 5] [--top 12] [--json]`

```
gl-lists: 612 steps in 5 s, a step:
  engine: 0.01 keys new, 0.00 gone, 216.22 set that were there
      0.00  Map new declarationOf modules/core/src/system/signature.js:956
      0.00  Map new Object.writer modules/core/src/layers/memory/internal/writers.js:133
      0.00  Map new handsOut modules/core/src/layers/graphics/remote/replay.js:95
      0.00  Map new recordedAs modules/core/src/layers/graphics/remote/replay.js:2924
      0.00  Map new make modules/core/src/layers/graphics/remote/replay.js:2266
  fake-graphics-worker.mjs: 0.06 keys new, 0.00 gone, 122.59 set that were there
      0.04  Set new scope.createDynamicBuffer modules/core/src/layers/graphics/webgpu/internal/scope.js:289
      0.02  Map new Object.createDynamicBuffer modules/core/src/layers/graphics/webgpu/backend.js:2187
      0.00  Map new handsOut modules/core/src/layers/graphics/remote/replay.js:95
ddraw: 3167 steps in 5 s, a step:
  engine: 1.43 keys new, 0.43 gone, 3.94 set that were there
      0.86  Set new new Set < bandsOf modules/core/src/layers/win32/gdi32/regions.js:120
      0.15  Set new new Set < Object.compose [as prepare] modules/core/src/layers/graphics/gdi/screen.js:222
      0.14  Map new createContext modules/core/src/layers/win32/gdi32/functions.js:969
      0.14  Map new contextOn modules/core/src/layers/win32/user32/paint.js:913
      0.14  Map new Object.bind modules/core/src/layers/graphics/gdi/context.js:553
  fake-graphics-worker.mjs: 0.00 keys new, 0.00 gone, 0.00 set that were there
```

From `node tools/run/map-keys.mjs --program gl-lists,ddraw --top 5, node 24.22.3 on a 4-core Linux VM with a test suite on it, dev 8a22ada62 with cloud/graphics 463c88dab7, 2026-12-25`. Exact counts of the window, not samples, a step of the program (a frame, or what the garbage gate counts the program by). A key set that was there makes nothing and has only its count: a thread that shows it was seen at work. Every thread counts for itself, so one that slept through the window tells nothing and is said not measured. A thousand keys put in and taken out on purpose have to be found, or nothing is measured. Maps the engine's own built-ins fill are not seen, nor are WeakMaps. fake-device*.fixture.js is the stand-in GPU's and left out. The place is the caller's: a map behind a helper shows the helper. The times of such a run mean nothing, as each new key takes a stack.

### How much memory does a run's garbage make JavaScriptCore, Safari's engine, hold, and how much of it is live?

[`run/jsc-heap.mjs`](run/jsc-heap.mjs): `node tools/run/jsc-heap.mjs --bun PATH [--program input,threads,sound] [--root DIR] [--runs 1] [--settle 4] [--seconds 5]`

```
Bun 1.5.0, the engine of <6a8810e>
input: 322218 calls a second; JS heap: 54 MB live, 322 MB held (most of 14 readings); rss 540 MB; extraMemorySize 875 MB, which we do not understand yet
input: 347201 calls a second; JS heap: 55 MB live, 254 MB held (most of 15 readings); rss 514 MB; extraMemorySize 863 MB, which we do not understand yet
threads: 24256 calls a second; JS heap: 55 MB live, 115 MB held (most of 18 readings); rss 417 MB; extraMemorySize 2028 MB, which we do not understand yet
threads: 30710 calls a second; JS heap: 55 MB live, 115 MB held (most of 19 readings); rss 427 MB; extraMemorySize 2028 MB, which we do not understand yet

Bun 1.5.0, the engine of <e34a3ba>
input: 787314 calls a second; JS heap: 55 MB live, 111 MB held (most of 18 readings); rss 301 MB; extraMemorySize 827 MB, which we do not understand yet
input: 694946 calls a second; JS heap: 55 MB live, 112 MB held (most of 17 readings); rss 300 MB; extraMemorySize 827 MB, which we do not understand yet
threads: 21257 calls a second; JS heap: 55 MB live, 113 MB held (most of 19 readings); rss 395 MB; extraMemorySize 1874 MB, which we do not understand yet
threads: 21431 calls a second; JS heap: 55 MB live, 113 MB held (most of 19 readings); rss 400 MB; extraMemorySize 1874 MB, which we do not understand yet
```

From `node tools/run/jsc-heap.mjs --bun <bun 1.5.0 from npm> --program input,threads --runs 2, with --root a checkout of 6a8810e, then on e34a3ba, a 4-core Linux VM with the test suites running beside, 2026-12-22 (the checkouts' paths shortened)`. A line a run, of the main thread's heap. Live is the heap's size and held its capacity, both less extraMemorySize, each at its most over the readings: held far above live is garbage JavaScriptCore keeps blocks for. extraMemorySize is what it counts outside its heap; it reads several times the rss, so what it means here is not understood and it is no figure of memory. The input program reads its devices in a loop with no frame between, hundreds of thousands of calls a second, far past any game: it shows that garbage alone makes the heap hold several times its live size, not what a game holds. Workers' heaps are not read. Bun is no dependency of this repository; without --bun, or with one that does not run, the tool says not measured and fails.

### Whose memory does a game hold on JavaScriptCore, Safari's engine: the bottle, translated code, the engine's own, garbage?

[`run/jsc-owners.mjs`](run/jsc-owners.mjs): `node tools/run/jsc-owners.mjs --bun PATH --bundle ID --calls N [--args '...'] [--memory MB] [--cork JSON] [--executors 1] [--graphics worker] [--root DIR] [--minutes 6]`

```
Bun 1.5.0, WebKit 98ba5155977261a0fdb17431816ab17b7fff031b, doom3 stopped after 340921 calls, 74 s, the engine of <22530b96b>
as it stopped: resident 1751 MB: the bottle 462, malloc and the heaps 1124, machine code 125, the rest 40; JS heap 49 live of 482, extra 258107; wasm 36.7 held in 48 modules, 93.2 alive
    1231 MB by size class in 3475619 allocations: 16384 x 31187, 65536 x 4098, 262144 x 545, 32 x 1567222, 48 x 610321, 524288 x 36, 96 x 191192, 8192 x 1666, 12288 x 1089, 64 x 201302
collected: resident 1554 MB: the bottle 462, malloc and the heaps 932, machine code 119, the rest 40; JS heap 55 live of 409, extra 86851; wasm 36.7 held in 48 modules, 37.1 alive
    998 MB by size class in 1987656 allocations: 16384 x 26953, 65536 x 3402, 262144 x 413, 32 x 580521, 96 x 177295, 12288 x 1006, 48 x 244641, 14336 x 791, 2560 x 4104, 1280 x 8157
its modules let go of: resident 1487 MB: the bottle 462, malloc and the heaps 866, machine code 118, the rest 40; JS heap 52 live of 360, extra 86851; wasm 0.0 held in 0 modules, 2.0 alive
    935 MB by size class in 1613389 allocations: 16384 x 24162, 65536 x 3390, 262144 x 410, 96 x 168050, 12288 x 992, 14336 x 789, 32 x 329090, 2560 x 4009, 1280 x 8006, 112 x 85321
the price of 35.1 MB of wasm let go of: 66 MB of malloc (1.9 a byte), 1 MB of machine code (0.0 a byte)
```

From `node tools/run/jsc-owners.mjs --bun <bun 1.5.0 from npm> --bundle doom3 --calls 340000 --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground', Doom 3's demo as its level begins, on 22530b96b with Cellar e1c50ba5, a 4-core Linux VM, 2026-12-24 (the checkout's path shortened)`. Three readings at one place of the program. From `as it stopped` to `collected` is garbage; from there to `its modules let go of` is what the translated code cost, which the last line gives a byte of wasm. The parts of a reading add up to what is resident. `alive` far over `held` is modules a relink replaced and nothing collected. Extra is what JavaScriptCore counts as alive outside its heap and puts its collections off by: twice the bottle at rest, and once more for every older length of it something still holds. Two arms are compared at the same --calls, never at the same second; one run differs from the next by some 50 MB. No page, no network and no GPU are in it, and Linux is not macOS.

### What does a WebKit, a Safari on a Mac too, hold of wasm: code that better code took the place of while a thread sleeps, and a record for each constant?

[`run/replaced-code.mjs`](run/replaced-code.mjs): `node tools/run/replaced-code.mjs [code | records] [--runs 1] | --serve [--port 8123]`

```
machine code at the end, MB: 0.2 alone, 8.7 beside: replaced code is kept while a thread sleeps
private memory at the end, MB: 54.0 locals, 94.3 constants: a constant has a record
```

From ``node tools/run/replaced-code.mjs code`, then `records`, in WebKitGTK 2.52.6 on Linux`. 48 modules of 10 functions, 8 MB of first code, each let go of. Alone, all of it is freed. With one worker asleep in Atomics.wait it stays: no thread of a page may go without a collection of its own. The second page holds two modules of one length, 8 million instructions each: 38 MB apart are five bytes a constant, and none is an engine that keeps no record of it.

### How much memory does a program's tab take in WebKit, Safari's engine, without a Mac: over time, of what, and whose JavaScript heap grows?

[`run/webkit.mjs`](run/webkit.mjs): `node tools/run/webkit.mjs <program.exe | bundle-id> [--dist DIR] [--seconds 180] [--every 5] [--args '...'] [--memory MB] [--executors 1] [--cork JSON] [--gc] [--json] [--browser webkit|chrome] [--stands S] [--simd-interpreted]`

```
Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15
   20 s    820 MB, frame 34
   40 s   1069 MB, frame 185
   60 s   1191 MB, frame 196
   80 s   1347 MB, frame 229
  100 s   1373 MB, frame 249
  120 s   1419 MB, frame 322
  141 s   1548 MB, frame 359
  161 s   1625 MB, frame 413
  181 s   1752 MB, frame 601
at the end, MB: machine code 174, files 145; unnamed, by the size of the mapping: over 256 MB (the bottle) 422, 16 to 256 113, 1 to 16 336, under 1 564
the program's memory: 421 MB in, 124 of it pages of zeros; its disk: 468 MB written, 520 read
wasm held: not measured
heap 0x7fe6e368c0f8: 47 collections, 18 full; 61.4 MB of cells alive at the last full one, 110.9 made between two at the most; pauses 1015 ms in all, 107 the longest
heap 0x7fe662bbd0f8: 28 collections, 13 full; 26.8 MB of cells alive at the last full one, 79.2 made between two at the most; pauses 535 ms in all, 43 the longest
heap 0x7fe6452140f8: 141 collections, 61 full; 5.1 MB of cells alive at the last full one, 72.2 made between two at the most; pauses 2717 ms in all, 112 the longest
heap 0x7fe6e34000f8: 2 collections, 1 full; 1.1 MB of cells alive at the last full one, 1.6 made between two at the most; pauses 5 ms in all, 2 the longest
heap 0x7fe6e36ac0f8: 2 collections, 1 full; 0.6 MB of cells alive at the last full one, 0.5 made between two at the most; pauses 2 ms in all, 1 the longest
no losses
```

From `node tools/run/webkit.mjs doom3 --seconds 180 --every 20 --dist <549f04d74's> --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground' --gc, Doom 3's demo in its first level, a bottle of 512 MB, WebKitGTK 2.52.6, the minified dist of 549f04d74 with Cellar e1c50ba5, a 4-core Linux VM, 2026-12-25; the page answered after the tool had stopped waiting for its wasm, which it now waits longer for`. Until 2026-12-25 every run had the SIMD interpreter on, now --simd-interpreted: figures from before are to be compared with runs that ask for it. The rows are the page's process, resident, with the frames the program has shown. The last reading is taken apart by what its mappings are: WebKit's allocator names none, so what is not a file, machine code or the bottle goes by the mapping's size; the JavaScript heaps, wasm's own tables and the engine's notes on our code are all in it. A byte of wasm held costs the tab some 3.9 in a game (webkit-holds.mjs), 2.6 compiled and never run, 7.5 where all of it is hot. The program's memory is told apart: a page of zeros in it costs what any page does, and WebKit writes them itself over all that a memory grows by. With --gc a heap is a thread: the log has a line for a collection that was, none for one that does not come, so what was made since the last is in neither figure: the engine puts a collection off by the length of every buffer alive. The run asks our engine for nothing until its last reading is taken. Switches of the engine go by the environment (JSC_useDFGJIT=0, JSC_useOMGJIT=0; without JSC_useBBQJIT the modules do not compile). Not in it: WebGPU, the GPU's process, a disk's speed (its files are the tool's, hundreds of times slower than Chrome's own), and how macOS compresses pages. Two runs differ by some 150 MB, and by how far the program came: set the frames beside.

### What does each thread of a program's tab in WebKit do, by time: translated code by its tier, the interpreter, a function of ours, and what of the engine runs under that function?

[`run/webkit-samples.mjs`](run/webkit-samples.mjs): `node tools/run/webkit-samples.mjs <program.exe | bundle-id> --symbols DIR [--seconds 60] [--windows 20-30,45-60] [--from r3ee0000-r4300000 --for 11.5] [--under NAME] [--args '...'] [--dist DIR] [--memory MB] [--top 15] [--times 50] [--threads 3]`

```
Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15
from 15.4 to 26.9 s, a sample each 20 ms
thread 32764: 474 samples
    165  34.8 %  translated code, OMG
    141  29.7 %  our JavaScript
     71  15.0 %  the interpreter
     50  10.5 %  translated code, BBQ
     26   5.5 %  other wasm: .wasm-function[]
     11   2.3 %  the engine alone
     10   2.1 %  other wasm: .wasm-function[r*-copies]
 our functions:
     11   2.3 %  enterAbove#Byr8nS
      9   1.9 %  ask#CgKePR
      9   1.9 %  entryOf#A0BsL2
      5   1.1 %  halveCounts#ElaGvc
      4   0.8 %  crc32#AAZ2v7
      4   0.8 %  run#Cw5xlt
      4   0.8 %  applyBuilt#BXaboJ
      3   0.6 %  (no name)#BOHPoc
 under runSlice:
      1   0.2 %  InlineCache: get_by_id_slow > operationGetByIdGaveUp (JITOperations.cpp:520) > get (JSCJSValueInlines.h:357) > getPropertySlot (JSCJS
      1   0.2 %  InlineCache: get_by_id_slow > operationGetByIdGaveUp (JITOperations.cpp:520) > get (JSCJSValueInlines.h:357) > getPropertySlot (JSCJS
no losses
```

From `node tools/run/webkit-samples.mjs doom3 --symbols DIR --seconds 35 --from r3ee0000-r4300000 --for 11.5 --under runSlice --top 8 --threads 1 --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground' on a build with names of dev ddb230591, Cellar ea3a2026, WebKitGTK 2.52.6, 4 cores, 2026-12-25; lines cut at 150`. A sample is a thread that ran or was ready to: 575 samples is a full core for these 11.5 s, and what is missing slept. The share of a function is its own time with the engine's under it, not its callees'; one the compiler took into a caller wears the caller's name, as performance.now() did under runSlice. `under` gives the engine's stack from our function down: get_by_id_slow there is a property lookup whose cache gave up, WasmThunk is only the way into wasm. A few samples show that a thing is there, not how long it takes.

### Whose is the memory of a program's tab in WebKit, by the function that asked for it: our JavaScript, its compilers, wasm's records, machine code?

[`run/webkit-holds.mjs`](run/webkit-holds.mjs): `node tools/run/webkit-holds.mjs <bundle-id> --symbols DIR [--seconds 180] [--args '...'] [--dist DIR] [--memory MB] [--cork JSON] [--places 3] [--stacks FILE]`

```
Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15
at 182 s, frame 579, with the system's malloc
the program's memory 433.2 MB, 125.1 of it zeros; files 254.4, the ledger's own among them
asked of malloc (counted exactly: 1063.9): 1045.3 MB
  370.3 MB    45116  JavaScript: the heap's cells
                       271.7  tryMemalign < JSC::MarkedBlock::tryCreate
  123.9 MB    30967  wasm: interpreter, a function's metadata
                       121.2  VectorBuffer < Vector
  117.9 MB    44077  wasm: module, its description and bytes
                       107.4  reserveCapacity < expandCapacity
  111.6 MB   988009  JavaScript: other
                        39.3  tryZeroedMalloc < JSC::JSArrayBufferView::ConstructionContext::ConstructionContext
   95.9 MB   259927  JavaScript: FTL, a compile's own
                        77.9  create < FixedVector
   54.4 MB   247350  JavaScript: a function's bytecode and profile
                        22.9  JSC::UnlinkedMetadataTable::finalize < JSC::UnlinkedCodeBlockGenerator::finalize
   33.8 MB   202516  wasm: OMG, a compile's own
                         7.5  expandCapacity < appendSlowCase
   32.5 MB   127563  JavaScript: DFG, a compile's own
                        13.0  createFromVector < FixedVector
   32.2 MB    67265  the page (WebCore, WebKit)
                        13.7  VectorBuffer < Vector
   16.9 MB    23869  wasm: BBQ, a compile's own
                        14.7  create < FixedVector
   13.9 MB     6932  JavaScript: array buffers
                        11.2  tryMalloc < JSC::ArrayBufferContents::tryAllocate
   10.7 MB    29484  JavaScript: baseline, a compile's own
                         5.3  JITCodeMap < finalize
    6.6 MB    35987  wasm: BBQ, kept of a function
                         4.2  create < JSC::Wasm::BBQCallee::addJumpTable
    6.3 MB    77982  JavaScript: inline caches
                         5.3  JSC::InlineCacheHandler::createPreCompiled < JSC::InlineCacheCompiler::compileOneAccessCaseHandler::$_0::operator_
    4.3 MB    47820  JavaScript: shapes of objects
                         1.7  zeroedMalloc < zeroedMalloc
    2.9 MB    18201  wasm: interpreter, a compile's own
                         2.4  create < JSC::Wasm::IPIntPlan::compileFunction
    2.6 MB     2392  JavaScript: the collector's own
                         1.7  create < JSC::WeakSet::addAllocator
    1.8 MB    48145  JavaScript: source and its parse
                         1.1  createUninitializedInternalNonEmpty < createInternal
    1.5 MB     5002  wasm: a module's functions list
                         1.0  create < FixedVector
    1.3 MB    33935  wasm: instances and their JavaScript objects
                         0.6  tryMalloc < tryMalloc
    1.2 MB     5365  the page's libraries
                         0.3  sk_malloc_flags < libfreetype.so.6.20.1
    0.8 MB    30053  wasm: a compiler, a compile's own
                         0.7  createWithoutCopying < create
    0.8 MB     8430  wasm: OMG, kept of a function
                         0.7  createFromVector < JSC::Wasm::OptimizingJITCallee::setEntrypoint
    0.6 MB    15164  wasm: module, a compile's own
                         0.4  tryMalloc < tryMalloc
    0.5 MB        1  wasm: tables
                         0.5  JSC::Wasm::Table::grow < JSC::JSWebAssemblyTable::grow
    0.1 MB     1794  messages between WebKit's processes
                         0.1  WorkQueueBase < IPC::Connection::Connection
    0.1 MB      513  JavaScript: regular expressions, a compile's own
                         0.1  reserveCapacity < appendVector
    0.1 MB        1  wasm: memory
                         0.1  call_once < JSC::BufferMemoryHandle::nullBasePointer
machine code: 182.7 MB
  108.6 MB     3679  wasm: BBQ, a compile's own
                       108.6  JSC::Wasm::BBQPlan::work < JSC::Wasm::Worklist::Thread::work
   31.3 MB     1415  wasm: OMG, a compile's own
                        31.3  JSC::Wasm::OMGPlan::work < JSC::Wasm::Worklist::Thread::work
   28.2 MB     7586  JavaScript: baseline, a compile's own
                        28.2  JSC::JIT::compileAndLinkWithoutFinalizing < JSC::BaselineJITPlan::compileInThreadImpl
    6.5 MB     3486  JavaScript: FTL, a compile's own
                         6.1  JSC::FTL::compile < JSC::DFG::Plan::compileInThreadImpl
    6.5 MB     3598  JavaScript: DFG, a compile's own
                         6.5  JSC::DFG::SpeculativeJIT::compileFunction < JSC::DFG::Plan::compileInThreadImpl
    0.6 MB     3496  wasm: thunks in and out
                         0.5  JSC::Wasm::wasmToJS < JSC::Wasm::EntryPlan::generateWasmToJSStubs
    0.6 MB     2489  JavaScript: other
                         0.4  operationCompileOSRExit < code]
    0.2 MB      223  JavaScript: regular expressions, a compile's own
                         0.2  JSC::Yarr::YarrGenerator::compile < JSC::Yarr::jitCompile
    0.1 MB     1036  JavaScript: inline caches
                         0.1  JSC::InlineCacheCompiler::compile < JSC::StructureStubInfo::addAccessCase
    0.0 MB       25  the page (WebCore, WebKit)
                         0.0  WebCore::SelectorCompiler::SelectorCodeGenerator::compile < WebCore::SelectorCompiler::compileSelector
    0.0 MB        7  wasm: types
                         0.0  JSC::Wasm::FunctionSignature::jsToWasmICEntrypoint < jsCallICEntrypoint
    0.0 MB        3  wasm: a compiler, a compile's own
                         0.0  call_once < createJSToWasmJITShared
    0.0 MB       14  JavaScript: a function's bytecode and profile
                         0.0  JSC::LLInt::generateThunkWithJumpToPrologue < call_once
no losses
```

From `node tools/run/webkit-holds.mjs doom3 --symbols DIR --seconds 180 --dist <549f04d74's> --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground' --places 1, the run of webkit.mjs's sample again, 2026-12-25`. Rows are what was asked for and is held at one moment, the process standing still; the first line's exact count checks the estimate, small pieces being drawn. The system's malloc keeps about as much again for itself, which is not in the table and not Safari's; the run goes slower for it, so compare tables with tables, never with webkit.mjs's megabytes. `a compile's own` holds much that stays after the compile (stack maps, exits): the allocation is told by who made it, not by who keeps it. The heap's cells are blocks, live cells and dead alike. A thread is the one that asked, not the one it serves: what the compilers' threads hold is of a worker's code. The pool of machine code is told by its resident pages, beside the pieces in it. Of the array buffers some are the stand-in card's. Two runs reach different places of the program: set the frames beside.

### What garbage does our JavaScript make in WebKit, by thread and by the place in our code that makes it, over a stretch of a run?

[`run/webkit-made.mjs`](run/webkit-made.mjs): `node tools/run/webkit-made.mjs <program.exe | bundle-id> --symbols DIR [--seconds 240] [--windows 60-95,180-235] [--args '...'] [--dist DIR] [--memory MB] [--cork JSON] [--names DIR] [--top 30] [--rows FILE] [--run FILE]`

```
Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15
at 244 s, frame 2162; MB made in all, from 60 to 95 s, from 180 to 235 s, rows
thread 6051: 786.0 MB; 15328 times a buffer that was there told its length again, last here
  255.9   38.5   20.4    3284  butterfly      formAll < formBatch < (no name)
   25.2    3.7    2.0    3403  array          (not compiled yet: no entry known)
   14.3    0.7    0.1    1102  butterfly      _RegionEmitter < emitRegion < (no name)
   12.7    0.5    0.3     116  typed array    take < encode < toBytes
   10.5    0.6    0.1     969  butterfly      emit < emitRegion < (no name)
    9.0    0.0    0.0     112  typed array    roomFor < (no name) < readHot
    8.8    0.6    0.0     800  object         _RegionEmitter < emitRegion < (no name)
    8.1    1.5    0.5     694  scope          emitForm < emitX87 < emitInstructions
thread 6012: 1727.6 MB; 24660 times a buffer that was there told its length again, last here
  496.3  334.8    0.0    3993  array          ask < read < read
  461.4    1.3    0.0    3827  typed array    write < write < write
   17.7    0.0    0.0      41  butterfly      missAt < run < runSliceInside
   15.3    0.9    0.2     520  butterfly      cover < onWorkerResults < (no name)
   11.4    0.6    0.1    1124  butterfly      applyBuilt < place < publishOn
    9.9    0.0    0.0    6626  function       (not compiled yet: operationDefaultCall)
    9.3    3.0    0.0     401  butterfly      askOf < finishBatch < formOn
    8.3    0.0    0.8     408  butterfly      finishBatch < formOn < translateNow
no losses
```

From `BOTTLIFY_READABLE=1 build of 898f24f18 with Cellar ea3a202, Doom 3's demo in its first level, --seconds 240 --windows 60-95,180-235, a bottle of 512 MB, WebKitGTK 2.52.6 on a 4-core Linux VM, 2026-12-25; the first eight rows of the first two threads kept`. The columns are MB made in the whole run and in each window asked, and how many times the heap was told. What is made is not what is held: a collection may have taken it since (webkit-heaps.mjs says what is there). `array`, `typed array` and `butterfly` are the bytes of arrays and properties, `object`, `scope` and `function` the cells. A heap is told as a free list runs out, some KB at a time, so sums hold and a line of a few rows may not. `a count alone` is a buffer told its length again as another view is made on it: no memory, but it brings the next collection nearer, so it stands apart and out of the sum. `(not compiled yet)` is made by code the engine still interprets, which has no name here. A build with names makes `arguments` where a minified one does not, so judge by the shipped build with `--names`: the dist of the same tree built with BOTTLIFY_SOURCE_MAPS=1, whose functions are then told by file and line; two functions of one text are told by both. The run goes slower for the ledger: compare tables with tables. It needs this very build of the engine, 2.52.6 for x86-64, and says so of another.

### How large is each worker's JavaScript heap in a WebKit tab, and what is alive in it, by class - without a switch and without asking the engine?

[`run/webkit-heaps.mjs`](run/webkit-heaps.mjs): `node tools/run/webkit-heaps.mjs --pid N [--symbols FILE.debug] [--top 12]`

```
heap 7fb2fd684000  1405 blocks, 21.9 MB resident; alive: objects 14.3, their fields 1.2; not marked: objects 2.7; blocks with nothing told 0.2
   3.3 MB   27142  FunctionExecutable
   2.1 MB   23352  UnlinkedFunctionExecutable
   1.6 MB    8701  JSCellButterfly
   1.2 MB   24554  JSFinalObject
   1.1 MB   24596  Structure
   1.0 MB    4847  FunctionCodeBlock
   1.0 MB    4548  UnlinkedFunctionCodeBlock
   0.9 MB   28931  JSArrowFunction
heap 7fb266cfc000  173 blocks, 2.7 MB resident; alive: objects 1.1, their fields 0.3; not marked: objects 0.2; blocks with nothing told 0.1
heap 7fb282b99000  159 blocks, 2.3 MB resident; alive: objects 1.2, their fields 0.0; not marked: objects 0.2; blocks with nothing told 0.1
heap 7fb2fd400000  128 blocks, 1.8 MB resident; alive: objects 0.8, their fields 0.1; not marked: objects 0.2; blocks with nothing told 0.1
heap 7fb2fd6a4000  94 blocks, 1.4 MB resident; alive: objects 0.5, their fields 0.0; not marked: objects 0.2; blocks with nothing told 0.1
```

From `window.exe idle 15 s in WebKitGTK 2.52.6, dev c898c71ff, Cellar 70ff01c5, minified, a bottle of 512 MB, one executor; --top 8, the classes of the first heap alone kept; 2026-12-25`. One heap a machine, a worker's or the page's, the largest first. Resident is what its blocks take; the difference to what is alive is room the engine keeps. Fields are arrays and properties, whose owner is not told. FunctionExecutable and UnlinkedFunctionExecutable are functions loaded, called or not; FunctionCodeBlock those called. The pid is the tab's (WebKitWebProcess); the symbols are the distribution's debug package of the same version (Ubuntu: ddebs.ubuntu.com, libjavascriptcoregtk-6.0-1-dbgsym). What lies outside the heaps - malloc, source text, wasm - is not here.

### What does a WebKit tab keep for each of our functions its optimising compilers have compiled - by thread, by part of the project, by function - and how much of it is of code replaced since?

[`run/webkit-functions.mjs`](run/webkit-functions.mjs): `node tools/run/webkit-functions.mjs --pid N --symbols FILE.debug [--dist DIR] [--top 20] [--rows FILE]`

```
FTL: 1851 functions, 56.89 MB, of it machine code 0.61 and beside the functions 9.80; of replaced code 5.27 in 61; 67684 exits
 by heap
  38.10 MB  1263  7faf4c001350  44166 exits x 64 variables
  17.89 MB   547  7faf2c001350  22281 exits x 58 variables
   0.73 MB    34  7faf10001350  976 exits x 50 variables
   0.16 MB     7  55e8f92ae570  261 exits x 38 variables
 by part
  12.14 MB   266  7faf2 src/layers/graphics/opengl  14795 exits x 62 variables
   6.16 MB   138  7faf4 src/layers/graphics/opengl  7031 exits x 68 variables
   5.47 MB   204  7faf4 (no file)  6913 exits x 56 variables
   4.75 MB   205  7faf4 ../../../cellar-7dcf/src  6140 exits x 52 variables
   3.84 MB   159  7faf4 ../cork/src  4623 exits x 60 variables
 by function
   5.44 MB   200  7faf4 (no name)  6875 exits x 56 variables
   1.60 MB     2  7faf4 runSliceInside src/layers/cpu/internal/cork-host.js  1124 exits x 135 variables
   1.58 MB    75  7faf2 (no name)  2065 exits x 52 variables
   1.08 MB     2  7faf4 account2 src/layers/kernel/internal/threads.js  858 exits x 117 variables
   1.06 MB     2  7faf2 record src/layers/graphics/opengl/gpu.js  745 exits x 135 variables
   0.60 MB     1  7faf2 submit src/layers/graphics/opengl/gpu.js  440 exits x 128 variables
DFG: 4488 functions, 31.96 MB, of it machine code 3.45 and beside the functions 2.71; of replaced code 8.20 in 924
 by heap
  20.91 MB  2963  7faf4c001350
   9.56 MB  1320  7faf2c001350
 by part
   4.36 MB   584  7faf4 ../../../cellar-7dcf/src
   4.26 MB   464  7faf2 src/layers/graphics/opengl
   2.96 MB   493  7faf4 (no file)
 by function
   2.52 MB   460  7faf4 (no name)
   1.43 MB   227  7faf2 (no name)
   0.53 MB    71  7faf2 (name not found)
```

From `Malloc=1 node tools/run/webkit.mjs doom3-demo --dist DIR --seconds 200 --memory 512 --args '+map game/demo_mc_underground', asked at 150 s with --top 25, a BOTTLIFY_READABLE=1 build of 99488ebe99 with Cellar 7dcf5c2, WebKitGTK 2.52.6 on a 4-core Linux VM, 2027-01-01; the first rows of each table kept`. A heap is a thread's machine, its first letters beside each row. FTL keeps, for every place where its code may leave for slower code, where each variable of the function is: a function weighs its exits times its variables, by the layout and by 107 bytes an exit besides that `webkit-holds.mjs` gave over 75,617 of them. Held against that tool's own count, another run: 76,042 exits to 75,617, 52 MB to 63. DFG's is the record and what it points at itself, so a floor: 24 MB to 40. `of replaced code` is what a function no longer runs and a collection would take. Machine code is not here (`webkit-holds.mjs`), nor the interpreter's records. A name is the engine's, held to the build's text at the function's place: `(name not found)` is one the text there does not declare (23 of 1851, 0.3 MB), and `(no name)` an arrow function without one; neither has a file. Before 2027-01-01 the tool gave a function the name of its neighbour: lists of that time are right by file and wrong by function. The run is an engine with the system's malloc: its size is not to be compared with others. The symbols are of this very build (Ubuntu: ddebs.ubuntu.com, libjavascriptcoregtk-6.0-1-dbgsym).

### How does a dialog's text look on 32 and on 8 bits as the engine draws it, beside smoothed glyphs laid on whole pixels and a plain cut; and does any letter lose its ink unsmoothed?

[`run/text-look.mjs`](run/text-look.mjs): `node tools/run/text-look.mjs [--out DIR]`

```
Tahoma 8               today   0.60 (H) 0.98  -
Tahoma 8               cut     0.00 (i) 1.04  il
MS Sans Serif 8        today   0.73 (x) 0.99  -
MS Sans Serif 8        cut     0.00 (i) 1.03  ilj
300 glyphs drawn the first time: unsmoothed 4.6 times what smoothed ones take (1.8 to 5.1)
```

From `node tools/run/text-look.mjs, headless Chromium 1243 on Linux with the Liberation faces standing in, 2026-12-24`. A letter's ink unsmoothed over its ink smoothed: 1 is all of it, 0 a letter that is gone, and the last column the letters left with less than half. `today` is the engine's own, laid on whole pixels and cut; `cut` the browser's glyph cut where it lies. It ends with 1 where `today` leaves a letter less than half. The pictures lie in DIR, `-x4` four times as large: black on white, white on blue, grey on a button's face. The faces are the browser's own, so the answer is that machine's: run it on Windows for Tahoma itself. A glyph is drawn once and kept, so the ratio is of a first drawing.

### What does handing a batch to an idle worker cost in the browser: a post with its buffer transferred, or bytes in shared memory and Atomics.notify to an Atomics.waitAsync?

[`run/wake-latency.mjs`](run/wake-latency.mjs): `node tools/run/wake-latency.mjs [--n 400] [--rounds 6]`

```
post: medians of runs: send 50.0 50.0 50.0 55.0; arrival 179.9 199.7 220.2 215.1
post64: medians of runs: send 50.0 50.0 55.0 55.0; arrival 200.2 189.9 195.1 204.8
ring: medians of runs: send 25.0 25.0 25.0 30.0; arrival 154.8 149.9 150.1 145.0
```

From `node tools/run/wake-latency.mjs --n 400 --rounds 4, headless Chromium 1243, a 4-core Xeon VM at 2.10 GHz under load ~2, 2026-11-26`. Microseconds, each run's median over 400 batches, the runs in the order they ran: send is the sender's cost of handing one batch over, arrival the time until the reader had it on the clock both read. A transferred buffer costs the same at 2 and 64 KiB; the ring's notify costs half the post and arrives some 50 us sooner. The clock's resolution in a cross-origin-isolated page is 5 us, so the send figures are steps of it.

### What does a tab of Safari hold: an empty page, the engine's page, a small program, a game's menu and its level?

[`run/safari-memory.mjs`](run/safari-memory.mjs): `node tools/run/safari-memory.mjs [<bundle-id>] [--memory 512]`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/safari-memory.mjs [<bundle-id>] [--memory 512]` and put what it prints here.

### At which megabyte of our own ledger, and at which stage of a load, does a phone close the tab, by build and settings, with nobody looking? Its page plays a queue of runs by itself and tells a line a second

[`run/phone-stand.mjs`](run/phone-stand.mjs): `node tools/run/phone-stand.mjs QUEUE.json [--bundles bundles] [--port 8099] [--out DIR] [--fake-gpu]`

```
gdi 1: fallen, first frame at 8 s; told 264 MB: memory 264 (cache 1), modules 0, card's buffers - and textures -
gdi 2: done, level at 12 s; told 264 MB: memory 264 (cache 1), modules 0, card's buffers - and textures -
```

From `headless Chromium 159 on Linux, the gdi frames program, its first page crashed over CDP, 2026-12-25; no phone yet`. `fallen`: the browser closed the tab, after the line told. `left`: by hand or in the background, and it is run again. `no level`: it did not begin to play in `loadMost` seconds. `told` is what our engine says it holds, not what the phone counts: the difference is the browser's own. `-`: that build or that moment did not say. Staging and the card's memory by holder are only in a build made with --diagnostics. A line a second: what was made in the last second before a fall is not in it. `timers silent`: how long a thread of the engine did not come back to its event loop, 0.1 to 0.3 s in Chrome with Doom 3 in its level.

### Play a bottle from this checkout, with nothing else set up

[`run/play.mjs`](run/play.mjs): `node tools/run/play.mjs <bundle-id> (then open the page it prints)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/run/play.mjs <bundle-id> (then open the page it prints)` and put what it prints here.

### Do Wine's conformance tests pass in the engine?

[`run/wine-tests.mjs`](run/wine-tests.mjs): `npm run wine-tests -- <dll>[:<test>]... [--x64] [--browser [--on-page] | --engine jsc|v8] [--baseline FILE] [--translate-first tested|played]`

```
winetest build 8233e7e4bd1561efabb57705300cf413f03c2f64, i386, 2 at a time, 120 s each
  kernel32:sync                fail            executed 357048 failures     1   10.9 s
```

From `node tools/run/wine-tests.mjs kernel32:sync`. One row a test: how it ended, the checks it executed and those that failed, and its time; report.md beside it groups the failing lines and, with --baseline, says what got worse.

### Where do the Visual C++ runtimes' own load checks let a program run, against Windows?

[`run/vcredist-matrix.mjs`](run/vcredist-matrix.mjs): `node tools/run/vcredist-matrix.mjs [--fetch] [--out DIR]`

```
ok   vc80-crt: external program.manifest; the runtime and its manifest beside the program -- Windows runs, engine runs
ok   vc80-crt: LoadLibrary, embedded manifest; the runtime and its manifest beside it -- Windows runs, engine runs
ok   vc80-crt: the runtime installed: only in system32, the store presents it -- Windows runs (as with the redistribut
ok   vc80-crt: no manifest at all; the runtime beside the program -- Windows R6034, engine runs
ok   vc80-crt: LoadLibrary, no manifest at all; the runtime beside the program -- Windows R6034, engine runs
```

From `node tools/run/vcredist-matrix.mjs --fetch (21 rows, 0 DIFF)`. A row a runtime and a deployment layout: what Windows does and what the engine did; DIFF marks a row where they part, "by decision" one the engine answers itself on purpose.

### What does a phone's browser keep, which wasm tail call takes its page down, do draws go wrong as the buffers they read are written about their submit, what does a wasm memory's length cost beside what is written in it, is a function with v128 locals compiled at its first call and has its interpreter the widening multiply, what does a draw's second setBindGroup cost the thread, what does its graphics process keep of objects let go of, which order of a staging buffer's life does it refuse, does a long pass keep its stencil reference, what does it keep of a page whose tab is closed, what does it keep of a run of the engine's and which part of the run holds it, what does it hold beyond the bytes we count, by kind of texture and buffer, is a deflated block unpacked faster by the engine's own code or by the platform's, which of the Atomics' operations does its last compiler leave out, and which way of replacing a file leaves its copy on the disk for good?

[`run/webkit-probe/tail-calls.html`](run/webkit-probe/tail-calls.html): `open tools/run/webkit-probe/tail-calls.html, storage.html, buffer-order.html, index-order.html, memory-length.html, simd-locals.html, simd-extmul.html, bind-groups.html, gpu-held.html, staging-rules.html, stencil-reference.html, tab-closed.html, engine-held.html, inflate.html, write-drafts.html, gpu-set.html or byte-atomics.html from the launcher on the phone; memory-length.html, simd-locals.html, simd-extmul.html, bind-groups.html, staging-rules.html, stencil-reference.html, tab-closed.html, inflate.html, gpu-set.html and byte-atomics.html open as files too, and byte-atomics.js runs in a shell (jsc, bun, node)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `open tools/run/webkit-probe/tail-calls.html, storage.html, buffer-order.html, index-order.html, memory-length.html, simd-locals.html, simd-extmul.html, bind-groups.html, gpu-held.html, staging-rules.html, stencil-reference.html, tab-closed.html, engine-held.html, inflate.html, write-drafts.html, gpu-set.html or byte-atomics.html from the launcher on the phone; memory-length.html, simd-locals.html, simd-extmul.html, bind-groups.html, staging-rules.html, stencil-reference.html, tab-closed.html, inflate.html, gpu-set.html and byte-atomics.html open as files too, and byte-atomics.js runs in a shell (jsc, bun, node)` and put what it prints here.

### Is the guest's code more than 4 % faster or slower with one tree than with another, in a game, on a machine whose own speed drifts (a cloud one)? Less than that, the engine's own part of a frame and the card's time it does not tell.

[`run/speed-pair.mjs`](run/speed-pair.mjs): `node tools/run/speed-pair.mjs <bundle-id> --a TREE --b TREE [--rounds 1] [--from 150] [--for 120] [--b-cork JSON] [--json] [-- game.mjs flags]`

```
guest time an instruction, quickest tenth of frames, B against A: +5 %
the same, quickest quarter, B against A: +4 %
median frame, B against A: not told apart
instructions of the median frame, B against A: not told apart
B's CODE IS SLOWER, +5 % an instruction
```

From `node tools/run/speed-pair.mjs doom3 --b-cork '{"looseStacks":false}' -- --memory 512 --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground', Doom 3's demo over dev 60891ccfb, one round, Chrome 159 headless on a 4-core cloud VM (Xeon 2.10 GHz), 2026-12-25`. The last line is the answer; a difference it cannot tell has no number, and is not to be read as none. Six rounds of one tree against itself gave at most 1.1 % in the quickest tenth and 2.7 % in the quarter, where six runs apart gave 12 and more; crossTailCalls false read +100 %, looseStacks false +5 %, checkReads true and callTargets false nothing. The median frame is on the edge (5 % of one tree against itself) and never the answer alone.

### At which quantum does a race between a program's threads show - every time, so it can be hunted?

[`run/quantum-sweep.mjs`](run/quantum-sweep.mjs): `node tools/run/quantum-sweep.mjs <program.exe> [--args S] [--file HOST=GUEST]... | --game <bundle-id> --count REGEX [-- game.mjs flags]  [--quanta N,N,...] [--count REGEX]... [--jobs N]`

```
quantum    20011  100308593 instructions  exit 0, ^wrong (\d+): 0
quantum    30011  100308593 instructions  exit 0, ^wrong (\d+): 0
quantum    50021  100308593 instructions  exit 0, ^wrong (\d+): 0
quantum    70001  100308593 instructions  exit 0, ^wrong (\d+): 0
quantum   100003  100308593 instructions  exit 0, ^wrong (\d+): 2
quantum   130003  100308575 instructions  exit 0, ^wrong (\d+): 1
quantum   170003  100308575 instructions  exit 0, ^wrong (\d+): 0
quantum   250007  100308575 instructions  exit 0, ^wrong (\d+): 1
quantum   500009  100308575 instructions  exit 0, ^wrong (\d+): 0
quantum  1000003  100308575 instructions  exit 0, ^wrong (\d+): 0

10 runs, outcomes: 3
  7 x exit 0, ^wrong (\d+): 0: --quantum 20011 repeats it
  1 x exit 0, ^wrong (\d+): 2: --quantum 100003 repeats it
  2 x exit 0, ^wrong (\d+): 1: --quantum 130003 repeats it
```

From `node tools/run/quantum-sweep.mjs modules/core/test/fixtures/archive.exe --args '|opens 500 20000 1' --file archive.iwd='C:\Game\archive.iwd' --count '^wrong (\d+)' (the archive as repeatable-run.itest.js makes it)`. A line a quantum: the instructions run and what the counts came to. Then each outcome once, with a quantum that gives it: that one is run a second time, and `came out OTHERWISE` (exit code 1) says the program does not repeat, so no line above can be relied on. Here two threads share an archive with no lock, and a wrong lookup shows at three quanta of ten. One executor and one process only.

### Does a browser's engine compute cork's translation as the processor does, cold and once it is hot? A page for Safari on a Mac or any other browser: the hardware corpora through the interpreter and translated code, each region called till the engine has compiled it at its best

[`run/webkit-probe/x86-corpus.mjs`](run/webkit-probe/x86-corpus.mjs): `node tools/run/webkit-probe/x86-corpus.mjs --serve, then http://localhost:8123/x86-corpus.html`

```
Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15, 4 cores
tree 007729b63, node v24.24.0, 5000 calls a region, 3 workers, NOT ALL CASES: every=40&workers=3

x86-corpus, exact: 654 cases, 639 judged, 0 diverged, 0 right here and wrong in node, 571 heated, 0 changed when hot, 0 in a NaN's bits alone; 0 are node's too; 10 s

x86-corpus, game: 654 cases, 639 judged, 0 diverged, 0 right here and wrong in node, 571 heated, 0 changed when hot, 3 in a NaN's bits alone; 1088 are node's too; 9 s

DONE: every case as the processor has it, and as node
```

From `WebKitGTK 2.52.6 with shared memory on, over the tree 007729b63 with this page, a 4-core Linux VM, 2026-12-25; the lines of the interpreter and of the floats left out`. Exact is code as the processor computes, judged by the answers of a real one; game is code as a program is given, which leaves out some of the x87's status on purpose, so it is judged by what node made of the same case. Heated: the cases one region runs whole, called 5,000 times, left 25 ms for the compiler and called 300 more, each call from the same state; changed when hot is a call that left other bytes than the first, and is the engine's compiler or cork's reliance on what wasm leaves open. A NaN's bits alone: which of two NaNs an addition answers with is the engine's choice in wasm, and V8 and JavaScriptCore both choose otherwise once the code is hot. A case is told by its number: ?corpus=x86-floats&way=exact&cases=5890 runs it alone. A page that dies in WebKitGTK with JSC_useWasmIPIntSIMD=1 is that engine's: its interpreter has no extmul and ends the process at the case of pmuludq, #760 (2.52.6, webkit-probe/simd-extmul.html).

### What is a game a person plays doing right now, on every worker of the run: console, phases, profile, memory, picture, sound?

[`live/live.mjs`](live/live.mjs): `node tools/live/live.mjs help | <command> [args]`

```
$ live.mjs phases 5 1 3
5.6 s:
process 3600 C:\App\Doom3.exe
  frames: 32 (5.7/s) shown - by the device 32, by the presenter 0; presents 32
  e0 (the process's own): its slices 1.08 s (19%), answering the others 0.81 s (14%), waiting for them 2.72 s (48%), between turns 1.11 s (20%); 37489 answers to 36344 crossings
  e1 over its 5.66 s: slices 0.00 s (0%), of them waiting for answers 0.00 s (0%); idle 0.00 s (0%) (a wait counted when it ends); 0 slices, 0 traps, 0 faults
  e2 over its 5.61 s: slices 4.79 s (85%), of them waiting for answers 1.77 s (32%); idle 0.99 s (18%) (a wait counted when it ends); 33 slices, 37331 traps, 0 faults
  last 16 placements (thread>executor): main>2 x16
  thread main: slices 5.25 s (93%), ready 0.00 s (0%), answers waited for 0.00 s (0%), host calls 0.68 s (12%); 37217 crossings, 718 M instructions
  thread thread-3: slices 0.34 s (6%), ready 0.00 s (0%), answers waited for 0.00 s (0%), host calls 0.03 s (0%); 1170 crossings, 19 M instructions
  call     849 ms  x36225    OPENGL32.dll!glDrawElements
$ live.mjs profile 5
engine                   busy  12%  guest   0%  wasm-to-js   0%  waiting   0%  gc  0.5%  of 5.3 s
log                      busy   0%  guest   0%  wasm-to-js   0%  waiting   0%  gc  0.0%  of 5.3 s
translator#1             busy   3%  guest   0%  wasm-to-js   0%  waiting   0%  gc  0.1%  of 5.3 s
process                  busy  99%  guest  16%  wasm-to-js   1%  waiting  54%  gc  0.2%  of 5.3 s
graphics                 busy  55%  guest   0%  wasm-to-js   0%  waiting   0%  gc  4.3%  of 5.3 s
executor#1               busy   0%  guest   0%  wasm-to-js   0%  waiting   0%  gc  0.0%  of 5.3 s
executor#2               busy  77%  guest  63%  wasm-to-js  29%  waiting  35%  gc  0.1%  of 5.3 s
translator#2             busy   0%  guest   0%  wasm-to-js   0%  waiting   0%  gc  0.0%  of 5.3 s
translator#3             busy   6%  guest   0%  wasm-to-js   0%  waiting   0%  gc  0.4%  of 5.3 s
$ live.mjs memory gc 6
process (thread 22980): 8 collections, objects 82 MB, old 82 MB, global 1697 MB of a limit of 1740 MB
executor#2 (thread 23004): 6 collections, objects 30 MB, old 30 MB, global 455 MB of a limit of 485 MB
engine (thread 10960): 20 collections, objects 26 MB, old 26 MB, global 678 MB of a limit of 683 MB
     2 x mc low memory notification (GC in old space requested), 29 ms paused (this command asked for them: its collectGarbage)
process 3600: the engine's own nudges in the window for code let go 0 (on its process's thread; an executor's are not counted)
```

From `live.mjs phases, profile and memory gc attached read-only to the shared launcher: Doom 3 (OpenGL) in its demo map on two executors, Chrome on the Parallels VM, 2026-12-03`. Attached commands need the shared browser; profile --file and diff read files. phases: frames are the presents the screen showed (by the device that owns the surface or by the presenter); e0 is the process's own executor, e1.. the others over their own clocks. Here main runs on e2, which spends a third of its slices waiting for answers, while e0 spends half the window waiting for e2: the thread crosses back about 7000 times a second, nearly all glDrawElements. profile: a line a worker, shares of its sampled time that overlap (a host call that waits is both); executors are executor-eN with their threads where the build names its workers, executor#n in attach order where it does not. memory gc: each thread by its worker; the engine's low memory notification collections are the ones the command asked for. In a view, self time is the function itself, inclusive with what it called; a stretch is time outside translated code.

### Whose is a thread's heap, by module of the source: compiled code, and the data its functions and variables hold?

[`read/heap-by-module.mjs`](read/heap-by-module.mjs): `node tools/read/heap-by-module.mjs <DIR/thread.heapsnapshot> --dist DIST [--top 25] [--diff <earlier.heapsnapshot>] [--within MODULE]`

```
  code KB   data KB  module
   9931.6    9666.0  all 1136
   2342.8    2733.4  (none)
    183.1     239.6  src/layers/audio/asi/mp3.js
     62.8     343.9  src/layers/bridge/internal/dispatch.js
    316.2      57.3  src/app.js
     54.1     299.2  src/system/layout.js
    294.8      32.7  src/layers/cpu/internal/cork-host.js
    179.5     146.0  src/layers/win32/module.js
      7.5     279.1  src/layers/graphics/opengl/glsl-library.js
```

From `the engine's thread of a program that only sleeps: thread-heaps.mjs none.exe --dist DIST --runs 1 --shown-there --concurrency 1 --snapshots DIR on a build made with --readable, headless Chrome 159 on SwiftShader, a 4-core VM, 2026-12-24`. Code is what V8 compiled and what it needs to compile again; data is everything else in the heap. What two modules hold alike is given to the nearer, so a small module can stand for a shared table: read a surprise with `--within`. `(none)` is V8's own and hidden classes. A readable build's heap is a tenth to an eighth larger than the shipped one's: take shares from here and totals from thread-heaps on the shipped build.

### What of a thread's heap is its code: machine code, bytecode, feedback and the rest, by kind, by module and by function?

[`read/heap-code.mjs`](read/heap-code.mjs): `node tools/read/heap-code.mjs <file.heapsnapshot> [--dist DIR] [--top 25] (run/thread-heaps.mjs --snapshots writes it; the build with its names: npm run build -- --readable)`

```
program.engine.heapsnapshot: 28.58 MiB of code data, 34351 functions, 453 scripts
   6.93  machine code, baseline (0.09 of no function)
   4.27  machine code, optimised
   3.76  TrustedByteArray (0.00 of no function)
   2.88  BytecodeArray
by module: all, optimised, baseline, bytecode, functions with bytecode of all
   1.65    0.00    0.01    0.54  155/155  (before any module)
   0.86    0.29    0.19    0.04  167/291  home/user/cellar/src/keeper.js
   0.72    0.16    0.24    0.05  215/348  src/layers/cpu/internal/cork-host.js
   0.57    0.02    0.28    0.07  220/276  cork/src/emit/region.js
by function: all, optimised, baseline, bytecode, letters of source
   0.47    0.00    0.00    0.14  2181940  (no name)  (before any module)
   0.38    0.00    0.00    0.16  6528651  (no name)  (before any module)
   0.20    0.00    0.12    0.03  31266  emitForm  cork/src/emit/x87.js
   0.17    0.00    0.00    0.00  1046  parseFrameHeader  src/layers/audio/asi/mp3.js
```

From `thread-heaps.mjs doom3 --concurrency 1 --fake-gpu --memory 512 --settle 150000 --snapshots DIR on a readable build of 68160993f with Doom 3's demo in game/demo_mc_underground, 667 frames shown, one run, headless Chrome 159 on a 4-core cloud VM, 2026-12-24`. MiB. A function's machine code, bytecode and what they need are counted to it, an inlined one's code to the function it was compiled into. "(before any module)" is the chunks' own top level, which runs once. The line ends are the instrument's: V8 counts them for a debugger, and the heap figure of thread-heaps.mjs is taken before.

### What does a worker's heap hold at a moment, what owns it (what would be freed with each owner), what grew between two moments, and what keeps a kind alive - not what was allocated?

[`read/heap-held.mjs`](read/heap-held.mjs): `node tools/read/heap-held.mjs <file.heapsnapshot> [--held PATTERN] [--top N] [--tree MB] [--diff <earlier.heapsnapshot>] [--path PATTERN] (game.mjs --heap-snapshot S[,S...] writes the engine worker's; --cpu-profile N --control PORT then /snapshot every worker's)`

```
game-2026-12-18T04-45-24-741Z-engine-255s.heapsnapshot: 2585824 objects, 738.18 MB shallow
by kind (shallow MB, count):
    633.08    148915  native
     23.62    170901  array
     13.71    621306  string
     13.36      9271  code:InstructionStream
      6.49     12062  code:BytecodeArray
top-level owners by kind (retained MB, count):
    602.65     21091  native
     20.68      3301  object:system / Context / scope
      5.95         1  {textures,lists,buffers,programs,glsl}
      5.71        70  object:Map
      5.51      2029  code:Code
owners (retained MB, the edge that first holds each: its kind), from 3.5 MB:
    738.18  : synthetic
    738.18    : synthetic
    506.00      backing_store: native
      5.95      9: {textures,lists,buffers,programs,glsl}
      5.56        textures: {objects,reserved,reserve,reserveRange,define}
      5.56          objects: object:Map
      5.56            table: array
      5.16      keep: closure:keep
      5.14        context: object:system / Context / scope @1525905
      4.44          watched: object:Map
      4.44            table: array
      3.94      entries: {add,entryOf,isSpecialised,noteStart,isBlocked}
      3.92        context: object:system / Context / scope @2472219
      3.65      1 / part of key (BlockState @1001095) -> value (Map @1001097) pair in WeakMap (table @1000215): object:Map
      3.65        table: array
      3.54      context: object:system / Context / scope @648181
      3.52        traced: object:Map
      3.52          table: array
grown since the earlier snapshot (shallow MB, count):
     -5.52       800  native
      1.24      4513  array
      0.20      3429  object:Float64Array
      0.19        90  code:InstructionStream
      0.17      3442  object:ArrayBuffer
held {watch,from,length}: 17618 (0.40 MB shallow), by what keeps them:
    17617  table<object:Map watched<object:system / Context / scope @1525905 context<closure:keyOf keyOf<object:system / Context / scope @1525905 context<closure:keyOf keyOf<object:system / Context / scope @1525905
        1  transition_info<code:AllocationSite value<code:FeedbackCell value<code:FeedbackCell value<code:FeedbackCell feedback_cell<closure: constructor<object shape
```

From `node tools/read/heap-held.mjs <engine-255s> --top 5 --tree 3.5 --diff <engine-190s> --held '^\{watch,from,length\}$' on two snapshots of the Doom 3 demo's engine worker in its level (bundle 3f84befac918afe335547b36, game.mjs --route --worker --graphics-worker --coi --memory 512 --heap-snapshot 190,255, dev 6c57f934d, Chrome headless on an 8 GB Mac, 2026-12-18)`. "by kind" is shallow bytes by class or a plain object's first keys (V8's own code by its kind, `code:BytecodeArray`); "native" is array buffers and wasm memory, not the JS heap, so the JS heap is the total less it. "top-level owners" adds up, by kind, what the roots alone hold and all it keeps; "owners" is the dominator tree from the roots down to owners retaining the threshold, each by the edge that first holds it (a context's variable, an object's property): here the GL model's textures, the GL ranges' write watches (`watched`), cork's entry hash. "grown" is by kind against the earlier snapshot: what keeps growing in play. Each "held" block is one kind the pattern names, by the chain of edges that keeps it (the nearest owner first). `--path '^Memory$'` prints instead the shortest way from the roots to each object of that name, a run's memory by this one: a memory of a run that is over is held by the last step that is not V8's.

### In a saved CPU profile, how much of its time did the thread work, wait in a spin, sleep in a wait, and stand idle, and what was the work made of?

[`read/thread-time.mjs`](read/thread-time.mjs): `node tools/read/thread-time.mjs [--work [--most N]] <file.cpuprofile>...`

```
game-2026-12-25T06-32-32-610Z-cpu-0.cpuprofile: WORK 92.1 %, garbage collector 0.8 %, waiting in a spin 0.0 %, asleep in a wait 0.3 % (the event loop 0.2 %), idle 6.8 %
game-2026-12-25T06-32-32-610Z-cpu-1.cpuprofile: WORK 4.7 %, garbage collector 0.2 %, waiting in a spin 0.0 %, asleep in a wait 1.5 % (reserve module.js:258 1.2 %, the event loop 0.3 %), idle 93.6 %
game-2026-12-25T06-32-32-610Z-cpu-2.cpuprofile: WORK 56.2 %, garbage collector 0.7 %, waiting in a spin 0.0 %, asleep in a wait 0.0 %, idle 43.1 %; no wait of ours is in it: it made none, or the page is built and its spins and sleeps are under WORK
```

From `game.mjs doom3 --worker --graphics-worker --fake-gpu --memory 512 --cpu-config '{"cores":1}' --cpu-profile 20 on dev c119cf6bc: the engine's thread, the graphics worker, a translator, 2026-12-25`. WORK is all that is not a wait: the program's own idle loop is in it. A spin shows as busy in every system monitor and here does not. The functions are those that asked for the wait. A built page has other names for our functions, so its waits lie in WORK, and the line says so; the graphics here are the stand-in's. With `--work` the work is our JavaScript, wasm, the browser's calls by what they are of, and what is not told apart; our functions follow until they are 95 % of our JavaScript (the sample in `bench/hot-js.mjs`).

### Which JS functions made a run's garbage, worker by worker, in bytes a second and a frame, a built-in's bytes given to the function that called it?

[`read/heap-sites.mjs`](read/heap-sites.mjs): `node tools/read/heap-sites.mjs <profile...> [--seconds S] [--frames N] [--top 25] [--json]`

```
worker.js: 1198586400 bytes, 119846655 a second, 132017 a frame; 36535 samples
 share     a frame  numbers  samples  site
 21.3%       28092       0%     7775  glVertex4f sandbox/src/layers/graphics/opengl/context.js:1913 < make sandbox/src/layers/graphics/opengl/commands.js:157
 13.8%       18165     100%     5032  commandWord sandbox/src/layers/graphics/d3d8/commands.js:201 < markRing sandbox/src/layers/graphics/opengl/commands.js:655
 10.9%       14439       0%     3996  storedInto cork/src/runtime/code-writes.js:306 < writeU32Data sandbox/src/layers/cpu/internal/cork-host.js:3936
  8.8%       11587       0%     3209  call sandbox/src/layers/graphics/remote/replay.js:1832 < ringRun sandbox/src/layers/graphics/opengl/commands.js:759
  6.2%        8160       0%     2259  glTexCoord4f sandbox/src/layers/graphics/opengl/context.js:2028 < make sandbox/src/layers/graphics/opengl/commands.js:157

fake-graphics.worker.js?pipelineMs=0&features=: 809340292 bytes, 80925937 a second, 89144 a frame; 24678 samples
 share     a frame  numbers  samples  site
 31.6%       28211       0%     7808  glVertex4f sandbox/src/layers/graphics/opengl/context.js:1913 < make sandbox/src/layers/graphics/opengl/commands.js:157
 12.2%       10893       0%     3016  drawPacked sandbox/src/layers/graphics/opengl/gpu.js:5972 [subarray] < (anonymous) sandbox/src/layers/graphics/opengl/commands.js:131
 10.3%        9156       0%     2536  activeTextures sandbox/src/layers/graphics/opengl/context-textures.js:770 < scene sandbox/src/layers/graphics/opengl/context-scene.js:486
  9.3%        8261       0%     2287  glTexCoord4f sandbox/src/layers/graphics/opengl/context.js:2028 < make sandbox/src/layers/graphics/opengl/commands.js:157
  4.1%        3691       1%     1022  beginRenderPass sandbox/src/layers/graphics/webgpu/internal/fake-device.fixture.js:644 [Set, filter, map] < beginPass sandbox/src/layers/graphics/webgpu/backend.js:1027

translator.worker.js: 327744 bytes, 32771 a second, 36 a frame; 10 samples
 share     a frame  numbers  samples  site
100.0%          36     100%       10  (no JS caller) [__bottlifyAnchor__]

executor e1: 98328 bytes, 9832 a second, 11 a frame; 3 samples
 share     a frame  numbers  samples  site
100.0%          11     100%        3  (no JS caller) [__bottlifyAnchor__]
```

From `game.mjs --worker --graphics-worker --coi --fake-gpu --memory 128 --executors 2 --cpu-profile 10 --cpu-profile-from 10 --heap-profile on a bottle of tools/fixtures/gl-frames-program.mjs (50 draws a frame, 908 frames a second), its four -heap-N.heapprofile, on 9ba1be320 with Cellar f0dc0b3, headless Chrome for Testing 159 on a 4-core Linux VM, 2026-12-22`. A block a worker, the most first: its bytes over the window, a second and a frame, and how many samples they are estimated from. Then its functions by share: bytes a frame (a second without frames, in all without either), how much of it is boxed numbers (V8's own, which JavaScriptCore never makes; `?` where the profile does not say its interval), samples - a site of one or two is noise - the function and the line it begins at, the built-ins that made its bytes in brackets, and the caller that asked for most after `<`. V8 keeps no statement's line, and charges what it inlined to the function it was inlined into. game.mjs writes the window and the frames into the profile; another's profile needs --seconds and --frames, or the figure reads not measured. A profile without a sample is an error. `(no JS caller)` is the VM's own; here game.mjs's own closing mark (__bottlifyAnchor__) is all the idle workers made. --heap-profile old leaves out what died young, and the block says so.

### What is a browser process's footprint made of - every byte by owner (the guest's wasm memory, wasm and JS code, V8 heaps, malloc and Blink's partitions live and overhead, the system's), what of it was garbage, each of the page's isolates in play and collected, and by allocator, page tag and span of address space?

[`read/memory-dump.mjs`](read/memory-dump.mjs): `node tools/read/memory-dump.mjs <game-*-memory.json> [--json] [--under PREFIX] [--diff EARLIER] (game.mjs --memory-dump S[,S...] [--memory-pressure: a third dump after a critical memory-pressure signal], or --control PORT then /memory, writes the trace)`

```
  accounted, by owner (MB in play; "from the dump" is the allocator's own figure, "derived" the region total less it):
     2010 MB  footprint
      618 MB  V8 heaps but code (old, new, large, trusted) (from the dump)
      399 MB  malloc, live (from the dump)
      365 MB  wasm memory: the guest's memory (measured)
      222 MB  wasm code (executable pages past JS code) (derived)
      172 MB  Blink partitions (buffers, array buffers, strings), live (from the dump)
      127 MB  V8 pages made inaccessible, still held (measured)
       51 MB  JS code (V8 code space) (from the dump)
       51 MB  malloc, allocator overhead (free slots, metadata) (from the dump)
       43 MB  Oilpan (Blink GC) (from the dump)
       21 MB  Blink partitions, allocator overhead (from the dump)
       12 MB  system: untagged (VM_ALLOCATE) (measured)
        9 MB  system: the rest (libraries' data, stacks, page tables, smaller tags) (measured)
      -39 MB  V8 tag, rest (no heap or memory counts it): the dumps count more than the pages hold
      -41 MB  PartitionAlloc tag, rest (no allocator counts it): the dumps count more than the pages hold
        0 MB  not accounted
  isolates: heap used of committed in play, then after its own full collection; array buffers outside the heap
        2 of 5 MB ->       1 of 2 MB, buffers 2 MB  page
      141 of 221 MB ->     109 of 112 MB, buffers 105 MB  /sandbox/test/page/game/worker.js
        5 of 5 MB ->   not measured, buffers 4 MB  /cork/src/runtime/translator.worker.js
       97 of 186 MB ->      36 of 39 MB, buffers 9 MB  /sandbox/src/host/graphics.worker.js
       43 of 104 MB ->       6 of 7 MB, buffers 9 MB  /cork/src/runtime/translator.worker.js
       60 of 134 MB ->      33 of 35 MB, buffers 11 MB  /sandbox/src/layers/cpu/internal/executor.worker.js
```

From `game.mjs 3f84befac918afe335547b36 --route --worker --graphics-worker --coi --memory 512 --graphics-config '{"compressedTextures":true}' --wait 330 --run-seconds 330 --steady-frames 600 --memory-dump 290 (Doom 3 demo in its map, median frame 48.1 ms, Chrome 159 headless on an 8 GB Mac); the renderer's accounted block, read again from its trace. That trace was taken before game.mjs named the guest's memory and before the second dump once collected (so no second column here): the guest's memory (512 MiB) was added to the trace as game.mjs now passes it`. Each row is an owner and what of the footprint it holds; the rows sum to the footprint (macOS's `footprint -v`, compressed pages included). "measured" is the regions' own bytes: a wasm memory is the reservation accessible from its start for the memory's length; "made inaccessible, still held" is pages V8 made inaccessible that the system still counts, split where the trace kept it into those the system had compressed before V8 let them go (macOS drops a let-go page from the footprint, not its compressed copy, so this row grows with the machine's memory pressure) and those still resident. "from the dump" is the allocator's own figure (V8's committed spaces, malloc's and Blink's partitions' live objects and the rest of their pages). "derived" is a region total less an allocator's figure: executable V8 pages less V8's code space are wasm code. A "rest" row is what no owner takes: positive is not accounted, negative is the dumps counting committed pages the system does not hold (a new space never touched). With a second column every isolate collected its garbage first: an owner's drop is its garbage. The isolates block is each of the page's isolates, heap used of committed in play and after its own full collection, and its array buffers outside the heap. Here, past the guest's memory, 618 MB of V8 heaps (259 MB of it four 64 MB new spaces) and 222 MB of wasm code are the largest. On Linux the regions are the process's map (`/proc/PID/smaps`), which names no owner: compiled code is told by protection, the heaps, malloc and Blink's partitions by the dump, and what is left of the anonymous memory is one row, a wasm memory that grows (the run's) in it, to be read off the largest span.

### Which native code - Blink, V8, Dawn's wire client, Skia - holds a renderer's live malloc and PartitionAlloc, by function and by whole stack?

[`read/native-heap.mjs`](read/native-heap.mjs): `node tools/read/native-heap.mjs <game-*-native-heap.json> [--syms DIR] [--frames N] [--stacks N]  (game.mjs --native-heap S in the Electron of tools/run/electron-sym.mjs writes it)`

```
287.4 MB live (sampled estimate) in 2481 samples
by first frame that is not an allocator (MB, samples):
  124.1 MB    288  v8::(anonymous namespace)::GetAndCopyFirstArgumentAsBytes(...) (Electron Framework)
   45.6 MB    712  v8::internal::wasm::ModuleDecoderImpl::DecodeBranchHintsSection() (Electron Framework)
   18.4 MB    153  blink::StringImpl::Substring(unsigned int, unsigned int) const (Electron Framework)
   17.6 MB    267  v8::internal::wasm::NativeModule::AddCompiledCode(...) (Electron Framework)
   15.5 MB    227  v8::internal::MemoryAllocator::AllocatePage(...) (Electron Framework)
   10.8 MB    100  blink::(anonymous namespace)::ArrayBufferAllocator::Allocate(unsigned long) (Electron Framework)
by module of that frame:
  286.9 MB   2476  Electron Framework
    0.3 MB      1  libsystem_malloc.dylib
```

From `node tools/read/native-heap.mjs <game-*-native-heap.json> --frames 6 --stacks 0 on the profile of game.mjs 3f84befac918afe335547b36 --route --worker --graphics-worker --coi --memory 512 --graphics-config '{"compressedTextures":true}' --run-seconds 330 --steady-frames 600 --memory-dump 320 --native-heap 310 in Electron 45.8.1 (Chrome 156) on an 8 GB Mac: Doom 3 demo in its map, steady frame 40.8 ms; argument lists shortened to (...)`. Live bytes the sampler estimates (a sample stands for about 64 KiB of allocation) by the first frame below the allocator: GetAndCopyFirstArgumentAsBytes is `new WebAssembly.Module(bytes)` keeping its own copy of the wire bytes for the module's life, DecodeBranchHintsSection the per-function maps V8 builds from a module's branch-hint section, AddCompiledCode and RegisterHandlerData compiled wasm's metadata, ArrayBufferAllocator::Allocate a `new ArrayBuffer` or typed array in JS, dawn::wire::client WebGPU objects. `[jit or unmapped]` frames in a stack are JS or wasm; whole stacks (--stacks) say which thread and event made it. Only what was allocated after sampling started is seen.

### Where did a person's DevTools trace go, by thread and function?

[`read/trace-summary.mjs`](read/trace-summary.mjs): `node tools/read/trace-summary.mjs <Trace-*.json.gz> (a trace the person saved)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/read/trace-summary.mjs <Trace-*.json.gz> (a trace the person saved)` and put what it prints here.

### How long may the WebAssembly memories one browser thread holds be before its collector runs without stop?

[`read/wasm-memory-gc.mjs`](read/wasm-memory-gc.mjs): `node tools/read/wasm-memory-gc.mjs [GIBxHOLDERS,...=3x1,3x2,4x2,8x1] [--seconds 6]  (CDP_TEST_CHROME names the browser)`

```
3 GiB x 1 (3072 MB held): 117 full collections in 6 s, 0 for external memory pressure, 104 ms paused; global limit 3239 MB
3 GiB x 2 (6144 MB held): 90 full collections in 6 s, 1 for external memory pressure, 79 ms paused; global limit 6312 MB
4 GiB x 2 (8192 MB held): 163 full collections in 6 s, 139 for external memory pressure, 183 ms paused; global limit 8192 MB
8 GiB x 1 (8192 MB held): 168 full collections in 6 s, 144 for external memory pressure, 179 ms paused; global limit 8192 MB
```

From `headless Chromium 1243 (/opt/pw-browsers) on the project's 4-core VM, 2026-11-22`. Each line is one arm: memories of GIB GiB, HOLDERS of them held by one worker. The global limit follows what the thread holds, its memories counted by their length, up to about 8 GiB; once it is there, full collections are made for "external memory pressure" every few megabytes allocated (139 of 163 here). A run whose threads' guest memories sum past that collects half the time (C19 on the board).

### What do a title's real frames cost the graphics worker, played again in Node?

[`read/graphics-replay.mjs`](read/graphics-replay.mjs): `node tools/read/graphics-replay.mjs <capture> (from game.mjs --graphics-capture FILE, or d3d9-ring-draws.mjs --capture FILE)`

```
a capture of 66a97adcb
rep 0: 10 frames, 7.63 ms a frame (median 7.60, p90 8.38), 600 draws, 12.71 us a draw, 1523 bind groups, 2 buffer writes of 454 KB, 16 KB of texels a frame
every read had its bytes in the capture
```

From `a capture of the bench's own frames (node tools/bench/d3d9-ring-draws.mjs --frames 20 --warm 10 --capture FILE), node 24 on a 4-core Linux VM, 2026-12-24`. The first line names the engine captured. A line a rep: the played side's time a frame, calls and replay, and what the device was given. The last says whether every read had its bytes in the capture: a checkout that reads more than the one captured reads zeros there, the tool fails, and its times are not of the program's frames.

### How many of the render pipelines a program asked for could be made before its draws ask, and by which rule?

[`read/pipeline-recipes.mjs`](read/pipeline-recipes.mjs): `node tools/read/pipeline-recipes.mjs <body> [<part 1> ...] (what a run keeps under pipelines/<bottle> in its cache), or <bottle>/pipelines (the list of --keep-pipelines)`

```
recipes 113, of them only the run before asked for 0
vertex shaders 7, pixel shaders 27, pairs 27 of 189 there could be, sets of targets 3
vertex shaders with one layout of vertices 7 (100 %), two 0, more 0 (the most 1)
pixel shaders a vertex shader goes with: one 1, two 1, more 5 (the most 6)
states 63; a pair has one 5 (19 %), two 5, more 17 (the most 12)
pixel shaders with their blend, format and mask 66, of 5 such; a pixel shader has one 8, two 4, more 15
vertex shaders by source 1, translated one way 0 (0 %), two 0, more 1 (the most 4)
pixel shaders by source 2, translated one way 0 (0 %), two 0, more 2 (the most 7)
as it was asked for, both its modules were there 86 (76 %), its pair 86 (76 %)
a pair made with the 1 commonest state: 5 (4 %) ready, 27 made
a pair made with the 2 commonest states: 9 (8 %) ready, 54 made
a pair made with the 3 commonest states: 13 (12 %) ready, 81 made
a pair made with the 5 commonest states: 21 (19 %) ready, 135 made
a pair made with the 8 commonest states: 31 (27 %) ready, 216 made
a pair made with the 12 commonest states: 43 (38 %) ready, 324 made
```

From `what the core in Rust asked for over three seeded scenes of 40 draws (modules/core/src/layers/graphics/d3d9-core/born-once.test.js, seeds 1 to 3), node 24.24.0, the fake GPU, 2027-01-02`. Numbers alone: no text, name or hash of a shader is printed, so what it says of a game may be passed on. A rule's line says how many recipes it would have had ready and how many pipelines it makes for that, the pair of shaders and the layout being known. Both modules there and the pair not is what making modules ahead leaves to the draw. A pixel shader with its blend is what costs on a card; a new pair of known ones is nearly free. Translated one way: how many texts a shader of the program's came to, by fog, alpha test, clip planes and the kinds of its samplers. A list that holds anything but hashes, states and formats is refused.

### Does our HLSL compiler agree with Microsoft's on a title's own shaders?

[`read/shader-diff.mjs`](read/shader-diff.mjs): `node tools/read/shader-diff.mjs <game-*-shaders dir> (from a game.mjs run; Windows for D3DCompiler)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/read/shader-diff.mjs <game-*-shaders dir> (from a game.mjs run; Windows for D3DCompiler)` and put what it prints here.

### Where are the gaps, clicks and repeats in what the person heard?

[`read/wav-scan.mjs`](read/wav-scan.mjs): `node tools/read/wav-scan.mjs <file.wav> (from live.mjs audio save)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/read/wav-scan.mjs <file.wav> (from live.mjs audio save)` and put what it prints here.

### Which functions reach the host in each frame of a run, and which cross on one build in frames where they never cross on another?

[`read/frame-calls.mjs`](read/frame-calls.mjs): `node tools/read/frame-calls.mjs <log> [--skip S] [--seconds S] [--image REGEX]; diff <base-log> <log> (logs from game.mjs --log FILE --log-times; clearLog through --control /eval where the window starts)`

```
$ frame-calls.mjs main.log --skip 40 --seconds 30
376 frames, #377-#752 over 29.960 s; a frame 79.7 ms on average, median 70.2, longest 405.8

frame  at  ms  calls  functions (count)
#378  40.297 s  188.5  390  KERNEL32.dll!WaitForSingleObject 237, IDirectSoundBuffer8::GetCurrentPosition 66, IDirectSoundBuffer8::Lock 21, IDirectSoundBuffer8::Unlock 21, KERNEL32.dll!SetEvent 17, USER32.dll!PeekMessageA 4, USER32.dll!ShowCursor 4, USER32.dll!DispatchMessageA 3, USER32.dll!GetCursorPos 3, USER32.dll!GetForegroundWindow 3, KERNEL32.dll!ReleaseMutex 2, USER32.dll!GetWindowRect 2, USER32.dll!ScreenToClient 2, IDirect3DDevice9::UpdateTexture 1, IDirect3DSwapChain9::Present 1, IDirect3DTexture9::LockRect 1, USER32.dll!GetMessageA 1, USER32.dll!TranslateMessage 1
...
every function that crossed: frames it crossed in (of 376), a frame where it did (min/median/max), in all
  IDirect3DSwapChain9::Present  376  1/1/1  376
  KERNEL32.dll!WaitForSingleObject  374  3/109/472  42640
  IDirectSoundBuffer8::Unlock  374  2/9/45  3650
...
$ frame-calls.mjs diff main.log dev.log --skip 40 --seconds 30
main.log: 376 frames; dev.log: 44 frames

crossing on dev.log in frames and never on main.log: 11
  IDirect3DDevice9::StretchRect: 8 of 44 frames, a frame 1 (max 1), 8 in all; #51 x1, #60 x1, #62 x1, #71 x1, #74 x1, #88-#89 x1, #91 x1
  IDirect3DDevice9::SetRenderTarget: 8 of 44 frames, a frame 1 (max 1), 8 in all; #56 x1, #66 x1, #68-#69 x1, #72 x1, #81 x1, #83-#84 x1
  IDirect3DDevice9::SetScissorRect: 1 of 44 frames, a frame 1 (max 1), 1 in all; #55 x1
...
crossing on main.log in frames and never on dev.log: 6
  IDirect3DTexture9::UnlockRect: 1 of 376 frames, a frame 1 (max 1), 1 in all; #656 x1
crossing on both, calls a frame (over all frames) differing by a tenth and at least 0.5: 15
  KERNEL32.dll!WaitForSingleObject: main.log 113.4, dev.log 396.7
```

From `two runs of a Direct3D 9 title's level, standing still, game.mjs --worker --graphics-worker --coi --log --log-times, the log cleared once in the level: main (cab947fe6) and dev (4b35e50c5) back to back on an M1 with 8 GB with another game's run beside them, 2026-12-11`. A frame is the calls after one present up to and with the next (Present, PresentEx, Present1, Flip, SwapBuffers). Each frame line is its index in the log, its present's time from the first present, its length in ms, its host calls in all, then every function that crossed with its count; a COM method is named by its interface where the engine declares the IID. The summary gives each function the frames it crossed in, its count a frame where it did (min/median/max) and its total. diff lists the functions that cross in the window's frames on one log and never on the other, with the frames (consecutive frames of one count joined) - what a guest routine or a ring answers on one build and the host on the other - then those on both whose calls a frame moved. Calls a frame depend on the frame's length: a build that draws slower crosses more a frame for the same work a second.

### Which long slices are V8 compiling a wasm function as it is first called, on which thread, and how large are those functions?

[`read/first-calls.mjs`](read/first-calls.mjs): `node tools/read/first-calls.mjs <trace.json> [<reports/game-STAMP>] [--window 300] [--top 5] (a run of game.mjs with a --chrome-flag for each flag the file's head names, and --journal kernel.slice=debug)`

```
$ first-calls.mjs trace.json tools/run/reports/game-<stamp> --top 3
thread 21231:21260: 5688 first calls, 6784 ms; the longest #28 145 KB 87 ms (cpu 42), #23 120 KB 83 ms (cpu 39), #27 149 KB 78 ms (cpu 39), ...
     96.26 s: 296 of 300 ms in 9: #28 145 KB 87 ms (cpu 42), #25 149 KB 75 ms (cpu 37), #23 145 KB 52 ms (cpu 41), #26 144 KB 43 ms (cpu 40), #24 145 KB 38 ms (cpu 34)
     83.11 s: 244 of 300 ms in 62: #23 115 KB 46 ms (cpu 26), #63 93 KB 41 ms (cpu 17), ...
...
slices of 60 ms and more: 590 of their 747 ms in first calls of thread 21231:21260, the clocks laid where that is most
     96.60 s main 297 ms, 106535 instructions: 296 ms in 9 first calls: #28 145 KB 87 ms (cpu 42), #25 149 KB 75 ms (cpu 37), ...
     63.44 s main 90 ms, 811536 instructions: 0 ms in 0 first calls
    100.71 s main 86 ms, 100094 instructions: 84 ms in 3 first calls: #23 120 KB 83 ms (cpu 39), ...
...
```

From `Doom 3's demo in game/demo_mc_underground, one run, game.mjs --worker --graphics-worker --coi --fake-gpu --memory 512 --executors 2 --run-seconds 150 --journal kernel.slice=debug on 9ef811f0c with throwaway clocks in the run loop, headless Chromium 1243, a 4-core cloud VM, 2026-12-24`. V8 compiles most wasm functions when they are first called, on the thread that calls, and a slice of guest code then lasts long with few instructions. 'cpu' is the processor time of the compile: far under its ms, the machine was busy with something else. The number after # is the function's index in its module; the trace does not name the module. The two files have no clock in common: the journal is laid on the trace where the long slices hold the most first calls, so a small share of them held means no fit and nothing learnt. A thread is a number; the engine's is the one the slices fit. A slice with no first call in it was long for another reason: long-frames.mjs.

### What was the program in through every frame past 15 ms and every slice past 5 ms, by name, on whichever thread it runs and through whichever it waits for, summed over a run?

[`read/long-frames.mjs`](read/long-frames.mjs): `node tools/read/long-frames.mjs <reports/game-STAMP> [--from S] [--to S] [--frame 15] [--top 14] [--worst 12] [--json] (a run of game.mjs with --worker --cpu-profile N --journal kernel.slice=debug)`

```
$ long-frames.mjs tools/run/reports/game-<stamp> --frame 33 --from 131 --to 191
131.0 to 191.0 s since the first frame, the program's thread and who it waits for
frames of 33 ms and more: 706 of 1839, 39819 ms in all
      ms  a long one  an ordinary  first in
   26652       37.75        10.80       682  guest: translated
    3016        4.27         1.19         6  the program waits: an answer on its way
    2080        2.95         0.81         7  the program waits: graphics at work
    1048        1.48         1.94        10  the program waits: no thread seen here at work
     812        1.15         0.32         0  engine: the loop itself
     514        0.73         0.24         0  the engine's thread, asked: host call: stored exports.js
     503        0.71         0.10         0  guest: translated, a function's first run
     498        0.70         0.10         1  guest: interpreted
     463        0.66         0.29         0  the engine's thread, asked: guest: translated
the longest frames: seconds since the first frame, ms, what it was in
    131.39    272.5  guest: translated 130.9; guest: interpreted 29.6; guest: translated, a function's first run 23.0; translator: publishing 15.6
    135.25    269.7  guest: translated 181.1; the program waits: an answer on its way 39.1; engine: the loop itself 8.2; the engine's thread, asked: g
    147.38    258.3  guest: translated 196.4; the program waits: an answer on its way 17.1; the program waits: no thread seen here at work 11.8; engine: the lo
the program did more in 627 of the 706: its instructions grew with the time
...
```

From `Doom 3's demo in game/demo_mc_underground, a minute of walking by keys along one way, one run, game.mjs --worker --graphics-worker --coi --fake-gpu --memory 512 --run-seconds 215 --cpu-profile 205 --journal kernel.slice=debug on 8a22ada62, headless Chromium 1243, a 4-core cloud VM, 2026-12-25`. Each sample counts under one name: a collection, a stage of the translator, a page of memory brought back, guest code translated or interpreted, a host call by its handler, or what the engine's loop called. Where the program's thread runs on an executor, that one is read, and where it waits, the engine's thread says what it was asked for, and then the graphics worker whether it was at work. 'a long one' and 'an ordinary' are the ms of it in a frame past the bound and in one under it; 'first in' is how many long frames had it as the largest part beyond an ordinary frame's: that is what made them long. 'the program did more' counts the long frames whose instructions grew with their time: nothing was slower in those, the program had more to do. A slice is told by the scheduler as it ends, so none is guessed from the samples. 'a function's first run' is the time from a region's first sample until another function's: the browser compiles a wasm function at its first call and says so nowhere. The profile costs: the same walk without it had 302 and 410 such frames, not 706. Read a load apart from play by --from and --to. With --fake-gpu the card's work has no name here: give its pipelines a time by --fake-pipeline-ms.

### Which callers did a function's self time in a CPU profile come from - which wait a thread's sleepFor was?

[`read/profile-callers.mjs`](read/profile-callers.mjs): `node tools/read/profile-callers.mjs <profile.cpuprofile> <name-regex> [depth] (a -cpu-N.cpuprofile game.mjs --cpu-profile writes beside its report)`

```
$ profile-callers.mjs game-...-cpu-0.cpuprofile '^(sleepFor|waitFor)$' 5
28683 ms sampled
   4232 ms  sleepFor < waitFor bell.js:369 < wait bell.js:760 < wait ring.js:550 < fence channel.js:610 < called replay.js:563
   3542 ms  waitFor < wait bell.js:760 < wait executor.js:140 < runSharedTurn threads.js:2378 < runShared threads.js:2310 < runOnce threads.js:2777
   1902 ms  sleepFor < waitFor bell.js:369 < claimSlot lending.js:860 < claimIn lending.js:818 < claim lending.js:1018 < claimPlace lending.js:142
   1329 ms  sleepFor < waitFor bell.js:369 < wait bell.js:760 < wait executor.js:140 < runSharedTurn threads.js:2378 < runShared threads.js:2310
```

From `the engine thread's profile of a Direct3D 9 title's level, game.mjs --worker --graphics-worker --coi --cpu-profile 30 --cpu-profile-from 215 on dev c37245369 with the engine-wait commits, an M1 with 8 GB, 2026-12-12`. Each row is a chain of frames above the matched function, its self time there in ms of the profile's sampled time (first line). Here the engine thread spent 4.2 s of 28.7 waiting in a fence for the graphics worker (a call whose lend was refused), 4.9 s waiting for executors with nothing to run, and 1.9 s in a lend's claim from a held page: three different waits a report's 'bell.js 38 %' folds into one.

### What does a run in Node cost the translator, and where did the program stop?

[`translator/launch-probe.mjs`](translator/launch-probe.mjs): `node tools/translator/launch-probe.mjs <bundle-id> [--turns N] [--series S] [--translation-store DIR] [--cork-out FILE]`

```
mode: default, 1 executor(s), cork {}; node 26.13.1, V8 14.6.202.34-node.40, branch hints read
Wine d3d8 tests -- d3d8_test.exe
  entry image: 745472 bytes
every import bound.
  [guest 2] 1008:visual: 141799 tests executed (0 marked as todo, 0 as flaky, 3168 failures), 15 skipped.
stopped: exited with 255
```

From `node tools/translator/launch-probe.mjs wine-d3d8 --turns 20000`. The head is the mode and what was bound; then what the program printed, and "stopped:" how the run ended, followed by the calls it made last and, with --series or --cork-out, the translator's figures. Here Wine's d3d8 visual test ran in Node, where nothing is drawn, so its read-backs fail by design.

### Which guest instructions does a run execute most, what does each kind cost, and how do its calls go?

[`translator/cork-mix.mjs`](translator/cork-mix.mjs): `node tools/translator/cork-mix.mjs <blocks.json> [--file DLL@BASE]... [--calls]`

```
18719 blocks, 714517292 instructions in scenes.exe, 39965 block executions outside them
priced in 3376 regions formed again, which hold 96% of them
share  cost-share  bytes/insn  form
  2.2%       20.0%         211  xor m32,r32
  2.1%       11.9%         128  fst m32,x87
  4.3%        8.8%          47  add r32,m32
  2.1%        6.3%          67  fadd x87,m32
 13.3%        2.3%           4  mov r32,r32
```

From `cork-mix.mjs scenes-blocks.json --bundle scenes, the profile from launch-probe.mjs scenes --turns 60000 --cork-config '{"blockProfile":true}' --cork-out, cork 241, node 24.24.0, 2026-12-23`. share is of the executed instructions, bytes/insn the wasm bytes one execution of the form takes inside its region, cost-share those bytes weighed by how often they ran: a form whose cost-share is far above its share is where the translator spends. Bytes of wasm, not machine instructions: V8 folds a local's get and set away, so check a form at the top with cork-asm.mjs. The second line is how much of the run was priced; a form in none of those regions says not measured. A game's own report has the same table for the regions the run made (forms). --runs adds the runs of two and three forms by how often they ran, --calls prints the calls' shape as JSON (direct, indirect, import; registers live around them).

### What machine code, wasm text or wasm bytes does a region become, weighed by how often it ran?

[`translator/cork-asm.mjs`](translator/cork-asm.mjs): `node tools/translator/cork-asm.mjs --image DLL@BASE | --bin FILE --at A --entry A [--blocks FILE] [--classes|--wat|--expansion]`

```
     entry  blocks  x86  wasm B  machine  bytes  per x86  ran x86  weighted
0x00401160      43  229   12206     3898  18808    17.02     366M      3.91
ran: 0.37 G guest instructions in these blocks, 3.914 machine instructions an executed one
by kind, an executed guest instruction: other 1.383 (35.3%), move 0.686 (17.5%), branch 0.528 (13.5%), frame 0.523 (13.4%)
```

From `cork-asm.mjs --bin modules/cork/bench/micro/images/crc-x87.bin --at 0x401000 --entry 0x401160 --blocks crc-x87.blocks.json --classes`. "per x86" is machine instructions a guest instruction becomes in the code as compiled; "weighted" the same over what ran. The kinds line says where the instructions go besides the guest's own work (branch, memory, frame spills). A block is weighed by the shortest way from its mark to the next block's, which no cold path is on; what really ran is run-count.mjs --causes. The host here is x86-64, node 24.24.0.

### What does translating cost, to the instruction: a pass, its forming and emitting, and the price of a region, a block, a call and any other instruction?

[`translator/emit-count.mjs`](translator/emit-count.mjs): `node tools/translator/emit-count.mjs --qemu DIR [--root DIR]... [--regions N] [--warm W] [--reps R]`

```
<base>: 2042.4 M instructions a pass of work (forming 474.1, emitting 1568.3), passes 2018.9..2086.7; compiles 104.3 a pass; 306 regions, 2657564 wasm bytes
  forming  price list (R^2 0.901, a region's error 25.9% at the median): region -59.8k (-4%), block -5.9k (-10%), call 116.5k (57%), ret 163.1k (14%), jmp 32.5k (7%), other 7.0k (36%)
  emitting price list (R^2 0.978, a region's error 10.8% at the median): region 313.1k (6%), block 15.1k (8%), call 152.2k (23%), ret 222.2k (6%), jmp -0.5k (-0%), other 36.6k (57%)
<helper lookup by looks>: 1915.8 M instructions a pass of work (forming 341.3, emitting 1574.5), passes 1891.4..1964.1; compiles 104.3 a pass; 306 regions, 2657564 wasm bytes; 0.9380 of the first
```

From `emit-count.mjs --qemu <qemu 8.2.2 built with plugins> --root <1851609d> --root <its helperAt keyed by looks> --regions 10 --warm 15 --reps 3, node 22.22.0`. "work" is what a pass costs without V8's optimising compiles, whose moments jump from pass to pass; it is the same in every run of a tree, and arms are compared by it ("of the first"); "passes" is the spread of the counted passes. The price lists are least squares over every region's own count: what one more region, block (with the jump that ends it), call, return, jump or other instruction costs in machine instructions, and its share of the part. Forming's fit is loose (its cost hangs on what the shared decoding already found); emitting's is close: the cost is the sum of those prices, nothing growing with a region's size. A negative price is a term the others absorb.

### What does translated code cost to run, to the instruction an iteration and for each of the guest's own instructions, workload by workload and arm against arm?

[`translator/run-count.mjs`](translator/run-count.mjs): `node tools/translator/run-count.mjs --qemu DIR [--root DIR[@space=GIB,hot=GIB]]... [--bits 32|64|both] [--warm N] [--iters N] [--space 8|16|32|64] [--causes [--hottest N]] [--arm64 NODE [--sysroot DIR] [--lib DIR] [--node-flags FLAGS]] [workload...]`

```
instructions an iteration (100 warm, 20 counted), in square brackets a guest instruction's cost in them, arms: <657107ac>, <657107ac>
  str-32                   2555529 [2.549]  2555529 [2.549] (1.0000)
  switch-32                545575 [2.209]  545575 [2.209] (1.0000)
  vcall-32                 2076236 [4.414]  2076236 [4.414] (1.0000)
<657107ac>: geomean 1.0000 of the first
dearest first (the last arm): vcall-32 4.41, str-32 2.55, switch-32 2.21
```

From `run-count.mjs --bits 32 str switch vcall under qemu 8.2.2 with tools/lib/qemu-count.c, node 26.13.1, one tree (cork 657107ac, 2026-11-15) as both arms of one run. Two runs started together agree to the instruction; separate runs of a tree agree to a few hundredths of a per cent on these and differ by a few per cent on load (V8's optimising compiles land when the machine has them done). The calls512 and calls4096 workloads call each callee 64 times an iteration, and V8 leaves a callee in its baseline code for some nine thousand calls: at the default --warm 100 their count is of baseline callees (calls512 on arm64 28.5 a guest instruction at warm 400, 9.4 at warm 2000) - give them --warm 2000. An arm64 host is counted with --arm64 (an arm64 node 26.13.1 under qemu-aarch64 8.2.2, --node-flags --no-wasm-bounds-checks for V8 as on macOS, --warm 400): str-32 2.270, switch-32 2.343, vcall-32 3.735 a guest instruction on cork 14eff061 (2026-11-17)`. A root with no space runs code by the frame table, as no game's does: judge code by `--root DIR@space=2,hot=1` at 32 bits and `@space=16,hot=1` at 64 (tree-32 6.60 a guest instruction without, 4.66 with). Each cell is the instructions an iteration of the counted ones took, the whole process but V8's optimising compiles; the square bracket is that count over the guest's own instructions in the iteration - a processor running the image takes 1 - and the round bracket the arm's count against the first. A tree counts the same in every run, so a ratio off 1.0000 is the change's - except on a workload that keeps translating (load), which varies by a few per cent between separate runs: read it over several. The geomean is over the workloads shown; the last line orders them by a guest instruction's cost, the dearest first. With --causes the translated code that ran is taken apart as pe-count's is, the four dearest regions a column each, and --hottest N prints the N stretches of machine code executed most. V8 moves a region's spills by some 4 % at any change to its cold edges: judge a change of a few per cent over several programs or several builds of one.

### What does one of a program's own instructions cost once its code has settled, with the whole app around it and the machine's time taken out, arm against arm, and what are they for?

[`translator/pe-count.mjs`](translator/pe-count.mjs): `node tools/translator/pe-count.mjs --qemu DIR [--root DIR]... [--variant x87|sse|x64] [--windows FROM-TO[,FROM-TO...]|whole] [--cork JSON] [--app JSON] [--jobs N] [--json] [--helpers] [--caches KB] [--causes [--image NAME=FROM-TO]...] [--arm64 NODE [--sysroot DIR] [--lib DIR] [--node-flags FLAGS]] workload... | --exe FILE [--args TEXT] [--file FILE] | --stretch FILE`

```
machine instructions a guest instruction in 100-200,200-300,300-400,400-500,500-650,650-1100 million of the guest's (in V8's code, then the whole process but V8's optimising compiles), exits to the host a million of them, arms: <02baf440>, <665ffb01>
  sqlite64         arm 1  25.7979 27.8828 10.9 exits  17.8480 18.6724 4.1 exits  14.4487 14.7498 1.8 exits  13.9100 14.1102 0.8 exits  14.0583 14.4616 1.9 exits  17.1032 17.5770 3.6 exits  [308 regions, 16 formed again, 1 callees]
  sqlite64         arm 2  25.0049 26.7551 (0.9596) 11.0 exits  17.6071 18.3895 (0.9849) 4.3 exits  14.0926 14.4316 (0.9784) 2.0 exits  13.4342 13.5956 (0.9635) 1.0 exits  13.4639 13.8786 (0.9597) 2.0 exits  17.2614 17.7553 (1.0101) 3.7 exits  [314 regions, 16 formed again, 1 callees]

  shock.trim.zst   arm 1  6.1342 193.4820 147.2 exits  4.9410 63.9012 54.0 exits  [2102 regions, 10 formed again, 1 callees]
      what for, window 2                           exe       sound    the rest
      a guest instruction: baseline             0.6210      0.0949      0.2951
                           optimised            1.8911      1.7737      0.2653
        state block, %                             9.4         1.7        15.0
        state parked on the stack, %               2.6         0.5         3.1
        address of an access, %                    4.9         2.6         5.4
        look: page flags, %                        3.4         4.7         2.8
        look: run's end, %                         3.9         3.2         2.6
        look: alignment, %                         3.2         1.4         0.0
        stack slots, %                            19.3        24.4        19.5
        registers moved, %                        10.6        11.5         9.8
        guest memory, %                            9.5         7.3         7.8
        vectors and floats, %                      6.4         8.8         2.1
        arithmetic, %                             13.6        20.8        14.1
        compares and branches, %                   9.2        11.3        11.5
        other, %                                   3.9         1.7         6.3
```

From `pe-count.mjs --windows 100-200,200-300,300-400,400-500,500-650,650-1100 --exe sqlite64.exe --args "--verify --size 50 t.db" under qemu 8.2.2 with tools/lib/qemu-count.c, node 24.24.0, cork 02baf440 and a change of its loops, 2026-12-22; the second, --causes, a 500 M part of a stretch of a Unity game at 64 bits on cork 267, 2026-12-24`. Of each window an arm's first figure is machine instructions in the guest's own translated code over the guest instructions of the window (in this sample, taken before 2026-12-23, our JavaScript and V8's builtins are in it too), the second the whole process but V8's optimising compiles, the round bracket that against the first arm; a processor running the program takes 1. The square bracket says where the translator was at the last mark: its regions, how many it formed again with callees, the most callees one call has formed in - a window with regions still being formed again is not settled. All marks are in one run and the run is on a closed clock (tools/lib/closed-clock.mjs), so one tree gives the same figures every time; the counts taken before this tool as the difference of two runs on the machine's clock differed by a tenth on one tree. Before the exits: how often translated code left for the host in a million guest instructions, a spent budget apart - a handful is a settled program, thousands an access or a jump that leaves each time it runs. One window of a whole program can part by some 5 % between two trees that differ by little, up in one and down in the next: a change is judged by the whole span, each window weighed by its length (here 0.987). With --caches KB a table follows each row: what missed a Cascade Lake core's modelled caches in a thousand of the guest's instructions, by kind of code - code in the first level and in the second, its page, where a jump went, then data the same - and three sizes in KB: the functions any of which ran, the lines of them that ran, the lines 90 % of the fetches fall in. Nothing is fetched ahead in the model, so a loop over an array misses more in it than on a processor; KB whole far over KB ran is cold code lying among the hot. With --causes the optimised code that ran is taken apart instruction by instruction and each put to what it is for, by its shape and its neighbours', an image a column: the percentages are of that image's optimised instructions, and an image's two figures above them are of all the guest's instructions, so the columns add up. A look is what an access asks before it is made; `state block` the registers read and written round entries, calls and exits; `stack slots` what V8 had no register for. A share is what a cause costs now, not what taking it away would save: values it holds in registers go with it.

### Is this tree's translator better than that one's: a table of whole programs at both widths, and a verdict?

[`translator/translator-bench.mjs`](translator/translator-bench.mjs): `node tools/translator/translator-bench.mjs --stand DIR --base TREE [--new TREE] [--cork-base JSON] [--cork-new JSON] [--rows PATTERN] [--jobs N] [--time [LAUNCHES]] [--json FILE] [--stretch FILE]...`

```
program                  code   n/b         start   n/b         whole   n/b       exits    regions      wasm KB  code, start
vm-x87              5.79 5.79 1.000   13.98 13.98 1.000     8.30 8.30 1.000     0.8 0.8      10 10        97 97  level, level
    optimised 5.77 5.77, baseline 0.01 0.01, helpers 0.01 0.01, js 0.35 0.35, builtins 0.45 0.45, compile 1.05 1.05, gc 0.01 0.01, other 0.64 0.64
math-sse            2.25 2.25 1.000   10.59 10.59 1.000     5.00 5.00 1.000     0.4 0.4      13 13        85 85  level, level
    optimised 2.23 2.23, baseline 0.02 0.02, helpers 0.04 0.04, js 0.41 0.41, builtins 0.48 0.48, compile 1.08 1.08, gc 0.01 0.01, other 0.74 0.74
32-bit, geomean               1.000               1.000
code: 2 level
start: 2 level
```

From `translator-bench.mjs --rows '^vm-x87|^math-sse' of one tree against itself (cork 244), node 24.24.0 under qemu 8.2.2, 4 cores, 2026-12-23`. A row is a program from its start to its end, about a thousand million of its own instructions, or a stretch of a run recorded by game.mjs --stretch: a game's own code alone, from an empty translator. A figure is machine instructions over the guest's; a processor running the program itself takes 1. `code` is the guest's own translated code, in both of V8's tiers, and nothing else: judge what a change does to the emitted code by it. `start` is all the process does in the first 300 million instructions, V8's compiles too, most of it our JavaScript and V8 at work on both; `whole` the same over all of the program. Each is base and new, then new over base. Two verdicts, by `code` and by `start`; under 0.0005 a row is level. The line under a row tells the whole by kind of code: `optimised` and `baseline` make up `code`; `helpers` is cork's other wasm (its interpreter, a module's own functions); `js` our JavaScript as V8 compiled it; `builtins`, `compile`, `gc` V8's own; `other` the rest of node, its parser first, and its libraries. A program that keeps coming to new code (entities, spread) does the start's work all along, so its `whole` says nothing of the code: until 2026-12-23 one column held the guest's code and our JavaScript together, and a verdict on the first was read off it. Wasm code V8 names nowhere stops the run with an error. With --time two more columns: new over base by turns, and base over itself, which says how far the first is to be believed. A program that ended otherwise, or ran other instructions, in the two trees stops the run with an error, and so does a stretch whose crossing is met elsewhere than it was recorded.

### When two executors of one process translate the same guest code, how much of what they made is the same, and what makes the rest differ?

[`translator/two-writers.mjs`](translator/two-writers.mjs): `node tools/translator/two-writers.mjs PROGRAM.exe [ARGUMENT...] [--cork JSON] [--save FILE] | REPORT.json [--pair FIRST,LATER] (REPORT.json is game-<stamp>-regions.json of game.mjs --cork-config '{"regionRows":true}')`

```
executor 0: 639 regions,    244 KB of guest code,   4606 KB of wasm; executor 1, beside it:
                                      regions  guest  common   wasm KB, of its wasm
  the same, one module                    451    157    157   2795   65.2 %
  the same, cut out of a module            75     26     26    525   12.2 %
  the same, made by each                   32     24     24    481   11.2 %
  the same entry, written otherwise         9      4      4     80    1.9 %
    calls                                   8      4      4     76    1.8 %
    form                                    1      0      0      4    0.1 %
  starts inside one of the first's         47     25     25    408    9.5 %
  all                                     614    236    236   4290  100.0 %
  for guest code executor 0 holds:   4289 KB, 100.0 %
cut out of stored modules into modules of their own:
  executor 0: 21 KB of its 4606 KB, 3 regions
    of modules another executor runs whole: 21 KB, 3 regions; the modules: 3, 163 KB there
    of modules it runs whole itself: 5 KB, 1 regions
  executor 1: 507 KB of its 4290 KB, 73 regions
    of modules another executor runs whole: 507 KB, 73 regions; the modules: 24, 1552 KB there
    of modules it runs whole itself: 323 KB, 50 regions
held alike by 2 executors: the same bytes 197 modules again, 3.5 MB of 10.1; the same regions, whatever module they lie in: 559 regions again, 3.6 MB of 8.7
```

From `two-writers.mjs threads64.exe sqlite 20 turned: SQLite 3.50.4 in two threads, each held to its processor, the same four tasks begun half way round (tools/translator/programs/two-threads.c, made by translator-bench-setup.mjs), node 24.24.0, 4 cores with other work on them, 2026-12-24`. Every live region of the later executor is on one line, by the region of the first nearest it; `common` is how much of its guest code the first holds, and the last line is the wasm for it. `one module` is the same bytes, compiled once where the browser shares them: the later pays its instance and its table, not the code. `cut out of a module` is the same function copied out of the stored batch because the executor runs no instance of the whole batch: the same bytes held twice. `made by each`: both translated it before either stored it. `written otherwise` says by which causes: the x87 top, the form, calls formed in, a stop at code its executor held in another region or that had not run there, a jump table's base. `starts inside` is a region begun where the code got hot on the later while the first's begins elsewhere, as a rule at the same function's start. A region's wasm is its share of its module's by guest bytes, an estimate; functions of a module no region runs any more are in no line. The last lines are by executor what it cut out of stored modules into modules of its own, how much of that came from modules another executor runs whole, which it could have shared, and how much from modules it runs whole itself. All of it is as the rows were read: a game's other executors are asked some seconds before its end, the first at it, and a relink between the two shows as modules nobody runs. The sample ended before a relink; after one, an executor may hold most of the other's gathered module as cuts. The very last line is a game report's own: whole modules by their bytes, dead functions with them, where the lines above count live regions alone. Who translates first is a matter of time: over three runs `one module` moved by up to 21 points in a hundred.

### What is the live wasm of a run made of: code run lately, code no longer entered, the same code twice, dead functions, a module's own overhead, sequences that repeat?

[`translator/live-wasm.mjs`](translator/live-wasm.mjs): `node tools/translator/live-wasm.mjs PROGRAM.exe [--cork JSON] [--cores N] [-- ARGUMENT...] | REPORT.json SEED (REPORT.json is game-<stamp>-regions.json of game.mjs --cork-config '{"regionRows":true}' --export-translations SEED)`

```
the process's modules, each once: 131, 30.91 MiB
  regions entered in the last three windows                    14.99   48.5 %
  regions not entered in them, in a module with one that was   13.06   42.2 %
  regions not entered in them, in a module with none            0.62    2.0 %
  functions no executor has a region of any more                1.52    4.9 %
  functions regions share, names, types, imports                0.74    2.4 %
modules gathered anew of their entered regions alone, by the share of the rest:
  from 50 %: 44 modules, 12.69 MiB gone, 3.32 made
  from 75 %: 24 modules, 8.90 MiB gone, 0.88 made
...
live wasm: 10.51 MiB, 1259 regions of 623 KB of guest code, 13.2 wasm bytes a guest byte
the whole, parted:
  the live regions' functions                                   7.25   69.0 %
  their functions of copies                                     0.81    7.7 %
  functions no live region of the executor has any more         1.59   15.2 %
  functions a module's regions share                            0.47    4.5 %
  modules but their functions: names, types, imports            0.39    3.7 %
  the same of modules cut out for a few regions                 0.00    0.0 %
  not measured: modules not among the translations              0.00    0.0 %
the same bytes seen otherwise, each line by itself:
  modules an executor before holds too                          0.00    0.0 %
  regions it holds too, in another module                       0.00    0.0 %
  guest code another region of the executor holds, its share    3.47   33.1 %
    of it, regions of one entry                                 0.00    0.0 %
  regions not entered in the last three windows                 0.60    5.8 %
    last entered 0 windows ago                                  7.45   70.9 %
    last entered never                                          0.60    5.8 %
the functions by kind of instruction, of their own bytes:
  locals                                                        3.27   40.6 %
  constants                                                     1.58   19.7 %
  control                                                       1.19   14.8 %
  loads                                                         0.73    9.0 %
  stores                                                        0.70    8.7 %
  integer                                                       0.49    6.1 %
  calls                                                         0.06    0.7 %
  float                                                         0.01    0.1 %
  vector                                                        0.00    0.0 %
  atomic                                                        0.00    0.0 %
sequences met four times and more, taken out into functions, at the most (of 4.11 MiB looked through):
  of 12 instructions, 5434 functions                            1.22   29.6 %
  of 24 instructions, 2237 functions                            0.83   20.1 %
  of 48 instructions, 722 functions                             0.40    9.6 %
```

From `the first block: Doom 3's demo, 170 s from its start, two executors, Chrome 159, fake GPU, 512 MB, `emitRust` true for the store, 4 cores with other work on them, 2026-12-31; the rest: live-wasm.mjs sqlite32.exe -- --size 20: SQLite's speed test, 32-bit, made by translator-bench-setup.mjs, one executor, node 24.24.0, 4 cores with other work on them, 2026-12-24`. The first block is the process's: a module two executors run is there once, and a function is live, or entered, where it is on either. A module goes whole, so what is not entered beside something that is stays; the lines under it say what gathering the entered regions of such modules anew would let go and make, by a snapshot: what comes back later is not in it. The next block parts what each executor holds, so a module they share is counted at each, and a function the other's region is counts as gone. It parts the held wasm, by the length of every function in its modules, and adds up to the whole. `functions no live region of the executor has any more` lie in modules kept for their other regions: a region formed again or given way leaves its function behind until the module goes. `functions of copies` are the ways into the middle of a loop. The block after it looks at the same bytes again, each line by itself, and does not add up: `modules an executor before holds too` cost their bytes once where the browser shares them; `guest code another region holds` is each region's share by guest bytes of blocks a larger region holds as well, so an estimate; a window is `enteredMs`, 20 s, and one never entered was made for code that has not come back. The kinds are of the functions' own bytes. The last lines are a bound, not a saving: a run of instructions counts wherever the same ones stand, locals and constants apart, four times and more, with no branch out of it, at a call's price of nine bytes; what it would cost in speed and which locals it writes is not looked at. Those are looked for in every n-th region up to 6 MiB, and what repeats outside those is missed.

### What does JavaScriptCore's interpreter hold of our wasm beside its bytes, by kind of instruction, and how many targets of a br_table say what its fallback does?

[`translator/wasm-record.mjs`](translator/wasm-record.mjs): `node tools/translator/wasm-record.mjs [--engine safari|bun] [--bits 32|64] [--regions N] | PROGRAM.exe [ARGUMENT...] | MODULE.wasm... | SEED; bun tools/translator/wasm-record.mjs --calibrate [--bits 32|64] [--regions N]`

```
541 modules, 2050 functions, 6127128 B of wasm: a record of 5799802 B, 0.95 a byte of wasm
prices of WebKitGTK 2.52.6, nearest to Safari (a loop's a guess); what a function and a module hold besides is not measured
  br                  89743 at 13   1166659 B  20.1 %
  access             212008 at  5   1060040 B  18.3 %
  i32.const          148477 at  5    742385 B  12.8 %
  if                  73977 at  9    665793 B  11.5 %
  block               63464 at  8    507712 B   8.8 %
  target              39123 at 12    469476 B   8.1 %
  short i32.const    371255 at  1    371255 B   6.4 %
  call                13244 at 27    357588 B   6.2 %
  return_call          8524 at 27    230148 B   4.0 %
  loop                 4707 at 27    127089 B   2.2 %
  i64.const            6537 at  9     58833 B   1.0 %
  else                 3313 at  8     26504 B   0.5 %
  br_table             2386 at  4      9544 B   0.2 %
  global                968 at  7      6776 B   0.1 %
  of the targets 5773 go where an index past the table does: 69276 B
```

From `wasm-record.mjs, the first 40 regions of each 32-bit image of the stand, CACHE_VERSION 291, node 24.24.0, Linux x64`. The engine makes the record as a module is compiled, for each function whether it runs or not, and holds it as long as the module. Prices are bytes an instruction, a br_table's 12 a target besides; an instruction not listed holds nothing. They are the engine's version's: WebKitGTK 2.52.6 and a Mac's Safari 26.6.2 hold a constant, Bun 1.5.0 does not (`--engine bun`); the loop's price for Safari is a guess. Compare the record of two trees, not a tree with a tab: a function and a module hold some more, which is not measured. `--calibrate` says what each kind holds on the Bun that runs it, a tenth of a megabyte either way: a loop came to 41 to 65 bytes more than a block, a target to 9 to 13, a constant to none; take it again when the engine is another.

### Is a recorded stretch of a game's run whole, what does the game's own code take a frame with no engine and no graphics around it, and how do its calls, returns and jumps go?

[`translator/stretch-play.mjs`](translator/stretch-play.mjs): `node tools/translator/stretch-play.mjs FILE [--root TREE] [--cork JSON] [--ways] (FILE from game.mjs --stretch or stretch-trim.mjs)`

```
frames9.stretch: 300 M instructions, 30 frames, 120 of the guest's 64 KB frames backed at its start
met as recorded: 42618 crossings
the program's code alone: 434 ms, 691 M instructions a second
a frame: 10.00 M instructions, the most 10.00; 11.83 ms, the longest 54.72
not in it: the engine's work at the crossings and between turns, 5180 of the recorded run's 5510 ms, and the graphics
by the thousand of 300 M instructions:
  calls: CALL_FORMED 0.00, CALL_PREDICTED 0.00, CALL_LINKED 18.10, CALL_REL 0.00, CALL_INDIRECT 18.10, CALL_LEFT 0.00, CALL_ELSEWHERE 0.00, EMPTY_RETURN 0.00
  a callee was apart for: APART_UNPREDICTED 18.10, APART_MISSED 0.00, APART_TRANSLATED 0.00, APART_BLOCKS 0.00, APART_BYTES 0.00, APART_SHAPE 0.00, APART_NESTED 0.00, APART_FULL 0.00
  returns: RET_FORMED 0.00, RET_TO_CALL 18.10, RET_LEFT 0.06
  jumps back: JUMP_LOOP 18.06, JUMP_DISPATCH 0.00, JUMP_OUT 0.00
  through the entry hash: TRANSFER 0.06
```

From `stretch-play.mjs frames9.stretch --ways, a Direct3D 9 program of our own (tools/fixtures/d3d9-frames-program.mjs) recorded in headless Chrome over the fake GPU with --stretch-millions 400 --stretch-proof 300, node 24.24.0, 4 cores, 2026-12-24`. The first line is what the record holds. `met as recorded` is the check: every crossing came in its order, at its address and, recorded with --stretch-proof, with the guest's memory as it was; anything else ends in `not measured` and where. Then the program's code alone, from an empty translator, by this machine's clock: noise is in it, so two trees are compared by pe-count.mjs --stretch. A frame is from one present to the next; the times are taken at the first crossing after each. The last line is what is missing: the engine's JavaScript, by the share it had in the recorded run (which ran on the virtual clock with its translator on the same thread, so not the share of a run as played), and the graphics. With --ways the last lines count how control went between blocks, by the thousand of the program's instructions: a formed or predicted call and a RET_FORMED are jumps inside a region, a linked or indirect one and a RET_TO_CALL a wasm call with the registers written out, a LEFT and a TRANSFER a trip through the entry hash or the host. `a callee was apart for` says why a call was no jump; JUMP_DISPATCH is a jump back that no wasm loop held. With --ways the last table says how often the regions hold the same guest code and why: `callee` formed into its caller, a region that starts `after` a call, at a `loop` or in the `middle` of another that holds the same code, `joined` paths of two regions; for each, the wasm that holding it once would save and the ways between regions it would add by the thousand instructions - a cause with much of the first and none of the second is a copy that buys nothing. The line under it parts `again`: another x87 `top`, compiled in another `form`, or both. With --image, a line an image says how many pages of its code in the record are the file's, and `by the images' functions` how often a rule met something: starts formed first, hot blocks the map does not know, those at another x87 top or whose start has not run, the stops given and to how many regions.

### How is a recorded stretch of a game's run made small enough to keep?

[`translator/stretch-trim.mjs`](translator/stretch-trim.mjs): `node tools/translator/stretch-trim.mjs FILE OUT.zst (FILE from game.mjs --stretch, with --stretch-proof)`

```
7250 pages of the image met (29.7 MB), 5459 crossings met as recorded; cod4.zst: 9.9 MB
```

From `stretch-trim.mjs of 2004 M instructions of the Call of Duty 4 demo's bog_a, 78 frames, recorded in headless Chrome over the fake GPU, node 24.24.0, 4 cores, 2026-12-23`. The record was 417 MB: all the guest held at the stretch's start. What is kept are the pages its program reads or writes in it; the journal is whole. The crossings are those of the last of four plays, the kept file's own, held to its record: a page missed would end it in `not measured`. The sums of the memory are of the kept pages from here on, so a trimmed record is checked against itself, not against the run. The translator also reads code the program never runs, and a page of it is zeros here: compare trimmed with trimmed. The tools that play a stretch read the .zst as it is. It holds a game's own code and data: never into the repository, only its hash.

### What do a program's own translated modules cost a tab, by who holds it: V8's malloc, its machine code, its heaps?

[`translator/module-owners.mjs`](translator/module-owners.mjs): `node tools/translator/module-owners.mjs <seed file from tools/run/game.mjs --export-translations> [--every N]`

```
126 modules, 14.7 MB of wasm; what they add, in MB and in times their bytes:
  held, nothing compiled: 22.4 (1.53x); malloc 19.0 (1.29x), malloc's free room 1.2 (0.08x), machine code 0.5 (0.04x), V8 heaps 0.0 (0.00x)
  every function by the baseline compiler: 83.5 (5.68x); malloc 30.9 (2.10x), malloc's free room 7.3 (0.50x), machine code 43.5 (2.96x), V8 heaps 0.0 (0.00x)
  every function by the optimising compiler: 194.6 (13.24x); malloc 45.9 (3.12x), malloc's free room 38.6 (2.63x), machine code 67.4 (4.59x), V8 heaps 0.0 (0.00x)
```

From `--every 8 of the seed of 90 s of System Shock's demo (Direct3D 11, fake GPU), Chrome 159 headless, 4-core Linux VM, 2026-12-24`. The first line is the floor: V8 copies a module's bytes and writes down what is in it before anything runs. The others are every function compiled once, by one compiler; a run holds the floor for every module and, for what it entered, the second and for its hot functions the third as well. Times their bytes is what a byte of wasm less would save.

### How much resident memory does a translated module cost past its bytes, compiled lazily, by the baseline compiler or by the optimising one?

[`translator/module-memory.mjs`](translator/module-memory.mjs): `node --expose-gc [--no-wasm-lazy-compilation --no-wasm-tier-up | --no-wasm-lazy-compilation --no-liftoff] tools/translator/module-memory.mjs [--regions N]`

```
node v26.13.1 (defaults): 837 modules, 9.6 MiB of wasm; resident +15.5 MiB, 1.62 times their bytes
node v26.13.1 --no-wasm-lazy-compilation --no-wasm-tier-up: 837 modules, 9.6 MiB of wasm; resident +35.9 MiB, 3.75 times their bytes
node v26.13.1 --no-wasm-lazy-compilation --no-liftoff: 837 modules, 9.6 MiB of wasm; resident +58.3 MiB, 6.09 times their bytes
```

From `module-memory.mjs under node 26.13.1 (V8 14.6) with each set of flags, the micro benchmark's first 40 regions of each image`. The multiple is what holding a module costs over its wasm bytes: lazily compiled, nothing has run; the other two lines are every function compiled by Liftoff or TurboFan. A program pays the first for every module and between the other two for what ran. Resident memory moves by a few per cent run to run.

### How many wasm modules, region functions and bytes does the translator make and keep alive over a run whose code moves on, on one executor or two?

[`translator/live-modules.mjs`](translator/live-modules.mjs): `node --expose-gc tools/translator/live-modules.mjs [--bits 32|64|both] [--executors 1|2|both] [--scale X] [--share] [--json] [--set key=value ...]`

```
inputs: translation zone, store a process (in memory, alone an executor), atomics with several executors; no translation worker, no disk
32-bit, 1 executor, scale 0.25
 phase    published   held  alive  before    made modules  held KiB  made KiB
 load          1028   1028   1028    1029    1029      15       746       757
 menu          1286   1286   1286    1286    2574      35       930      1895
 level1        2057   2057   2057    2057    6675      71      1482      4842
 menu          2314   2314   2314    2314    6932      79      1679      5039
 level2        2058   2058   2058    2058   11162     117      1488      8097
 level1        4108   4236   4236    4236   13340     141      3054      9662
 peak held 4412 functions, 3184 KiB; peak alive before a collection 6544; made 13340 for 4364 published at most (3.06x); relinks 3, adoptions 0, let go cold 29; compiled in the process 13340 functions in 144 modules; 67.4 s of this machine
32-bit, 2 executors, scale 0.25
 phase    published   held  alive  before    made modules  held KiB  made KiB
 load          2187   2199   2199    2199    4524      62      1567      3252
 menu          2703   2721   2721    2721    5047      91      2007      3703
 level1        4498   4504   4504   11831   14157     188      3219     10103
 menu          5010   5242   5242    5242   14895     206      3736     10620
 level2        4693   4709   4709   13905   23558     292      3316     16674
 level1        6763   6846   6846    6846   28322     373      4860     20084
 peak held 9615 functions, 6760 KiB; peak alive before a collection 13905; made 28322 for 9110 published at most (3.11x); relinks 8, adoptions 4, let go cold 77; compiled in the process 28322 functions in 375 modules; 212.0 s of this machine
```

From `live-modules.mjs --bits 32 --executors both, default scale 0.25, one run per configuration, Node 26.15.0 on macOS arm64 (Apple M1) with tests running alongside, 2026-12-21`. Each row sums the executors at a phase end. `published` counts running regions. `held` counts all region functions in their modules. `before` and `alive` count functions in live compiled modules before and after a forced collection. The engine's collection timing affects `before`. `made` includes recompilations from the store and relinks. The multiple divides `made` by the largest published total sampled about every 3 ms of guest work and at each phase end (`peak.published` in JSON). With two executors, the peak was 9,110 regions. No phase ended with more than 6,763. The process count includes a compilation just once even when both executors use the module with `--share`. Run measurements one at a time because they count compilations across the process.

### What are the wasm bytes a run translates made of: the guest's own work, the memory path, flags, exits, x87 bookkeeping, dispatch, against the guest bytes they cover?

[`translator/emit-bytes.mjs`](translator/emit-bytes.mjs): `node tools/translator/emit-bytes.mjs [--bits 32|64] [--space GIB] [--warm N] [--top N] [--cork JSON] [--weights FILE] [workload... | --stretch FILE | --exe FILE [--args TEXT]]`

```
32-bit in a space game-pc24 game-sse game-x87 lua-x87: written 3832096 B, made 3910254 B; guest code in live regions 114130 B (55228 distinct): 34.3 wasm B a guest byte, 70.8 a distinct one
  memory path        1062879  27.7%    9.31 a guest byte;  memory.js:takeFrameEntry 3.5%, memory.js:emitGroupChecks 3.4%, encoder.js:framed 2.2%, memory.js:closedUnder 2.2%
  exits, epilogue     833741  21.8%    7.31 a guest byte;  region.js:fillDeferred 14.6%, region.js:exitFrameEntry 3.1%, region.js:storeLocal 2.1%, region.js:exitCode 0.6%
  integer work        791642  20.7%    6.94 a guest byte;  integer.js:callAndReturn 3.1%, integer.js:readOp 3.0%, integer.js:linkedCall 2.2%, integer.js:emitAddress 1.8%
```

From `emit-bytes.mjs --bits 32 --space 2 --top 4 lua game (CACHE_VERSION 215), node 24.22.3, Linux x64`. Each byte the emitter writes goes to the innermost function of its call stack that says what it is for (a state field's base goes with the field's read or write); a function of region.js that says nothing passes it on to its caller. "written" close to "made" says the parts add up to the modules: the difference is the module's own sections and the bytes rewritten. The share is of what was written; "a guest byte" divides by the guest code the live regions hold. The functions after each part are its largest, each with its share of the whole. "in a space" is what a Windows process runs, each access through the frame table: about a third more bytes than "flat" (25.8 a guest byte for the same run), so weigh a change there. With --weights (`jsc-code.mjs --weights`) each instruction counts for the machine code JavaScriptCore's baseline compiler makes of one on average, and the shares are of that.

### What machine code does JavaScriptCore's baseline compiler (BBQ) make of a run's translated modules, by wasm instruction?

[`translator/jsc-code.mjs`](translator/jsc-code.mjs): `node tools/translator/jsc-code.mjs REPORT.json SEED [--jsc PATH] [--top 30] [--weights FILE]`

```
947 modules of 954; 4681 functions, 27.51 MiB of wasm, 70.23 of BBQ's machine code: 2.55 bytes a byte
  GetLocal                       16.07  22.9 %    3632182 of 4.6 bytes
  SetLocal                        8.12  11.6 %    1571123 of 5.4 bytes
  Call                            5.89   8.4 %      62442 of 98.9 bytes
  I32Load                         4.84   6.9 %     454531 of 11.2 bytes
  I32Store                        3.65   5.2 %     370219 of 10.3 bytes
  TeeLocal                        2.96   4.2 %     674413 of 4.6 bytes
  If                              2.70   3.8 %     344241 of 8.2 bytes
  (a local zeroed at entry)       2.53   3.6 %
```

From `the live modules of a Doom 3 demo run translated as for Safari (regions of 16 blocks, memory through the frame table), jsc 2.52.6, Linux x64, 2026-12-31`. The engine prints its code under each instruction as it compiles, so this is a count, not an estimate; every function is compiled once, by BBQ alone. A run in Safari holds less of it (functions never entered enough stay in the interpreter) and more (what the optimising compiler replaced waits for a collection), so read the shares and bytes an instruction, not the sum. The machine's own code: arm64 differs from x64. An instruction of 0 bytes was folded into the one that takes its value. The late paths are what lies past a function's end: slow ways and the calls that tier it up.

### How much machine code does JavaScriptCore have for our modules as they warm, and does what its first compiler made go once the second's is there?

[`translator/jsc-warm.mjs`](translator/jsc-warm.mjs): `node tools/translator/jsc-warm.mjs FOLDER [--jsc PATH] [--modules N] [--idle N] [--json]`

```
792 modules, 1539 regions, 9.2 MB of wasm
made, none called               1.0 MB of machine code, 0.11 a byte of wasm
called 1 times                  1.0 MB of machine code, 0.11 a byte of wasm
called 21 times                10.9 MB of machine code, 1.18 a byte of wasm
called 221 times               23.2 MB of machine code, 2.51 a byte of wasm
called 2221 times              23.2 MB of machine code, 2.51 a byte of wasm
called 6221 times              38.2 MB of machine code, 4.14 a byte of wasm
called 10221 times             38.2 MB of machine code, 4.14 a byte of wasm
the heap collected             38.2 MB of machine code, 4.14 a byte of wasm
called and collected again     38.2 MB of machine code, 4.14 a byte of wasm
```

From `jsc-warm.mjs over the modules of a stretch of Doom 3's demo (regions of 16 blocks), --idle 1, jsc 2.52.6, Linux x64, 4-core VM, 2027-01-01`. Resident machine code past what the shell had before the modules. 2.5 is BBQ's code of every region; the step to 4.1 is OMG's beside it, as the one sleeping thread (`--idle 1`) never collects. Without `--idle` the last lines fall to 1.8: OMG's alone. What a region does on a memory of zeros is next to nothing, so the calls say nothing of speed. `cork`'s `code_room.rs` reckons by the 2.5 and the 4.15: a build of the engine or a change of the emitter that moves them moves `codeRoom`.

### How many of a run's regions had an earlier run of the program made alike, and how much of what was interpreted would a list of them have spared?

[`translator/recipe.mjs`](translator/recipe.mjs): `node tools/translator/recipe.mjs one.json two.json [--ahead 200,500,1000] [--json], each from game.mjs ... --executors 1 --cork-config '{"madeLog":"rows"}' --made FILE`

```
the second run made 3038 regions of 1518 KB; the first had one there 94.9 % (94.2 % of the bytes), of the same bytes 89.6 % (84.2 % of the bytes), made alike 89.6 % (84.0 % of the bytes)
          s  M interp.   not madeby the list  200 ahead  500 ahead 1000 ahead
          0       14.7    100.0 %     95.5 %     41.5 %     93.9 %     94.1 %
         10       22.9     99.9 %     95.5 %     95.5 %     95.5 %     95.5 %
         20       11.0     91.1 %     83.3 %     83.3 %     83.3 %     83.3 %
         30       14.5     99.0 %     95.4 %     95.4 %     95.4 %     95.4 %
         40        2.9     85.8 %     81.3 %     81.3 %     81.3 %     81.3 %
         50        0.1     82.9 %     44.7 %     44.7 %     44.7 %     44.7 %
        all       66.5     97.6 %     92.2 %     80.3 %     91.8 %     91.9 %
```

From `Doom 3's demo twice, Chrome 159 headless, fake GPU, 512 MB, one executor, 120 s, Linux x64, 4-core VM, 2027-01-01; six of its thirteen stretches`. `not made`: interpreted where the run had no region by then. `by the list`: of all interpreted, what lies in the earlier run's regions; `N ahead`: in those no more than N past the last one this run had come to, as a translator reading the list ahead would have them. Times are by stretches of 10 s, so what came within one is not told in order. It is a share of what was interpreted, which is a second of Doom 3's load: weigh it by the first column. With two executors a busy one may not have answered, and the file is refused.

### How many times over does a run's translated code hold the same guest code, by executor's layout and over all?

[`translator/overlap.mjs`](translator/overlap.mjs): `node tools/translator/overlap.mjs <seed file from tools/run/game.mjs --export-translations>`

```
seed-mmu.bin: wasm 479.0 MB
  layout 065b622d: 5931 regions; 106799 blocks, held by 2.51 regions each; guest code 4725537 bytes in the regions, 1876961 distinct (2.52x); 302 regions of the same bytes and top as another
    held by most regions: 0x3f9ef3e x265, 0x3f9ef47 x265, 0x3f9ef51 x265, 0x3f9ef56 x265, 0x3f9ef5c x265, 0x3f9ef62 x265
  layout f1398563: 4924 regions; 94314 blocks, held by 2.50 regions each; guest code 3978850 bytes in the regions, 1627951 distinct (2.44x); 114 regions of the same bytes and top as another
  all: 10855 regions; 116179 blocks, held by 4.33 regions each; guest code 8712503 bytes in the regions, 2041685 distinct (4.27x); 3699 regions of the same bytes and top as another
  blocks translated under more than one layout: 84934 of the first's 106799
```

From `the translations of one 220 s run of a 3D shooter's demo level (tools/run/game.mjs, three executors, the stand's configuration), cork at 164277ae7`. One layout is the process's first executor's, the other the one every other executor shares: a block under both was translated twice for the two. Within a layout, the multiple over 1 is code several regions hold - callees formed into each caller, a function formed around a loop translated before it, regions formed again at blocks a capped region left out. A seed holds every region the run stored, those it let go included; the report's `overlap` line is the live regions'.

### Which function of a system or runtime DLL is hot?

[`translator/pdb-hot.mjs`](translator/pdb-hot.mjs): `node tools/translator/pdb-hot.mjs <blocks.json> <image.dll> <image.pdb> <base-hex> [top]`

```
48991 public symbols; the image 55.6% of 2436222218 block executions
  2.11%  ?mark_object_simple1@gc_heap@WKS@@KGXPAE@Z
  1.68%  ?relocate_address@gc_heap@WKS@@KGXPAPAE@Z
  1.43%  ?relocate_survivors_in_plug@gc_heap@WKS@@KGXPAE0PAUrelocate_args@12@@Z
  1.41%  ?FillEntryDataForAncestor@MethodDataObject@MethodTable@@IAEXPAV2@@Z
```

From `pdb-hot.mjs dbg/leak/swapper-ngen-load-blocks.json clr.dll dbg/sym/clr.pdb 2dea000`. The image's share of the run's block executions, then its public functions by share: here the CLR's garbage collector (mark, relocate) leads The Swapper's ngen load.

### What is the code at module+offset, as a profile names it?

[`translator/disasm.mjs`](translator/disasm.mjs): `node tools/translator/disasm.mjs <bundle-id | bundle.btl> <module> <offset[:count]> (Python with capstone)`

```
== clr.dll+0xb5a08
  000b5a08  8d65f4               lea      esp, [ebp - 0xc]
  000b5a0b  5f                   pop      edi
  000b5a0c  5e                   pop      esi
  000b5a0d  8b4dfc               mov      ecx, dword ptr [ebp - 4]
  000b5a10  33cd                 xor      ecx, ebp
```

From `disasm.mjs steam-231160-net clr.dll b5a08:8`. Offset in the module, bytes, instruction: the hottest clr.dll address of the ngen load is a function's epilogue (its security cookie check, then ret 4).

### What does one exception cost a program, SEH and C++, by the frames it passes?

[`translator/exception-bench.mjs`](translator/exception-bench.mjs): `node tools/translator/exception-bench.mjs [--rounds 3] [--bits 32|64]`

```
us an exception, the median of 1 rounds of 3000 (min..max); node 24.24.0, Intel(R) Xeon(R) Processor @ 2.80GHz, load 6.4 on 4 cores
64-bit seh    0 frames    301.6  (301.6..301.6)
64-bit c++    0 frames    518.9  (518.9..518.9)
64-bit seh    8 frames    299.1  (299.1..299.1)
64-bit c++    8 frames   1147.4  (1147.4..1147.4)
64-bit seh   32 frames    744.7  (744.7..744.7)
64-bit c++   32 frames   2846.9  (2846.9..2846.9)
```

From `exception-bench.mjs --rounds 1 --bits 64, on a machine doing other work (its load on the first line)`. us from the raise to the handler's block, 3000 of each after 200 to warm. The c++ rows destroy an object in every frame, so their growth by frames is what one destructor called in an unwind costs; the seh rows' growth is the walk alone. The first line's load says whether the times can be compared with another run's: on a busy machine compare CPU time, the two trees in turn.

### What does one call into the host, or one maths operation, cost?

[`translator/host-call-bench.mjs`](translator/host-call-bench.mjs): `node tools/translator/host-call-bench.mjs [N] --call SPEC... | --math [--rows RE]`

```
N 2000000, 3 rounds; ns a call is the median over the rounds; node 26.13.1, V8 14.6.202.34-node.40, branch hints read
                                this ns/call      min..max  host calls
KERNEL32.dll!lstrlenA(s:a)                24         2..27           1
KERNEL32.dll!GetACP()                    204      190..214     2000001
```

From `host-call-bench.mjs 2000000 --rounds 3 --call 'KERNEL32.dll!lstrlenA(s:a)' --call 'KERNEL32.dll!GetACP()'`. ns a call over the loop without it, the spread of the rounds, and the host calls the bridge counted: lstrlenA is guest code (1 host call, the exit), GetACP crosses every time, about 200 ns. A spread wider than the median is noise: raise N.

### Where do several executors beat one?

[`translator/executor-sweep.mjs`](translator/executor-sweep.mjs): `node tools/translator/executor-sweep.mjs [--threads 1,2,3] [--executors 1,2,3,4] [--reps 3]`

```
T=2 K=- H=- E=1  best3 1.55s [1.26 1.83 1.56]  x1.00 vs E=1  1807 MIPS (2.80 G)  elsewhere 0% 0 calls
T=2 K=- H=- E=2  best3 1.01s [0.96 1.32 0.77]  x1.53 vs E=1  2762 MIPS (2.80 G)  elsewhere 53% 2 calls
best of several executors: T=2 K=- H=- E=2  x1.53
```

From `executor-sweep.mjs --threads 2 --executors 1,2 --host 0 --sync 0 --reps 3`. A row a point: the mean of its three fastest runs [each run], the ratio to one executor, MIPS, and the share run elsewhere. Here two threads ran 1.53 times as fast on two executors. Runs of one point that differ threefold (an earlier run of this sweep on the loaded machine gave 7.23 against 0.78 s) are the machine, not the engine: rerun on a quiet one.

### What does code that runs once a frame cost: by the rule of hot code, all of it translated, and none?

[`translator/island.mjs`](translator/island.mjs): `node tools/translator/island.mjs [--places 1000,4000,16000] [--pieces N] [--alike] [--rest M] [--executors 1|2] [--changing] [--bits 32|64] [--warm 200] [--frames 20] [--reps 3] [--arms by,all,none]`

```
32-bit, 1 executor(s), 0 M of a loop a frame (0.0 ms), 260 frames before, 20 timed, median of 3 [least, most], node v24.24.0
  places  translated      ms a frame  of 33 ms  ns/instr  interpreted  anew  regions   wasm MB
     200  by rule      0.07 [0.07, 0.09]    0 %       5.4         0 %   0 %      202       0.7
     200  all of it    0.09 [0.09, 0.12]    0 %       6.9         0 %   0 %      202       0.7
     200  none of it   0.30 [0.30, 0.31]    1 %      23.3       132 %   0 %        0       0.0
    4000  by rule      3.80 [3.61, 4.22]   11 %      14.6        12 %   0 %     3642      12.0
    4000  all of it    2.61 [2.28, 2.84]    8 %      10.0         0 %   0 %     4002      12.8
    4000  none of it 18.46 [18.44, 18.53]   55 %      71.0       132 %  95 %        0       0.0
```

From `island.mjs --pieces 8 --places 200,4000 --warm 260 --reps 3, node 24.24.0, 4 cores at 2.3 GHz, nothing else at work, 2027-01-01`. A place is a function of its own called once a frame, each piece of it some eight instructions, of other kinds than the next piece's. The three arms are the rule as it stands, a threshold of two, and no translation. "interpreted" is the share of the places' instructions the interpreter ran, reckoned at seven and a half a piece (the pieces here have a third more, so none translated is over a hundred), "anew" how much of that it read again, having no record of it any more. With --alike every piece is the same and the interpreter looks twice as fast as on a program: judge nothing by it. Give --warm more than the 128 frames a start needs to be hot, or the timed frames are those that translate. A spread of more than a tenth is the machine: run it again.

### Whose is a function a CPU profile of Chrome names by its number alone, as 000f386a[84]: which module of ours, and which function of its Rust?

[`translator/wasm-names.mjs`](translator/wasm-names.mjs): `node tools/translator/wasm-names.mjs [MODULE[INDEX,...]]...`

```
000f386a: modules/cork/src/interp-run.bytes.js, over a shared memory
  [84] run::run_step::run_loop
  [66] run::run_integer::one
  [139] turn
```

From `a profile of Call of Duty 4's battle on 69335180c5, node 24.24.0, Linux x64`. Run it in the tree the build came from: a large module is known by its length alone, and another tree's has another. With nothing asked it lists the modules. One it does not know is a run's own: a batch of regions, whose functions are named by their addresses, the helpers, or Cellar's.

### What does a turn of the scheduler cost, and does it grow with the threads a program has made?

[`bench/turn-bench.mjs`](bench/turn-bench.mjs): `node tools/bench/turn-bench.mjs [--root DIR]`

```
a turn, executors 1: 10 threads 1.66 us, 100 threads 1.99 us, 1000 threads 1.95 us
a turn, executors 2: 10 threads 2.58 us, 100 threads 2.84 us, 1000 threads 2.66 us
```

From `node tools/bench/turn-bench.mjs, Node 24.24.0, a 4-core VM with other work on it, 2026-12-24`. Microseconds of the scheduler alone, two threads ready, a third blocked, the rest ended. A line that grows from left to right is a walk over every thread in a turn; the numbers are this machine's. --root measures another checkout.

### What does a call into the host cost a program, and each structure the host reads or writes in it?

[`bench/call-cost.mjs`](bench/call-cost.mjs): `node tools/bench/call-cost.mjs [--calls 400000] [--runs 5] [--bits 32,64] [--dist DIR]`

```
IsWindow                        nothing             32-bit   715 (695-916)  64-bit   960 (924-1119)
IsRectEmpty   stack             reads 4             32-bit   944 (905-1089)  64-bit  1192 (1160-1224)
SetRectEmpty  stack             writes 4            32-bit  1347 (1064-1645)  64-bit  1480 (1310-1571)
SetRectEmpty  data              writes 4            32-bit  1154 (1088-1732)  64-bit  1375 (1347-1519)
IntersectRect stack, data, data reads 8, writes 4   32-bit  1938 (1746-2984)  64-bit  2195 (2123-2536)
```

From `node tools/bench/call-cost.mjs, Node 24.24.0, a 4-core VM at 2.1 GHz with no other work, 2027-01-01`. Nanoseconds a call: the median, the least and the most of the runs. IsWindow of no window touches no memory, so it is the crossing itself; what another function costs over it is its structures. The loop does nothing else, so the engine's code stays in the processor's cache. A game works through megabytes of its own between two calls, and then a call costs several times more: with 16 MB stored into between them, IsWindow took 7.0 us in the host and GetCursorPos 13.5, against 0.5 and 0.9 in a loop (medians, the same VM). So judge a change meant for games by what a call touches, not by this loop alone.

### What does mixing a block of sound cost the audio thread, by the voices playing, and a frame of an MP3 the engine's, in Rust and in the JavaScript it replaced?

[`bench/sound-mix.mjs`](bench/sound-mix.mjs): `node tools/bench/sound-mix.mjs [--runs 9] [--blocks 1000]`

```
  1 voices, 22050 Hz, 1 ch:  Rust 1.3 (1.2-1.9), first 738;  JavaScript 5.1 (5.0-5.7), first 863
 30 voices, 22050 Hz, 1 ch:  Rust 30.1 (29.6-30.4), first 43;  JavaScript 98.0 (97.3-100.7), first 157
 60 voices, 44100 Hz, 2 ch:  Rust 65.1 (65.0-65.5), first 79;  JavaScript 221.2 (219.4-226.2), first 286
an MP3 frame of 26122 us, 44100 Hz, 2 ch:  Rust 97.5 (91.8-135.8), first 9186;  JavaScript 285.7 (281.2-305.4), first 7986
```

From `node tools/bench/sound-mix.mjs, Node 22.24.0, a 4-core VM at 2.1 GHz with no other work, 2027-01-01`. Microseconds a block of 128 frames: the median, the least and the most of nine runs, and the first block of a device just made, which has its code compiled in it. A block lasts 2667 us at 48 kHz, and the browser's own share comes out of that too: a click is heard where the first or the most comes near it. The first MP3 frame makes the numbers decoding reads, once a run.

### What does the road to the guest's memory cost a program that lives in its heap: at a constant, where the bottle's memory is one run, or by the frame table?

[`bench/memory-road.mjs`](bench/memory-road.mjs): `node tools/bench/memory-road.mjs [--memory 512,1024] [--heap 200] [--stretch 32] [--repeats 16] [--passes 6] [--rounds 6] [--walk scattered,ordered] [--page]`

```
node v24.24.0: a heap of 200 MB, 32 KB 16 times and on
scattered, 40.3 G instructions an arm:
512 MB               oneRun false  0.81 G/s (0.78-0.82)
1024 MB              oneRun true  1.28 G/s (1.23-1.42)  x1.58 of the first, faster in 6 of 6
1024 MB, run off     oneRun false  0.84 G/s (0.78-0.86)  x1.04 of the first, faster in 5 of 6
ordered, 20.1 G instructions an arm:
512 MB               oneRun false  4.98 G/s (4.45-6.74)
1024 MB              oneRun true  6.81 G/s (6.31-8.59)  x1.38 of the first, faster in 6 of 6
1024 MB, run off     oneRun false  5.16 G/s (4.23-6.26)  x0.98 of the first, faster in 3 of 6
```

From `memory-road.mjs --rounds 6, core at 42fd8ff3b with Cellar e1c50ba5, node 24.24.0, 4-core VM, 2026-12-24`. Each arm is a bottle size and says the road it was on; the last is the largest size with the run off, and what a size gains by its road alone that arm loses again: here all of it. Judge by the rounds won against the first, not by the medians, on a machine that swings. Scattered, each access is looked at by itself; in order the translator looks at a loop's together, and a game lies between. `not measured` is an arm that did not get the road it was given.

### Does the translator do here the work recorded, to the unit, and how fast is it on this machine -- or how fast is one checkout against another?

[`bench/stand.mjs`](bench/stand.mjs): `node tools/bench/stand.mjs [--roots A,B] [--bits 32|64|both] [--only a,b] [--space GIB[,GIB...]] [--work] [--write]`

```
calls512-scatter-x87        519 MIPS  noise ±27.8 %  work as recorded
vcall-x87                  5365 MIPS  noise ±15.4 %  work as recorded
vm-x87                     3803 MIPS  noise ±1.6 %  work as recorded
calls512-scatter-x64        631 MIPS  noise ±4.8 %  work as recorded
vcall-x64                  3979 MIPS  noise ±2.7 %  work as recorded
vm-x64                     2477 MIPS  noise ±2.1 %  work as recorded
geometric mean, 32-bit: 2196 MIPS
geometric mean, 64-bit: 1839 MIPS
```

From `node tools/bench/stand.mjs --only vm,vcall,calls512-scatter on cork 94512c08 with the stand, Node 22.22.0, a 4-core Xeon VM at 2.10 GHz, 2026-11-14`. Each workload runs on the guest's own clock, so its work (instructions, regions, every way between regions) is the same on any machine: "as recorded" is the translator doing what expected.json says; DIFFERS is the code, never the machine. MIPS is this machine's speed, the median of 7 rounds; noise is how far those rounds part (half their interquartile range): a difference inside it is not one this machine shows, and a second run can land outside it when the engine optimises otherwise (lua-x87 1290 and 2069 MIPS in two runs here). With --roots A,B a ratio column gives B against A round by round. Since 2026-12-26 every workload runs in a space, as a process does: MIPS from before, the sample's above among them, are of code no program runs any more and are not to be compared.

### How much renderer CPU time, frame time and JS garbage do WebGPU queue writes and a mapped upload ring cost from shared memory?

[`bench/gpu-upload.mjs`](bench/gpu-upload.mjs): `node tools/bench/gpu-upload.mjs`

```
{"devices":[{"vendorId":4203,"deviceId":0,"vendorString":"Google Inc. (Apple)","deviceString":"ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Version 26.6.2 (Build 25G83))","driverVendor":"Apple","driv
{"product":"Chrome/159.0.8154.108","info":{"vendor":"apple","architecture":"metal-3","description":"","isFallbackAdapter":false,"depth":3},"pid":85091,"frames":48,"load":[7.1298828125,14.63134765625,1
{"summary":"a","kind":"buffer","size":16384,"usUpload":{"min":6.5,"median":6.6,"max":6.7},"jsBytesUpload":{"min":2.9,"median":3.1,"max":3.5},"msFrame":{"min":0.4,"median":0.5,"max":0.5}}
{"summary":"b","kind":"buffer","size":16384,"usUpload":{"min":1.5,"median":1.6,"max":1.8},"jsBytesUpload":{"min":5.7,"median":6.0,"max":6.3},"msFrame":{"min":0.1,"median":0.2,"max":0.2}}
{"summary":"c","kind":"buffer","size":16384,"usUpload":{"min":6.4,"median":6.5,"max":6.6},"jsBytesUpload":{"min":2.8,"median":2.9,"max":3.0},"msFrame":{"min":0.4,"median":0.5,"max":0.5}}
{"summary":"a","kind":"mix","size":0,"usUpload":{"min":1.1,"median":1.1,"max":1.2},"jsBytesUpload":{"min":1.0,"median":1.1,"max":1.1},"msFrame":{"min":0.2,"median":0.3,"max":0.3}}
{"summary":"b","kind":"mix","size":0,"usUpload":{"min":0.4,"median":0.5,"max":0.7},"jsBytesUpload":{"min":2.6,"median":2.6,"max":2.8},"msFrame":{"min":0.2,"median":0.2,"max":0.3}}
{"summary":"c","kind":"mix","size":0,"usUpload":{"min":1.0,"median":1.1,"max":1.1},"jsBytesUpload":{"min":1.1,"median":1.1,"max":1.2},"msFrame":{"min":0.2,"median":0.3,"max":0.3}}
```

From `undefined`. One line per arm and size: usUpload is the renderer time per upload (wall clock of a run, waits for the ring included), msFrame a frame of uploads, jsBytesUpload the bytes V8 allocated an upload during the run (sampled every 64 bytes, collected objects included, the frame's awaits shared out), min/median/max over the rounds. Every upload is read back and compared; a mismatch throws. Arms: a a queue write of a view a part, b a mapped ring of GPUBuffers, c a queue write by offsets into one view.

### What does the OpenGL graphics worker do per draw on the same captured calls in Chrome, Safari and Node?

[`bench/gl-core-stand.mjs`](bench/gl-core-stand.mjs): `node tools/bench/gl-core-stand.mjs [--capture FILE] [--only triangle|random|doom|capture] [--seed 17] [--runs 3] [--chrome [--diagnostics] | --safari PORT] [--json]`

```
{
  "frames": 128,
  "glDrawsPerFrame": 1,
  "gpuPerFrame": {
    "draws": 3,
    "bindings": 3,
    "bufferWrites": 1,
    "bufferBytes": 32,
    "textureBytes": 0
  },
  "usPerGLDraw": {
    "values": [
      46.7968862503767,
      48.20311814546585,
      46.13283835351467
    ],
    "median": 46.7968862503767,
    "min": 46.13283835351467,
    "max": 48.20311814546585
  },
  "sampledGraphicsBytesPerFrame": {
    "values": [
      580.59375,
      588.15625,
      543.125
    ],
    "median": 580.59375,
    "min": 543.125,
    "max": 588.15625
  },
  "workerHeapAfterGC": {
    "values": [
      7723620,
      7723660,
      7724140
    ],
    "median": 7723660,
    "min": 7723620,
    "max": 7724140
  }
}
```

From `node tools/bench/gl-core-stand.mjs --chrome --capture FILE --json (triangle fields only), Apple M1, Chrome 159.0.8154.113, Bottlify 7cb5c8bb28 with this probe, Cellar 66bd55d, 2026-12-27`. Build first (npm run build). --chrome starts a fresh headless Chrome with the project V8 defaults and engine diagnostics switched off as for release. --chrome --diagnostics enables them for comparison with the source runs. --safari PORT uses a running safaridriver -p PORT. --capture adds the marked game.mjs recording to the three generated scenes. Each stream has two checked replays with identical GPU commands and complete memory, then three fresh timed replays and three separate splits. Times are worker microseconds per GL draw call (including rejected calls), with a fake GPU and no engine thread. Renderer time covers synchronous drawing, clear, blit and present. The rest includes state, dispatch and waiting. Node and Chrome sample graphics allocations including garbage on separate runs (256-byte interval, fake device and capture files excluded). Chrome maps the worker profile to the source files, checks a deliberate allocation and excludes it. allocationProfiles contains bytes per window by site. workerHeapAtMark and workerHeapAfterGC cover the whole worker after forced GC at each boundary. workerHeapBeforeGC is taken after the profiler stops and before the final forced collection. Node reports the whole process JS heap after GC. These heap readings include the open replay. Missing measurements are null. Chunk sizes include shader translation. The hashes of commands and of queue write payloads are separate. Compare counts and bytes across runtimes before reading the times.

### What does an OpenGL program on another executor wait for the process's thread, by the call, when that thread has a computing thread of its own?

[`bench/gl-executor-waits.mjs`](bench/gl-executor-waits.mjs): `node --import ./modules/cork/src/testing/workspace.preload.js tools/bench/gl-executor-waits.mjs [FRAMES] [DRAWS] [lists]`

```
2000 frames of 60 draws in 2232 ms, exit code 0
calls executors waited on: 5081, 1.34 s waited, 5 for 5 ms or more (call, times, ms in all, the longest, of 5 ms or more):
  OPENGL32.dll!glDrawElements 2640 720.5 6.54 1
  GDI32.dll!SwapBuffers 2000 477.8 5.11 1
  (a held page) 406 52.1 3.61 0
  GDI32.dll!SetPixelFormat 1 30.1 30.14 1
  GDI32.dll!ChoosePixelFormat 1 25.7 25.72 1
  OPENGL32.dll!wglCreateContext 1 6.4 6.43 1
  OPENGL32.dll!wglMakeCurrent 1 5.0 4.99 0
  OPENGL32.dll!wglGetProcAddress 9 4.6 2.18 0
  and 11 calls more
```

From `node tools/bench/gl-executor-waits.mjs 2000 60 lists on dc63b10ee4, node 24.24.0, a shared Xeon at 2.30 GHz with 4 cores, a fake GPU, one run, 2027-01-02`. The same list a game's report has (calls executors waited on). SwapBuffers waits once a frame; any other call of a frame is one that found the command ring full, whichever it was, so simple calls are there as often as they are made, each as long as a draw. In both the ring is played before the call is answered. With lists a frame writes about 1.5 MB into the ring of one; without, a frame fits.

### What does a draw cost the engine's thread, and the graphics worker, when an OpenGL context's command ring is played for the worker, in time and in bytes allocated, and how many holds of the run's cache does a frame ask for?

[`bench/gl-ring-draws.mjs`](bench/gl-ring-draws.mjs): `node tools/bench/gl-ring-draws.mjs [--lights 30] [--indices 300] [--frames 24] [--batch 64] [--resident 3000] [--state doom|none] [--mode remote|direct] [--runs 3] [--sites 12] [--profile <file>] [--watch clock|cellar-stamps] [--dynamic] [--ring copy|place] [--models 1] [--fresh 0] [--capture FILE [--scene triangle|random --seed N]]`

```
remote, state doom, 690 draws a frame of 300 indices, 64 a ring run, 3000 other ranges kept, 24 frames (median of the last 21); node 26.15.0
run 1: 6.79 µs a draw (min 6.17, max 77.43), wire 690 bytes a draw, 0.0 holds a frame; worker 17.17 µs a draw (min 13.17)
run 2: 22.81 µs a draw (min 7.62, max 93.66), wire 690 bytes a draw, 0.0 holds a frame; worker 33.02 µs a draw (min 14.17)
run 3: 9.12 µs a draw (min 7.25, max 89.73), wire 690 bytes a draw, 0.0 holds a frame; worker 30.42 µs a draw (min 13.55)
allocated a frame, sampled: engine 493 KB, worker 2018 KB
  engine  299 KB  subarray :0
  engine   29 KB  playRun commands.js:413
  engine   26 KB  drawElementsWith context-arrays.js:1512
  worker  487 KB  (anonymous) fake-device.fixture.js:641
  worker  310 KB  record gpu.js:4013
  worker  125 KB  typed wire.js:753
```

From `node tools/bench/gl-ring-draws.mjs --runs 3 (the sites from a run more under --no-turbo-inlining --no-maglev-inlining) on core 052a1f213 with the ring's pieces, marks and kept ranges reused and the draw's state key and bindings found without being made, an 8 GB M-series Mac shared with other jobs (load average above 20), 2026-12-18`. A line a run: the median over the frames of the engine's time a draw in playRing, its fastest and slowest frame, the wire's bytes a draw, the holds a frame asks the run's cache for on both sides (Doom 3's two vertex stores made anew every frame; a graphics worker's hold waits for the engine's thread, so it should be 0), then the played side's time a draw, measured apart. Then one run more under V8's sampling heap profiler: the bytes each side allocates a frame, garbage included, which is what fills a worker's young generation, and the functions that allocate most of them on each side (a function's own bytes). A line before them says whether each is booked on the function that allocated, which the run proves by garbage of its own: V8 books what a small function makes on the caller it was compiled into, and only node's --no-turbo-inlining --no-maglev-inlining keeps them apart. A side is told by marks in the samples' order. The frame is Doom 3's lit room (30 lights, 690 draws: depth, stencil shadows, interactions, GUI). The processor's write clock watches the ranges, as a run's engine does, with another executor running at every other ring read (--watch cellar-stamps watches by Cellar's write stamps instead); --dynamic gives it what a Doom 3 run has besides: the shadow volumes' vertices put by glBufferSubDataARB and their indices written again each frame. Doom 3's run on 052a1f213 allocated 1.3 MB a frame in the graphics worker and 0.55 MB in the engine; the bench on 052a1f213 gives 2.4 MB and 0.8 MB, of which the fake GPU's own (fake-device.fixture.js, about 0.65 MB) and the test port's reads of guest memory (subarray, about 0.3 MB on the engine) are the bench's, not the engine's. On a loaded machine the min is the steadier figure. Here the worker's 2 MB a frame is mostly the fake GPU, the recorded draw itself (record), which lives until the replay, and the wire's typed views. The run's cache lies in the run's memory, as a run's does. --ring has the ring pinned, as a game's is, and its runs sent as copies or played by the worker where they lie. --models spreads the static vertices over that many buffer objects; --fresh makes that many textures anew each frame, and each run's bind groups line says what the backend's bind-group cache made, found again, holds and let go of: with --fresh 4 it made about 16 groups a frame, 9822 in 600 frames, holding 5756 of them (two generations of 4096 at most); before the cache had generations it held every one it made.

### How much does one executor range lookup, quiet spin poll or page event cost?

[`bench/core-calls.mjs`](bench/core-calls.mjs): `node --import ./modules/cork/src/testing/workspace.preload.js tools/bench/core-calls.mjs`

```
inside(8)  1048576 calls  76.29 ns/call
inside(128)  1048576 calls  148.22 ns/call
inside(4096)  65536 calls  203.12 ns/call
quiet spin  1100000 calls  20.56 ns/call
frame  30000 calls  1158.58 ns/call
report  30000 calls  5532.13 ns/call
converted  30000 calls  1833.83 ns/call
```

From `core d61680c6d, Node 26.15.0 on a shared 8 GB arm64 Mac, 2026-12-21`. One warm pass then one timed pass. The assumed tables have 8, 128 or 4096 disjoint routines. Lookups alternate between an interior address and a return below the table. Spin time includes the initial drain amortised over eleven quiet polls per wait on a simulated clock. Event times include conversion, delivery through Cellar and the receiver pump for a frame, eight report rows and a nested bigint with float samples. For comparisons with older senders the tool calls their separate shared handle check when exported. Compare repeated runs in alternating checkouts.

### What does it cost to ask which pages of a buffer were written since the last look?

[`bench/write-looks.mjs`](bench/write-looks.mjs): `node tools/bench/write-looks.mjs [--tree <dir>] [--bytes 2097152] [--rounds 60]`

```
/checkouts/write-looks, a buffer of 512 pages, 60 rounds, node 24.22.3
1 clean pages: 0.080 us a look (0.049 to 0.207), 0 pages answered
5 clean pages: 0.058 us a look (0.054 to 0.098), 0 pages answered
50 clean pages: 0.152 us a look (0.143 to 0.189), 0 pages answered
200 clean pages: 0.480 us a look (0.464 to 0.555), 0 pages answered
512 clean pages: 1.152 us a look (1.109 to 1.210), 0 pages answered
512 pages, 128 of them written since: 12.448 us a look (12.186 to 13.893), 128 pages answered
```

From `node tools/bench/write-looks.mjs on a shared cloud container of 4 cores, node 24.22.3, 2026-12-24: the shape of the output, not a figure to cite`. Every buffer, texture and constant drawn from the program's memory asks this. A line a case: the median over the last two thirds of the rounds, the lowest and highest round, and the pages the last look answered, which must be the same in both trees. The watch is the engine's write clock over the real cork host's marks; the process's other executor is in a run of guest code at every look, each time another, so a page found written is answered once more at the next look. The last line includes marking its pages written. Compare two checkouts in turn with --tree, three times each: the times are a machine's, the pages answered are not.

### What does a Direct3D 9 frame cost the engine's thread, which records its command ring, and the graphics worker, which plays it, in bytes allocated a frame and a draw and in time, does the played frame ask the GPU what a device of its own asks, and how far is a draw by shader from the least it can cost?

[`bench/d3d9-ring-draws.mjs`](bench/d3d9-ring-draws.mjs): `node tools/bench/d3d9-ring-draws.mjs [--draws 600] [--batch 64] [--frames 60] [--warm 12] [--runs 1] [--sites 12] [--seed 1] [--mode remote|direct] [--cases <n>] [--digest [--dump <dir>]] [--profile <file>] [--capture <file>] [--stream mixed|shader|states|still|appended] [--floor] [--makes <n>] [--rust] [--whole] [--asks] [--decals]`

```
remote, 600 draws a frame, 64 a ring run, 60 frames (median of the last 48), seed 1; node 24.22.3
run 1: engine 1.69 ms a frame (min 1.48, max 3.18); worker 3.44 ms a frame (min 2.84)
run 2: engine 2.20 ms a frame (min 1.82, max 3.03); worker 3.81 ms a frame (min 3.28)
run 3: engine 2.02 ms a frame (min 1.75, max 2.93); worker 3.53 ms a frame (min 3.14)
allocated a frame, sampled: engine 44 KB, worker 175 KB; a draw: engine 74 bytes, worker 299 bytes
  engine   11 KB  readU32 pointers.fixture.js:123
  engine    7 KB  subarray :0 <- window pointers.fixture.js:128
  engine    3 KB  take write-stamps.js:31
  engine    3 KB  commandObjects commands.js:291
  engine    3 KB  call replay.js:1835
  engine    2 KB  unwrap replay.js:882
  worker   68 KB  constantBlocks programmable.js:197
  worker   12 KB  splice :0 <- noteRead buffers.js:306
  worker   12 KB  noteRead buffers.js:306
  worker    3 KB  take write-stamps.js:31
  worker    3 KB  get timeOrigin performance:154
  worker    3 KB  sleptAsync bell.js:876
```

From `node tools/bench/d3d9-ring-draws.mjs --runs 3 --sites 40 (the first 6 of each side) on 59ac02d38 with the engine's time as of this change, node 24.22.3 on a 4-core Linux VM, 2026-12-22`. A line a run: the median over the frames after the warm ones of the engine's time a frame (in the device's calls, less the worker's takes made in them, and without what the bench spends writing the ring) with its fastest and slowest, and the worker's time a frame, which is the time in the receiver's takes (the played calls, the renderer). The replay is the rest of the worker's frame, from its last take until the device is idle: the draws recorded, played onto the fake GPU. Then one run more under V8's sampling heap profiler (every 256 bytes, collected objects included): the bytes each side allocates a frame and a draw, and the functions that allocate most of them on each side, a built-in named with its caller, under a line that says whether each site is told from the caller it may have been compiled into (it is under node's --no-turbo-inlining --no-maglev-inlining: 99 KB a frame made in a one-line function read as 0 without them); the fake GPU's own (fake-device.fixture.js) is no side's. A side is told by marks in the samples' order (tools/lib/side-allocations.mjs). A frame is seeded: 70% shader draws (constants, a texture, one of eight models), 20% fixed-function (a world matrix), 10% from a dynamic buffer the frame fills under DISCARD (256 vertices from one of 64 offsets, through an index buffer of their own that reaches no further), and one texture written again through its lock; the ring holds 64 draws when it is read. The recording device has the run's write watch (watchWrites), as an engine has, so a draw from the dynamic buffer sends only the vertices its static indices name. --cases n adds n draws a frame of the kinds the renderer takes apart or puts together itself (strips, fans, points, wireframe, user pointers, one shader without the other, fog under a shader, a further stream, a texture written between two draws), called on the device rather than through the ring. --digest prints a hash a frame of every call the frame asked of the GPU (the fake GPU keeping its log; --dump writes them as text to compare two runs): remote and direct agree from the second frame on, the first making the devices.

Objects from the first frame keep their ids. Later ids count from that boundary across
all frames, so a copy encoder needed only for a partial first upload cannot shift every
later id. --stream takes a frame of draws by shader alone: shader, states (six states more, a second texture, twenty registers of constants), still (three draws of four as the one before). With --floor it prints for one of them the least the same GPU calls cost, one pass over flat arrays that asks again only what a command changed (tools/lib/plain-draws.mjs), and the worker's time a draw with its replay: on 79ed1d448, 2,400 draws, 300 frames, node 24.24.0, 4-core VM, two runs, 216 and 5,100-5,180 ns (shader), 476 and 6,886-7,101 (states), 146 and 3,828-3,982 (still). The floor does only what these frames need - no fixed function, no buffer written between draws, no query - so it is a floor and no promise; it fails where one of its calls is not the engine's. --makes n adds n draws a frame, each from a vertex buffer made, filled through its lock and let go of a frame later: what a buffer costs is the difference from a run without, over n. --whole plays every record of the ring on the engine's device, without the walk that passes over draws (remote/ring-walk.js): what the walk is worth is the difference of the engine's time.

### What do a level's Direct3D 9 textures cost the graphics worker where there is no room to lend them and the engine waits until it has taken their bytes, by the JavaScript and by the core in Rust?

[`bench/d3d9-level-load.mjs`](bench/d3d9-level-load.mjs): `node tools/bench/d3d9-level-load.mjs [--rust] [--textures 400] [--size 256] [--parts 1] [--format DXT1|DXT5|A8R8G8B8|X8R8G8B8|R5G6B5] [--no-blocks]`

```
JavaScript, 2000 DXT1 of 256, 1 a level: 87.4 MB unlocked, worker 1304 ms of 1788; 0 texture writes, 0.0 MB
Rust, 2000 DXT1 of 256, 1 a level: 87.4 MB unlocked, worker 721 ms of 1086; 18000 texture writes, 87.4 MB
```

From `node tools/bench/d3d9-level-load.mjs --textures 2000 --size 256, without and with --rust, on a752726 with the lends' lookup by address as of this change, node 24.24.0 on a 4-core Linux VM shared with a test run, 2026-12-31`. The worker's time is what the program's thread waits out while a level loads. It is to grow with the bytes: before the textures were found by address the second line took 101978 ms, as each of 18000 ranges looked at every level of every texture. The renderer in JavaScript sends BC blocks through a staging buffer, so its texture writes read 0. The fake GPU takes no time of its own, and a driver's is not in it.

### How much of each hot thread's time is still our JavaScript, and which functions is it?

[`bench/hot-js.mjs`](bench/hot-js.mjs): `node tools/bench/hot-js.mjs [scene...] [--seconds 8] [--most 25] [--save DIR]`

```
% of a thread's time          ours   wasm  cross    api     gc  sleep   spin  other
d3d11        engine       60.3   28.7    0.2    0.0    0.6    4.4    0.0    5.8
d3d11        graphics     26.5   11.8    1.0    0.0    0.2   58.2    0.0    2.2
d3d11        translator    0.0    0.0    0.0    0.0    0.4   99.0    0.0    0.7
gl           engine       45.5   35.8    0.3    0.0    0.4   11.3    0.0    6.7
gl           graphics     15.0   65.4    1.3    0.0    0.4   15.2    0.0    2.6
gl           translator    0.0    0.0    0.0    0.0    0.4   99.0    0.0    0.6
sound-heard  engine        1.9    0.0    0.0    0.0    1.0   94.7    0.0    2.3

d3d11, engine: OUR JAVASCRIPT 60.3 %, wasm 28.7 %, the way between them 0.2 %, calls of the browser's 0.0 %, garbage collector 0.6 %, asleep or idle 4.4 %, a spin 0.0 %, the browser's own code 1.1 %, a stand-in's 4.4 %, not told apart 0.3 %
  not told apart: enqueueMicrotask 0.1 %, toggleImmediateRef 0.1 %, getLibuvNow 0.1 %
    8.3 % wake cellar/src/bell.js:1560
    5.1 % commandObjects modules/core/src/layers/graphics/d3d8/commands.js:402
    2.5 % call modules/core/src/layers/graphics/remote/replay.js:3322
    2.1 % take modules/core/src/layers/graphics/seam/d3d10-ring.js:159
    1.9 % putBytes modules/core/src/system/byte-source.js:136
    1.8 % list modules/core/src/layers/graphics/remote/wire.js:699
    ...
```

From `node tools/bench/hot-js.mjs d3d11 gl sound-heard on cloud/cork-quality a975ed63ae, one run, node 24.24.0 on a 4-core Linux VM, nothing else running, 2027-01-02`. A row a thread, shares of all its time; `ours` has the language's own functions our code called (a typed array's `set`), `cross` is V8's way between wasm and JavaScript, `other` the browser's own code, stand-ins and native functions of no list. Then each thread's functions, the costliest first, until they are 95 % of its JavaScript. The engine's thread runs the program too here, in `wasm`. The GPU, the disk and the sound card are stand-ins: `api` is not what a browser's calls cost, and the audio thread is not measured; for those and for a game, `game.mjs --cpu-profile` in Chrome and `read/thread-time.mjs --work`. A short call V8 compiles in place (Atomics) is in the function that made it.

### What does a frame of thousands of Direct3D 11 draws cost the graphics worker by a game's whole way?

[`bench/d3d11-frame.mjs`](bench/d3d11-frame.mjs): `node tools/bench/d3d11-frame.mjs [--draws 2000] [--runs 3] [--seconds 6] [--settle 12] [--bits 32|64] [--sites 0]`

```
2000 draws a frame, 32 bits, 3 windows of 6 s after 12 s; node 24.24.0
5.19, 4.93, 4.77 ms a frame; core 32.6%, recording 19.6%, cache 12.9%, its player 12.5%, engine, other 9.7%, renderer 7.0%, built in 5.2%, garbage 0.5%, fake GPU 0.0%
5.28, 4.80, 4.79 ms a frame; core 28.7%, recording 24.1%, engine, other 12.2%, cache 10.8%, its player 9.6%, renderer 9.1%, built in 5.0%, garbage 0.4%, fake GPU 0.1%
median: 4.87 ms a frame, 2.43 us a draw
```

From `node tools/bench/d3d11-frame.mjs --runs 2 on the change that made Rust draw Direct3D 10 and 11 alone, node 24.24.0 on a 4-core Linux VM with nothing else running, 2027-01-02`. A line a run: the processor time of the worker's thread a frame, in three windows, then where a fourth went by V8's profiler. The program runs under the engine, so the ring, the recording and the run's memory are a game's; the fake GPU keeps nothing and takes next to no time, and a driver's is not in it. Every draw here maps and updates a constant buffer and makes no object: what a game's own frame costs is the stand's to say. --sites n names the costliest functions.

### What do a translator's first thousand regions take, and the same once its own JavaScript is warm, in V8 and in Safari's engine?

[`bench/translator-ramp.mjs`](bench/translator-ramp.mjs): `node tools/bench/translator-ramp.mjs [--runs 10] [--engines node,bun] [--json] [--regions FILE]`

```
node 32-bit: ms a region, the first 1000 2.28, the same warm 0.72, others warm 0.57; by hundreds 6.4 2.1 3.5 1.9 1.1 2.2 1.7 1.5 1.4 1.1 (2 runs, median)
bun 32-bit: ms a region, the first 1000 2.44, the same warm 0.68, others warm 0.52; by hundreds 7.6 2.2 2.5 2.0 1.1 1.7 1.7 1.8 2.3 2.3 (2 runs, median)
```

From `node tools/bench/translator-ramp.mjs --runs 2, Node 24.24.0 and Bun 1.4.5, a 4-core VM with a test suite on it, 2026-12-25`. Forming and emitting alone, minified, one thread. The first number less the second is what code not compiled yet costs, once a translator's thread; the hundreds say how long it lasts. Load on the machine raises them all, so compare shares, or two trees by turns. --regions writes the same regions for another translator to be timed on.

### What does the trial emitter in Rust take to form, emit and encode a region beside the JavaScript one, cold and warm, in V8 and Safari's engine, and what garbage does each make?

[`bench/emit-rust.mjs`](bench/emit-rust.mjs): `node tools/bench/emit-rust.mjs [--runs 5] [--engines node,bun] [--other TREE] [--json]`

```
860 regions, modules c53a2e306263c865
node js: ms a region, cold 1.239 [1.239 1.248 1.137], warm 0.906 [1.349 0.906 0.840]
node rust: ms a region, cold 0.190 [0.190 0.195 0.188], warm 0.159 [0.124 0.159 0.174]; its wasm made in 24 ms
bun js: ms a region, cold 1.324 [1.324 1.331 1.324], warm 0.713 [0.713 0.740 0.592]
bun rust: ms a region, cold 0.219 [0.219 0.211 0.225], warm 0.163 [0.146 0.163 0.179]; its wasm made in 18 ms
garbage a region, V8: js 64663 B, rust 4 B
```

From `node tools/bench/emit-rust.mjs --runs 3 on cloud/emit-rust-trial, node 24.24.0 and bun 1.4.5, a 4-core Linux x64 VM with nothing else running, 2026-12-25`. Medians, then every run. The regions are 32-bit, of integer instructions alone, emitted a module each under the plainest options: not the product's options nor its batches, and the JavaScript forms once where a translator forms twice. Cold is the first turn over all the regions in a fresh process, none met twice; warm the median of the last three of ten turns. Compiling what is emitted is in neither arm; making the emitter's own wasm, once a thread, is told apart. The modules' hash is one for all the arms or the tool fails. A run differs from the next by up to a third: read the ratio. Garbage is what V8's heap grew by over one warm turn with no collection in it, buffers outside the heap left out.

### How much JS heap and time does each translation stage cost per region, how many bytes of buffers are made and copied per wasm byte from emitting to stored, and how much a relink from stored modules costs beside one that emits?

[`bench/emit-stages.mjs`](bench/emit-stages.mjs): `node tools/bench/emit-stages.mjs [--runs 3] [--json FILE] [--check | --write | --buffers]`

```
Median of 3 sweeps after warmup, JS heap budget +5%
bits stage         regions   us/region    B/region   hits   form share
32   decode           6486       76.13     23770.2
32   unrecorded       6486      217.08     15041.0
32   form             6486      232.33     40877.1
32   prepare          6486       38.48     10595.2
32   emit             6486      752.19    116895.8
32   encode           6486       20.73       406.0
32   compile          6486      168.38       283.0
32   instantiate      6486       44.84      3285.2
32   freshForm         681      314.02     10745.8
32   fresh             681     1561.46    189224.9      0   19.7%
32   replay            681      166.96      4617.5    681   not measured
32   fresh+copies      681     1852.46    208943.8      0   17.2%
32   replay+copies     681      203.33      4585.2    681   not measured
32   shared            681     1567.14    185374.5
32   answer            681        1.36        28.3
32   worker            681        0.65       356.3
32   executor          681        2.25      1237.2
bits buffers   modules  wasm bytes  made B/wasm B  copied B/wasm B
32   worker         33     8927684          0.520            1.251
32   inline         33     8927684          0.067            1.251
us/job                   form       prepare          emit        encode       compile   instantiate
fresh                  314.02          2.02       1200.40          7.89         51.13          5.24
replay           not measured          1.75          1.85          5.50          8.29          5.05
fresh+copies           329.72          2.25       1475.97         11.93         52.74          5.44
replay+copies    not measured          1.60          1.96          5.59          8.40          4.35
64   decode           3258      201.55     35023.9
64   unrecorded       3258      389.51     24499.9
64   form             3258      451.29     62564.5
64   prepare          3258       48.11     10482.9
64   emit             3258      967.64    151003.5
64   encode           3258       26.00       431.4
64   compile          3258      221.86       278.6
64   instantiate      3258       51.54      3264.0
64   freshForm         543      312.14     11827.5
64   fresh             543     1303.90    172306.8      0   23.4%
64   replay            543      176.53      4406.7    543   not measured
64   fresh+copies      543     1671.35    183130.7      0   21.6%
64   replay+copies     543      269.47      4442.1    543   not measured
64   shared            543     2700.93    167154.5
64   answer            543        1.12       100.2
64   worker            543        0.53       382.6
64   executor          543        1.17      1295.0
bits buffers   modules  wasm bytes  made B/wasm B  copied B/wasm B
64   worker         27     7360089          0.600            1.276
64   inline         27     7360089          0.069            1.276
us/job                   form       prepare          emit        encode       compile   instantiate
fresh                  312.14          2.50        951.11         14.20         35.73          7.90
replay           not measured          1.82          1.69          5.19          8.34          4.35
fresh+copies           360.45          2.65       1173.99         10.16         46.76          5.96
replay+copies    not measured          2.26          2.40          7.73          9.37          6.26
```

From `node --max-old-space-size=2048 tools/bench/emit-stages.mjs --runs 3, Node 24.22.3, shared 4-core x86-64 VM, tests running alongside, 2026-12-22; the budgets of replay, answer, executor and of the buffers are from it, the rest from Node 26.15.0 on arm64 (emit-stages.md)`. The digest walk uses six configurations per entry and adds seeded sequences only at 32 bits. Decode replays recorded regular and scratch calls on a plain reader. Unrecorded is forming as an executor does it, without instruction records (formRegion's records: false), in a sampling pass of its own: sampled in the same pass as form, the two shared sites and form read 7% high. Form includes decoding, so the two rows overlap. Host features come from the corpus. Probing the engine would compile a module during setup. Standalone prepare includes the builder, layout and prepareModule. Emit includes finish and export. Encode is toBytes. Compile constructs a WebAssembly.Module and can hit the engine cache. Instantiate constructs an Instance over existing memory, table and helper exports. It excludes publication and execution. Time is the median sweep divided by its region count. A separate V8 sampling pass uses markers in allocation order and includes collected objects. Those bytes cover the JS heap only, excluding native compiler memory. The buffers behind arrays are counted exactly instead (external-bytes.mjs), per wasm byte, from emitting to stored in a run's cache: worker is a batch in a range its executor lent, inline one made on the storing thread. A range of the run's memory is not a buffer made; a loop writing byte by byte is not seen. --buffers prints only these, with the lines that make and copy most, in under a minute. On Node 24.22.3 x64: 32 bits worker 0.520 made and 1.251 copied, inline 0.067 and 1.251; 64 bits worker 0.600 and 1.276, inline 0.069 and 1.276. Relink uses image jobs in batches of up to 32, first emitting every region (fresh) and then taking each function out of the modules just made, framed as a store keeps them (replay). The freshForm row measures the part of fresh spent forming. Its bytes and time are included in fresh. +copies requests all function copies. Hits count the functions taken and form share is the median fraction of relink time spent inside formRegion, excluding compilation and instantiation; a replay forms nothing. The us/job rows time formRegion, prepareModule, emitRegion plus finishModule, encoding, compilation and instantiation separately. Their sum omits bookkeeping, reading the stored modules, installation and storage. A missing clock reads "not measured". Worker and executor measure receiving the shared request and fresh answer on a local MessagePort, including record decoding. They exclude sender work and scheduling. Delivery time uses five passes. --runs controls timing alone. Each allocation profile warms its workload after the preceding collection, except compilation, which averages three separate profiles to limit cache reuse. Relinks average three passes, delivery six. Compilation, instantiation and delivery sample at 128 B and the rest at 4096 B. JSON includes sweep totals in ms, per-pass byte estimates by stage and site, and wasm digests. --check gates bytes alone against emit-stages.json. See the [calibration](bench/emit-stages.md) for spread and sensitivity. Use --write to replace the budget after verifying a change.

### How many 64 KiB frames does a heap map and give back while a load's temporaries come and go, by the caller the space's frames line names, with and without the frames a heap keeps backed?

[`bench/heap-frames.mjs`](bench/heap-frames.mjs): `node tools/bench/heap-frames.mjs [--rounds 2000] [--burst 20] [--live 2000] [--keep <frames>]`

```
keep 0: {"byCaller":{"heap":{"mapped":25722,"unmapped":25713},"heap large":{"mapped":55837,"unmapped":55791}},"zeroedFrames":0,"backedFrames":3471,"keptFrames":0,"nsPerPair":1710}
keep default: {"byCaller":{"heap":{"mapped":9996,"unmapped":41931},"heap large":{"mapped":32042,"unmapped":0}},"zeroedFrames":23795,"backedFrames":3523,"keptFrames":52,"nsPerPair":2351}
```

From `node tools/bench/heap-frames.mjs on core 63f3a738a with the heap's kept frames (roadmap/decisions.md A301), an 8 GB M-series Mac, 2026-12-18`. Two lines: keep 0, every whole frame a freed block leaves given back at once (kernel32 before A301), then the default bound or --keep. byCaller counts frames mapped and unmapped: heap for blocks below the virtual-memory threshold (0x7F000) and frames given back from those kept, heap large for blocks of frames of their own; zeroedFrames counts the kept frames such a block took and had zeroed (as a VirtualAlloc's read) instead of mapped again. --keep 128, 256, 1024 show what a larger bound buys: on this sequence 4 MiB halves the maps, 16 MiB (the default) takes 96 % of them away. The sequence is fixed (seeded): a population of --live blocks, then --rounds rounds that each allocate --burst blocks, keep two in place of two old ones, and free the rest in another order. backedFrames is what the machine holds at the end, keptFrames what of it is kept for the heap's next blocks: the memory the bound costs. nsPerPair is the allocator's own time an alloc and free, no machine cost in it. Doom 3's frames line names the same callers, so a run says which of the two its churn is.

### How fast is cork on this device, in its own browser, and is one build of cork faster than another there, over several runs?

[`bench/index.html`](bench/index.html): `node tools/bench/serve.mjs, then open the address it prints (this checkout); or node tools/bench/build.mjs --arm A=REV --arm B=. and serve or publish tools/bench/dist/ (two builds side by side); an arm takes ,callTargets=off (no predicted callees), compared by what it computes; its arm boxes (or ?arms=NAME,NAME) pick the arms run; its fields (or ?only=NAME,NAME and ?warmMs=N in the address) narrow the run to workloads by their names' beginnings and set the guest work before the rounds, at least (more for a workload of many regions)`

Needs the shared browser, a GPU or a phone: no sample yet from this
machine's data. Run `node tools/bench/serve.mjs, then open the address it prints (this checkout); or node tools/bench/build.mjs --arm A=REV --arm B=. and serve or publish tools/bench/dist/ (two builds side by side); an arm takes ,callTargets=off (no predicted callees), compared by what it computes; its arm boxes (or ?arms=NAME,NAME) pick the arms run; its fields (or ?only=NAME,NAME and ?warmMs=N in the address) narrow the run to workloads by their names' beginnings and set the guest work before the rounds, at least (more for a workload of many regions)` and put what it prints here.

### What garbage do the engine's thread and the translator's make of a translated region, and of a batch, and where?

[`bench/region-garbage.mjs`](bench/region-garbage.mjs): `node tools/bench/region-garbage.mjs [--load whole,alone,relinked,stored] [--rust] [--regions 1000] [--rows 40] [--only text]`

```
whole, the engine: 4014 bytes a region, 2493 of them garbage
 garbage     made  site  (made by)
     234      234  firstOf modules/cork/src/runtime/first-asked.js:109
     199      199  countExtents modules/cork/src/runtime/regions.js:116

whole, the translator: 1844 bytes a region, 1793 of them garbage
 garbage     made  site  (made by)
     326      331  run modules/cork/src/emit-rust-former.js:264  (toString, padStart)
     296      297  writeFirsts modules/cork/src/runtime/first-rows.js:212  (values, next, push)

alone, the translator: 12778 bytes a region, 12732 of them garbage
 garbage     made  site  (made by)
    3819     3857  (no JS caller)  ((V8 API), (native))
    1191     1192  (anonymous) modules/cork/src/runtime/translating.js:173  (Set, from, filter)
```

From `region-garbage.mjs --rust --rows 3 over 4ef0370abd with the translator's batch held, Cellar 86a7844, node 24.24.0, 4-core Linux VM, 2026-12-26; cut to three loads of eight and two rows each`. Loads of the regions of compiled programs, each on two threads: `whole` some fifty a batch, `alone` one a batch, so what it has over `whole` is a batch's own cost; `relinked` counts the relinks beside; `stored` comes from the store the load filled before. `--rust` is emitRust 'alone', without it the JavaScript's emitter. `made` is all a site made, `garbage` what of it is not alive at the load's end. V8's sampling: a site moves by a tenth from run to run, and one under some 20 bytes is noise; some 0.9 KB a batch on the engine's thread is the tool's own. It is V8's price: JavaScriptCore pays more for a Map or a Set emptied and filled again.

### Are a frame's pipelines there sooner asked for together (createRenderPipelineAsync) than one by one, and on how many threads of the browser's GPU process is each step made?

[`bench/pipelines-together.mjs`](bench/pipelines-together.mjs): `node tools/bench/pipelines-together.mjs [--pipelines 100] [--lines 60] [--rounds 3] [--card]; on a real card of another machine open tools/bench/pipelines-together.html, which needs nothing beside it; tools/bench/known-shaders.html?n=40, on the same terms, asks whether a shader met before makes a new set of it cheaper`

```
100 pipelines of 15 lines, 3 rounds by turns; 4 cores, Intel(R) Xeon(R) Processor @ 2.10GHz; load 0.9
blocking: ready in 2674 ms (3199, 2313, 2674), drawn with in 5024; the GPU process 5440 ms of processor, its main thread 2820
oneByOne: ready in 2844 ms (2750, 2844, 2931), drawn with in 5078; the GPU process 5820 ms of processor, its main thread 490
together: ready in 2508 ms (2373, 2508, 2540), drawn with in 4765; the GPU process 8380 ms of processor, its main thread 420
modules: ready in 131 ms (126, 141, 131); the GPU process 140 ms of processor, its main thread 140
blockingMade: ready in 2211 ms (2211, 2139, 2241), drawn with in 5424; the GPU process 5980 ms of processor, its main thread 2540
togetherMade: ready in 2344 ms (2262, 2349, 2344), drawn with in 4487; the GPU process 8250 ms of processor, its main thread 420
blocking, traced: module: 100 times, 138 ms in all, 1 threads; pipeline, asked for with no promise: 100 times, 1834 ms in all, 1 threads; of it the shader written for the driver: 200 times, 413 ms in all, 1 threads
oneByOne, traced: module: 100 times, 161 ms in all, 1 threads; pipeline, made aside: 100 times, 2495 ms in all, 2 threads; of it the shader written for the driver: 200 times, 528 ms in all, 2 threads
together, traced: module: 100 times, 132 ms in all, 1 threads; pipeline, made aside: 100 times, 5946 ms in all, 3 threads; of it the shader written for the driver: 200 times, 1094 ms in all, 3 threads
modules, traced: module: 100 times, 124 ms in all, 1 threads
blockingMade, traced: module: 100 times, 123 ms in all, 1 threads; pipeline, asked for with no promise: 100 times, 1880 ms in all, 1 threads; of it the shader written for the driver: 200 times, 438 ms in all, 1 threads
togetherMade, traced: module: 100 times, 135 ms in all, 1 threads; pipeline, made aside: 100 times, 6053 ms in all, 3 threads; of it the shader written for the driver: 200 times, 1009 ms in all, 3 threads
```

From `node tools/bench/pipelines-together.mjs --pipelines 100 --lines 15 --rounds 3, headless Chrome 159 on SwiftShader, a 4-core VM with nothing else running, 2027-01-02`. Milliseconds, the median of the rounds. `ready`: every pipeline can be drawn with; `drawn with`: the GPU drew with each once, where SwiftShader compiles again on one thread, which is its own. Together is worth it where its `ready` is well under `blocking`'s. Each step's time in all under the trace says why not: here one is on three threads and takes two to three times as long on each. The main thread's time is what stands in the way of everything else the browser draws. No two shaders are alike and none was met before, so no cache helps. SwiftShader is no driver: what a card's takes, and whether it compiles on several threads, only a card says. The other page's rows are sets of two shaders, both new or either met before, in milliseconds until all are drawn with, a round a column: a row well under the first says that the browser or the driver keeps what it made of a shader.

### How long does one write to the GPU stand while hundreds of pipelines are made, and which way of asking for them, or of writing, ends it?

[`bench/writes-behind-pipelines.mjs`](bench/writes-behind-pipelines.mjs): `node tools/bench/writes-behind-pipelines.mjs [pipelines=300] [writes=300] [kb=1024] [pause=10] [rounds=3] [arms=engine,dose4]; on a real card open tools/bench/writes-behind-pipelines.html, which needs nothing beside it`

```
engine: longest write 1.6 (1.5 to 2.3), over 16 ms 0, all pipelines there 7847.3
together: longest write 540.4 (437.3 to 578), over 16 ms 1, all pipelines there 8504.3
dose2: longest write 1.9 (1.3 to 2.4), over 16 ms 0, all pipelines there 8464.8
dose4: longest write 2.5 (1.4 to 3.8), over 16 ms 0, all pipelines there 8345.6
dose16: longest write 1.6 (1.5 to 3.4), over 16 ms 0, all pipelines there 7933.7
pipelinesOnly: longest write 1.8 (1.6 to 2.2), over 16 ms 0, all pipelines there 7981.5
mapped: longest write 2.9 (2.1 to 3.8), over 16 ms 0, all pipelines there 7870.8
none: longest write 1.4 (1.3 to 1.7), over 16 ms 0, all pipelines there 0.6
```

From `node tools/bench/writes-behind-pipelines.mjs pipelines=100 writes=300 pause=10 rounds=3 arms=engine,together,dose2,dose4,dose16,pipelinesOnly,mapped,none, headless Chromium 159 on SwiftShader, a 4-core VM in the cloud, 2026-12-25`. Milliseconds, the median of the rounds with the least and the most. Every arm makes the same pipelines, no two shaders alike, and writes the same bytes; `engine` is how the engine asks, `together` everything at once, `none` the writes alone. A longest write far over `none`'s is a stall a frame would show; `all pipelines there` is its price, for a dose that makes a load longer cures nothing. Here a write stands behind shader modules asked for at once and behind nothing else. SwiftShader builds on the processor: it says nothing of a card's driver.

### What does a title import, or look up by name, that this build does not export?

[`bundles/import-audit.mjs`](bundles/import-audit.mjs): `node tools/bundles/import-audit.mjs <file|dir|bundle.btl|disc.iso>... [--dynamic --specs DIR] [--windows NAME]`

```
15 images read
PACKED? bundle.btl:Futuremark\3DMark03\fmod.dll: its imports are looked up at run time
NAMED, NO LIBRARY mscoree.dll  <- EasyFMSI.exe, FMSI.dll, FMSIX.dll, atimgpud.dll, cpuidsdk.dll, SI3.dll, msvcr71.dll,
NAMED, NO LIBRARY atiadlxy.dll  <- FMSI.dll
MISSING BY NAME kernel32.dll (20)
  __C_specific_handler  <- cpuidsdk.dll
  OpenProcessToken  <- mfc70.dll
```

From `import-audit.mjs bundles/3dmark03/bundle.btl --dynamic --specs dbg/wine-specs`. PACKED is an image whose imports are found at run time (run it to know); NAMED, NO LIBRARY a DLL its strings name that nothing provides; MISSING BY NAME a function a program may GetProcAddress that this build does not export, with who names it.

### Pack, verify, list, size, prune or extract a bottle, or unpack a zip of any size

[`bundles/make-btl.mjs`](bundles/make-btl.mjs): `node tools/bundles/make-btl.mjs pack|verify|list|translations|extract|tree|prune|zip ...`

```
   463.5 MiB   284  Futuremark\3DMark03
     2.2 MiB     7  Common Files\Futuremark Shared
     0.0 MiB     1  .bottlify\registry.json
   465.7 MiB   292  total
   0.01 GiB       1 files  3dmark11-setup.exe
   0.20 GiB       1 files  cab1.cab
```

From `make-btl.mjs tree 3dmark03 2; make-btl.mjs zip list to_install/3dmark11/3dmark11.zip --depth=1`. tree: bytes and files under each folder to a depth, largest first, so a setup's leftovers stand out; zip list the same for an archive before unpacking it.

### Do our stdcall entries pop the bytes Windows' do?

[`checks/arg-bytes-audit.mjs`](checks/arg-bytes-audit.mjs): `node tools/checks/arg-bytes-audit.mjs <Wine spec directory> [--all]`

```
2641 stdcall entries checked, 0 pop a different number of bytes
```

From `arg-bytes-audit.mjs dbg/wine-specs`. Every stdcall entry of the win32 layer against its Wine spec; a line per entry that pops another number of bytes, each one a caller's stack moved a call at a time. Run by hand: the specs are fetched once (import-audit --fetch-specs) and not kept in the repository.

### How much source does each thread of a run load and parse - modules, bytes, and what V8 and Blink hold of their text (two bytes a character for a file with any character above U+00FF)?

[`checks/loaded-source.mjs`](checks/loaded-source.mjs): `node tools/checks/loaded-source.mjs [--files] [--lazy] [entry[+entry...] ...]`

```
page (worker mode): 36 modules, 1.66 MB on disk, 1.66 MB held as strings (0 two-byte files, 0.00 MB)
page worker: 1379 modules, 41.21 MB on disk, 41.90 MB held as strings (12 two-byte files, 1.37 MB)
engine worker: 1377 modules, 41.05 MB on disk, 41.73 MB held as strings (12 two-byte files, 1.37 MB)
process worker: 1371 modules, 40.98 MB on disk, 41.66 MB held as strings (12 two-byte files, 1.37 MB)
executor: 144 modules, 5.08 MB on disk, 5.08 MB held as strings (0 two-byte files, 0.00 MB)
translator: 66 modules, 3.15 MB on disk, 3.15 MB held as strings (0 two-byte files, 0.00 MB)
graphics: 261 modules, 8.38 MB on disk, 8.73 MB held as strings (2 two-byte files, 0.70 MB)
log: 45 modules, 1.74 MB on disk, 1.74 MB held as strings (0 two-byte files, 0.00 MB)
```

From `node tools/checks/loaded-source.mjs (this checkout, no arguments: the threads of a run on the test page, each with cork where it loads it by URL)`. One line a thread: the modules its entries reach by static imports, their size on disk, and the strings the browser keeps of them, the two-byte files apart. Every worker parses its own copy, so a module counts once a thread. --files lists them by size; --lazy what each dynamic import would add. Its test fails when the page in worker mode loads the engine, or when a comment makes a loaded file two-byte.

### Does a change of how win32 exports are declared leave every export, and what the bridge reads of its call, as it was?

[`checks/diff-declarations.mjs`](checks/diff-declarations.mjs): `node tools/checks/diff-declarations.mjs snapshot <file.json>  (in each tree), then  diff <old.json> <new.json> [--limit N]`

```
declarations: 0 exports missing, 0 added, 1682 fields differ
  KERNEL32.dll!CreateRemoteThread sizes: undefined -> [2]
  KERNEL32.dll!CreateRemoteThreadEx addresses: undefined -> [1,3,4,6,7]
  KERNEL32.dll!CreateRemoteThreadEx sizes: undefined -> [2]
```

From `diff-declarations.mjs diff old.json new.json --limit 3 (the tree before and after W2 moved the signatures into the specs; every difference is a field the old table did not declare)`. The first line is the proof: no export missing or added. Each line after it is one field of one export that differs, before -> after; "undefined -> [..]" is a declaration the new tree has and the old did not. A field that is lost (a value -> undefined) is a regression.

### Do two checkouts' win32 handlers do the same for the same calls, each through its own decode of the arguments?

[`checks/diff-handlers.mjs`](checks/diff-handlers.mjs): `node tools/checks/diff-handlers.mjs <old checkout> [--bits 32|64] [--only REGEXP] [--calls N] [--seed N]`

```
KERNEL32.dll!DeleteAtom: ffffffff was, ffff is: ffffffff:ffffffff ffff
diff-handlers: 9414 handlers at 32 bits, 8 calls each: 1 differ, 1 not steady (msvcrt.dll!rand_s), 1 did not come back (msvcrt.dll!_memicmp_l)
```

From `diff-handlers.mjs <97b349e> --bits 32 --calls 8, the bridge's decode by kind at both widths against the tree before it, 2026-12-23`. A line for each function that differs: what it answered in the old tree and in the new, whether the memory it wrote differs, and the slots it was given (high:low). Here DeleteAtom, handed an ATOM with ones above it, answers the sixteen bits. Not steady: two calls of the old tree differ by themselves. Did not come back: stopped after eight seconds, and not compared.

### What code does nothing reach: files no entry point runs, files only types or only tests reach, exports nobody takes?

[`checks/unused-code.mjs`](checks/unused-code.mjs): `node tools/checks/unused-code.mjs [--exports] [--unresolved] [--json]`

```
1604 source files; roots: 33 package exports, 57 scripts, 17 bench, 41 commands in a README, 10 build entries, 10 pages, 3 declarations, 39 tools
reached by nothing: 12 files, 371 lines
  78	modules/core/src/layers/log/api.js
  71	modules/core/src/layers/media/api.js
  62	modules/core/src/layers/filesystem/api.js
  ...
reached only by types (the typecheck needs them, nothing runs them): 10 files, 1588 lines
  541	modules/core/src/app-options.js  (declares types alone)
  240	modules/core/src/host/messages.js  (declares types alone)
  160	modules/core/src/layers/win32/kernel32/pool-types.js  (declares types alone)
  ...
reached only from tests: 60 files, 13842 lines
  957	modules/core/src/layers/win32/d3dx9/effect-commit.x64.js  (a width built, not wired: effect-commit.x86.js is)
  809	modules/core/scripts/guest-code/equivalence.mjs
  704	modules/core/src/layers/win32/d3dx9/device.fixture.js  (a test helper by its name)
  ...
exports no other code takes: 1258 (1040 used in their own file, 218 used nowhere); taken only by tests: 1810; in 666 files
cannot see: 88 places that name a file at run time, or a file that is not here (--unresolved lists them)
```

From `node tools/checks/unused-code.mjs on this repository, 2026-11-26, before the removals it led to (rows cut to three a section)`. "reached by nothing" is code no entry point, page, script, bench, tool or test loads: read each and delete it. "reached only by types" is needed by the typecheck alone; "declares types alone" is a typedef module, "holds code nothing runs" is code to remove from it. "reached only from tests" is a test helper (named so) or code that only its own tests run, or, "a width built, not wired", a guest-code output the product does not load. Of the exports, one used in its own file loses `export`, one used nowhere goes; "cannot see" counts the places a file is named at run time (import(name), a URL from parts): read them before deleting what they could load.

### Which functions are written more than once, the same up to their names, in more than one file?

[`checks/duplicate-code.mjs`](checks/duplicate-code.mjs): `node tools/checks/duplicate-code.mjs [--top N] [--tokens 25] [--tests] [--json]`

```
525 clusters of functions alike in more than one file; one of each kept, 5886 lines would go
156 lines: 2 copies of 156 lines (864 tokens)
  modules/core/src/layers/audio/output/mix.js:289 resampleInto
  modules/core/src/layers/audio/output/worklet.js:281 resampleInto
145 lines: 30 copies of 5 lines (48 tokens)
  modules/core/src/layers/win32/advapi32/cred.js:190 writeDword
  modules/core/src/layers/win32/advapi32/lsa.js:208 writeDword
  modules/core/src/layers/win32/advapi32/named-security.js:233 writeDword
  ...
128 lines: 2 copies of 128 lines (826 tokens)
  modules/core/src/layers/audio/output/mix.js:459 playVoice
  modules/core/src/layers/audio/output/worklet.js:451 playVoice
124 lines: 32 copies of 4 lines (50 tokens)
  modules/core/src/layers/win32/advapi32/cred.js:185 readDword
  modules/core/src/layers/win32/advapi32/lsa.js:203 readDword
  modules/core/src/layers/win32/advapi32/perf.js:84 readDword
  ...
```

From `node tools/checks/duplicate-code.mjs --top 4 on this repository, 2026-11-26 (copies cut to three a cluster)`. Each cluster is one body, its names renamed to the order they appear in and its literals kept, found in more than one file: the first line is the lines one shared function would save (a copy's lines times the copies past the first), then where each copy is and what it is called. A copy inside a larger listed copy is left to it. Two copies kept apart on purpose say so where they are (mix.js and worklet.js: the build checks that the worklet's copy is the mixer's); the rest are candidates for one mechanism. Alike but not equal is not seen.

### Which test files end with no finalizer running in their process any more?

[`checks/finalizers.preload.mjs`](checks/finalizers.preload.mjs): `FINALIZERS_SAID=said.txt node --import ../cork/src/testing/workspace.preload.js --import ../../tools/checks/finalizers.preload.mjs --test <files>`

```
starts src/layers/filesystem/internal/page-file.old.test.js
none src/layers/filesystem/internal/page-file.old.test.js
starts src/layers/filesystem/internal/page-file.test.js
runs src/layers/filesystem/internal/page-file.test.js
```

From `page-file.test.js of 73bb4be9a (as page-file.old.test.js) and of c6db92840, Node 24.22.3, 2026-12-22`. Two lines a file, as it starts and as it ends. `none`: a registry with a dead target was dropped in it, and any finalizer's test after that tests nothing or fails; end what holds the registry instead of dropping it. A file with only `starts` exited by itself and was not measured.

### What does one part of the engine allocate a step, every site down to the smallest, in the code a player has? For taking its garbage out: under two minutes

[`checks/garbage-of.mjs`](checks/garbage-of.mjs): `node tools/checks/garbage-of.mjs PATH-PIECE [--scenes gl,load]`

```
load, engine, objects: 2803.0 of 5841.7 bytes a step
       560.9  open modules/core/src/layers/filesystem/internal/handles.js:325
       457.5  stat modules/core/src/layers/filesystem/internal/tree.js:903
       315.1  formatPath modules/core/src/layers/filesystem/internal/paths.js:248
```

From `garbage-of.mjs layers/filesystem over b08a77d51, Node 24.24.0, 2026-12-25`. A step is a round of the scene's program: a frame, a host call, a file round. Beside the part's sum stands all the thread makes. A line is a function's first, with what is made in it and not in what it calls. `not in every window`: chance or rare; run it again before hunting it. A site moves by a third from run to run.

### Does a thread wait for another while it keeps a space's frames from going?

[`checks/section-waits.preload.mjs`](checks/section-waits.preload.mjs): `node --import ../cork/src/testing/workspace.preload.js --import ../../tools/checks/section-waits.preload.mjs --test <files>`

```
Error: a wait for another thread inside a section of a space's frames: outside it, or its pages pinned first (tools/checks/section-waits.preload.mjs)
    at Atomics.wait (tools/checks/section-waits.preload.mjs)
    at heldPageHandler (modules/core/src/layers/cpu/internal/held-for-room.itest.js)
    at waitedOut (modules/core/src/layers/cpu/internal/cork-host.js)
    at reopened (modules/core/src/layers/cpu/internal/cork-host.js)
```

From `held-for-room.itest.js with the cure of 147c385a2 taken out, Node 24.24.0, 2026-12-25; paths shortened`. The stack is the wait. A frame goes only once every thread has left its section, so the thread waited for may be waiting for this one. Pin what it reads, then wait by `outsideFrames`. The runner loads it for every test of core; a wait that is safe there is listed in the tool by the function that makes it, with why.

## Everything else

### `run/`

- [`run/test-stages.mjs`](run/test-stages.mjs) - Do the tests pass - each package's, by stage, as `npm test` and CI run them - how far is the run, which file is running now, and which tests are longer than 30 s? One silent past the limit is ended and said as failed. (`node tools/run/test-stages.mjs [lint] [unit] [integration] [core] [cork] [networking] [installer] [tools] [<folder or test file> ...] [--limit 180]  (state: tools/run/reports/test-progress.txt)`)
- [`run/test-jsc.mjs`](run/test-jsc.mjs) - Does what is only copied keep a NaN's bits on JavaScriptCore, Safari's engine, run cold, and does what a test's name says holds there too: every test named so, under Bun? (`npm run test:jsc [-- <test file> ...]  (Bun on the PATH, or BUN=<path>)`)
- [`run/data-once/round-doom3/README.md`](run/data-once/round-doom3/README.md) - Where are 22 places of Doom 3's first level reached on foot, and what page code takes the player round them?
- [`run/data-once/walk-doom3/README.md`](run/data-once/walk-doom3/README.md) - By which way, and which page code, does the player walk Doom 3's first level by keys?
- [`run/copy-guard.mjs`](run/copy-guard.mjs) - Where, while core's tests run, does core copy the program's bytes out of guest memory or pour bytes it made into it - by the function that does it, with count and bytes? A view run by hand, not a check: nothing runs it by default. Figures for sites of few large copies from before 2a74fe980 are not to be cited: one copy could be counted as 256. (`node tools/run/copy-guard.mjs [--out FILE] [test files or globs ...]  (list: tools/run/reports/copy-guard.txt)`)

### `read/`

- [`read/rust-d3d9-replay.mjs`](read/rust-d3d9-replay.mjs) - Does the Rust Direct3D 9 take every command of a recording? (`node tools/read/rust-d3d9-replay.mjs CAPTURE.gz [directory-with-adapter-and-wasm]; the recording's counts and layouts: node tools/read/d3d9-census.mjs CAPTURE.gz`)

### `translator/`

- [`translator/translator-bench-setup.mjs`](translator/translator-bench-setup.mjs) - Where do translator-bench's QEMU and programs come from? (`node tools/translator/translator-bench-setup.mjs DIR [--qemu | --programs]`)

### `bench/`

- [`bench/serve.mjs`](bench/serve.mjs) - Does the stand's page run in Chromium and do the work recorded there, as in Node? (`npm run cdp:bench  (node tools/bench/serve.mjs [--dir DIR] --check [--timed] [--runs N] [--bits 32|64] [--only NAME,NAME] [--agent STRING])`)

### `gates/`

- [`gates/wasm-modules-gate.mjs`](gates/wasm-modules-gate.mjs) - Does the count of wasm modules each thread holds (game.mjs --modules) say what two workers are known to hold, as it stands and once collected? (`npm run cdp:modules`)
- [`gates/all.mjs`](gates/all.mjs) - Do all gates in a real browser pass, one after another, each within its time? The one list of them (`npm run cdp:all [-- NAME...]`)
- [`gates/probe.mjs`](gates/probe.mjs) - Does a browser, a page and a worker answer? (CI) (`npm run cdp:probe`)
- [`gates/triangle.mjs`](gates/triangle.mjs) - Does a guest program's draw reach the screen, four pixels exact? (`node tools/gates/triangle.mjs [--glsl] [--graphics-worker] [--rust]`)
- [`gates/shader-gate.mjs`](gates/shader-gate.mjs) - Does the Direct3D 9 core in Rust draw what the reference machine computes of random shaders? (CI) (`npm run cdp:shaders`)
- [`gates/shader-clip.mjs`](gates/shader-clip.mjs) - Do the two paths of user clip planes agree? (`npm run cdp:clip`)
- [`gates/block-encoder-gate.mjs`](gates/block-encoder-gate.mjs) - Does the GPU's S3TC encoder make the blocks the reference one makes? (`npm run cdp:blocks`)
- [`gates/gpu-table-gate.mjs`](gates/gpu-table-gate.mjs) - Does the table under the drawing cores in Rust draw a triangle on a real device? (`npm run cdp:table`)
- [`gates/d3d9-shader-kinds.mjs`](gates/d3d9-shader-kinds.mjs) - Does the core in Rust take every kind of shader Direct3D 8 and 9 allow, does a browser compile what it writes, and are the shaders once refused, each texture format and each vertex type read as the specification says? (`npm run cdp:kinds`)
- [`gates/d3d10-core-gate.mjs`](gates/d3d10-core-gate.mjs) - Does the Direct3D 10 core in Rust draw a triangle on a real device, from its bytecode to its pixels? (`npm run cdp:d3d10`)
- [`gates/past-run-gate.mjs`](gates/past-run-gate.mjs) - Is a run's memory let go of once it is over, though V8 compiled its core into code every run shares? (`npm run cdp:past`)
- [`gates/fixed-image-gate.mjs`](gates/fixed-image-gate.mjs) - Does a 64-bit program that may not be moved from its base past 4 GiB draw in the graphics worker, by each API? (`npm run cdp:fixed`)
- [`gates/tess-gate.mjs`](gates/tess-gate.mjs) - Does the WGSL tessellator agree with the reference one? (CI) (`npm run cdp:tess`)
- [`gates/gate-page.mjs`](gates/gate-page.mjs) - The page the gates run in, opened, called and closed; and the engine's Direct3D 11 device in it, with the rooms and holds a run gives
- [`gates/gs-gate.mjs`](gates/gs-gate.mjs) - Do geometry shaders and stream output write what Direct3D writes? (CI) (`npm run cdp:gs`)
- [`gates/sm5-gate.mjs`](gates/sm5-gate.mjs) - Does every command of Shader Model 4 to 5 that computes answer the specification's number, by each modifier and saturated, and is every form of texture, memory and system value taken? (`npm run cdp:sm5`)
- [`gates/vertex-pull-gate.mjs`](gates/vertex-pull-gate.mjs) - Do vertex streams a stage pulls itself match WebGPU's own fetch, and is a normalised number the nearest float? (CI) (`npm run cdp:pull`)
- [`gates/arb-frames-gate.mjs`](gates/arb-frames-gate.mjs) - Does an OpenGL program that loads an ARB vertex program show its frames in a browser through the launcher's path (engine worker, process worker, graphics worker, page), the run not stopped? (CI) (`npm run cdp:arb`)
- [`gates/large-bottle-gate.mjs`](gates/large-bottle-gate.mjs) - Does a bottle past 4 GiB, whose memory is a memory64, run in a real browser at both widths? (`npm run cdp:bottle`)
- [`gates/last-words-gate.mjs`](gates/last-words-gate.mjs) - Does each worker of the build that dies say why, with its stack, to the thread that made it? (`node tools/gates/last-words-gate.mjs [--browser chrome | webkit]`)
- [`gates/player-gate.mjs`](gates/player-gate.mjs) - Does the player page show the same picture with the canvas in the graphics worker as with the frames sent back to the engine's thread, by the browser's own screenshot? (CI) (`npm run cdp:player, npm run cdp:rust (graphics.rust), npm run cdp:shown (device.shownBy, as in Safari)`)
- [`gates/sound-gate.mjs`](gates/sound-gate.mjs) - Does the player page play a program's sound after a press as a person's: does the audio thread take its blocks, and is what goes to the loudspeaker no silence? (CI) (`npm run cdp:sound`)
- [`gates/high-address-gate.mjs`](gates/high-address-gate.mjs) - Does a frame leave the same garbage in Chromium wherever the program's memory lies, below 1 GB or above it? (`npm run cdp:high`)
- [`gates/gl-lighting-gate.mjs`](gates/gl-lighting-gate.mjs) - Does the GPU light a fixed-function OpenGL vertex as the CPU does? (`npm run cdp:lighting`)
- [`gates/gl-core-gate.mjs`](gates/gl-core-gate.mjs) - How do the existing GL context and an isolated Rust/Wasm subset compare in Chrome on the same ring bytes? (`node tools/gates/gl-core-gate.mjs [--adapter hardware] [--capture FILE]`)
- [`gates/gl-stages-gate.mjs`](gates/gl-stages-gate.mjs) - Do the fixed stages act beside an OpenGL program as the specification has them? (`npm run cdp:stages`)
- [`gates/gl-language-gate.mjs`](gates/gl-language-gate.mjs) - Does the OpenGL in Rust draw GLSL as the JavaScript does, pixel by pixel? (`npm run cdp:language`)
- [`gates/gl-depth-gate.mjs`](gates/gl-depth-gate.mjs) - Does the OpenGL renderer in Rust hold a depth texture as the specification has it: given by the program, copied or blitted from a depth buffer, compared as it is read? (`npm run cdp:depths`)
- [`gates/gl-assembly-gate.mjs`](gates/gl-assembly-gate.mjs) - Does the OpenGL renderer in Rust draw ARB vertex and fragment programs as their extensions have them: every instruction, state, parameter, target and result? (`npm run cdp:assembly`)
- [`gates/gl-format-gate.mjs`](gates/gl-format-gate.mjs) - Does the OpenGL renderer in Rust keep a texel as its format has it, read back as floats: past one, below nought, in finer steps than eight bits - given, cleared, copied, blitted, averaged and sampled, on a device of every feature and one of none? (`npm run cdp:formats`)
- [`gates/gl-values-gate.mjs`](gates/gl-values-gate.mjs) - Does GLSL compute the numbers of its specification in the renderer in Rust, where both renderers once had them wrong alike? (`npm run cdp:values`)
- [`gates/gl-texel-gate.mjs`](gates/gl-texel-gate.mjs) - Does a program read out of an OpenGL texture what its format holds, by BC, by ASTC and decoded? (`npm run cdp:texels`)
- [`gates/d3dx-copy-gate.mjs`](gates/d3dx-copy-gate.mjs) - Does D3DXLoadSurfaceFromSurface between render targets leave the same texels copied by the device as by the program's memory, whatever the formats, rectangles, levels and overlap? (`npm run cdp:copies`)
- [`gates/kept-textures-gate.mjs`](gates/kept-textures-gate.mjs) - Does every draw show the textures bound at it, by its pixels, where one binding, texel or shader changed since the draw before (Direct3D 8 and 9, OpenGL by ARB programs and by GLSL)? (`npm run cdp:kept`)
- [`gates/spirv-gate.mjs`](gates/spirv-gate.mjs) - Does OpenGL's SPIR-V path compute what its GLSL source does? (`npm run cdp:spirv`)
- [`gates/scenes-run.mjs`](gates/scenes-run.mjs) - After a merge, does every endless program of ours still run? (`node tools/gates/scenes-run.mjs [scene...] [--seconds 4] [--jobs 4]`)

### `checks/`

- [`checks/check-budget-writes.mjs`](checks/check-budget-writes.mjs) - The emitter writes a region's budget only as a count (`npm run check:boundaries`)
- [`checks/check-cache-fallbacks.mjs`](checks/check-cache-fallbacks.mjs) - No site keeps a store of its own beside the run's cache for no cache or no room, and no layer stands in for a missing one (`node tools/checks/check-cache-fallbacks.mjs`)
- [`checks/check-compare-pages.mjs`](checks/check-compare-pages.mjs) - Every page the Direct3D comparisons serve still bundles: they are run by hand, before a parcel of the core in Rust (`node tools/checks/check-compare-pages.mjs`)
- [`checks/check-core-glue.mjs`](checks/check-core-glue.mjs) - The JavaScript about a drawing core in Rust only shrinks: what it decides at each draw is the core's to decide (`node tools/checks/check-core-glue.mjs`)
- [`checks/check-core-tables.mjs`](checks/check-core-tables.mjs) - What does each table of a fixed length in OpenGL's core in Rust do with one thing more than it holds? (`node tools/checks/check-core-tables.mjs [--list]`)
- [`checks/check-block-words.mjs`](checks/check-block-words.mjs) - One word of a device's block has one owner, in Direct3D's layout and in OpenGL's, and what both run touches only the words both have (`node tools/checks/check-block-words.mjs`)
- [`checks/check-state-words.mjs`](checks/check-state-words.mjs) - One word of the Rust OpenGL context's state has one owner: no two names take the same place (`node tools/checks/check-state-words.mjs`)
- [`checks/check-wasm-callers.mjs`](checks/check-wasm-callers.mjs) - No function that outlives a run calls the run's wasm itself: Chrome keeps the run's memory for it (`node tools/checks/check-wasm-callers.mjs`)
- [`checks/check-thread-loads.mjs`](checks/check-thread-loads.mjs) - No thread of a run loads a module it did not: the engine's, a process's, an executor's, a translator's, the graphics worker's (`node tools/checks/check-thread-loads.mjs`)
- [`checks/check-top-loops.mjs`](checks/check-top-loops.mjs) - No loop runs at the top level of a module we ship, where V8 would compile the whole file for it (`node tools/checks/check-top-loops.mjs`)
- [`checks/check-garbage-forms.mjs`](checks/check-garbage-forms.mjs) - Is new code of the engine's running paths written in a form that makes garbage each time: a spread, a new list or object answered, a closure handed over, a Map whose keys come and go, an await? Says what to write instead (`node tools/checks/check-garbage-forms.mjs [--write | --anew] [--list [PATH-PIECE]]`)
- [`checks/check-undefined-fill.mjs`](checks/check-undefined-fill.mjs) - No list that is kept is emptied by `fill(undefined)`, which makes a new array each time in Chrome (`node tools/checks/check-undefined-fill.mjs`)
- [`checks/check-region-makes.mjs`](checks/check-region-makes.mjs) - What a translator makes for each region it forms and emits - objects, lists, closures, strings, views - and the room its lists take as they grow, did not grow in any function, at 32 and at 64 bits (against region-makes.json; --write keeps a gain, --list names the functions that make most) (`npm run check:boundaries`)
- [`checks/check-rare-closures.mjs`](checks/check-rare-closures.mjs) - No function in a hot folder is given a scope at every call for a closure it makes only sometimes, nor makes a list to set variables from or an empty default; what is there already only shrinks (`node tools/checks/check-rare-closures.mjs [--write | --anew] [--list]`)
- [`checks/check-kept-arguments.mjs`](checks/check-kept-arguments.mjs) - No async function gives a parameter another value to let go of what it was handed where V8 keeps that through every wait: with a default, a rest or a pattern among the parameters, or where it asks `arguments` (`node tools/checks/check-kept-arguments.mjs`)
- [`checks/check-caller-after-wait.mjs`](checks/check-caller-after-wait.mjs) - What a call goes on with after a wait does not ask whose call it is, nor call a handler that does; what is there already only shrinks (`node tools/checks/check-caller-after-wait.mjs [--write] [--list]`)
- [`checks/check-library-needs.mjs`](checks/check-library-needs.mjs) - Every library of the engine's another one calls at once is brought with it (`node tools/checks/check-library-needs.mjs`)
- [`checks/check-required-calls.mjs`](checks/check-required-calls.mjs) - No layer calls a method of a layer it requires as if it might be missing (`node tools/checks/check-required-calls.mjs`)
- [`checks/check-emit-options.mjs`](checks/check-emit-options.mjs) - Every emit option reaches the cache key (`npm run check:boundaries`)
- [`checks/check-emit-places.mjs`](checks/check-emit-places.mjs) - No emitter writes a place in the tables or the state page as a number (`npm run check:boundaries`)
- [`checks/check-guest-pointers.mjs`](checks/check-guest-pointers.mjs) - A handler faults on a bad guest pointer only as Windows does, and makes no host buffer of a wrong length first (`npm run check:boundaries`)
- [`checks/check-gl-state-writes.mjs`](checks/check-gl-state-writes.mjs) - Is a value of an OpenGL context's state written anywhere but by its writer, past the version a draw's scene goes by? (`node tools/checks/check-gl-state-writes.mjs`)
- [`checks/check-export-releases.mjs`](checks/check-export-releases.mjs) - Is every function Windows has only since a later release dated, so that no earlier Windows is given it? (`node tools/checks/check-export-releases.mjs`)
- [`checks/check-float-copies.mjs`](checks/check-float-copies.mjs) - Does a new place move a single float through a JavaScript number with nothing computed on it, where Safari's engine loses a NaN's bits? (`node tools/checks/check-float-copies.mjs [--write] [--list]`)
- [`checks/check-guest-access.mjs`](checks/check-guest-access.mjs) - Does a layer read or write guest memory past the memory port (memory.port, host.guest): a local accessor or string helper of its own, a read copied again? (`node tools/checks/check-guest-access.mjs [--write] [--list]`)
- [`checks/check-code-width.mjs`](checks/check-code-width.mjs) - Does a place in core put machine code into guest memory without saying for which width (i386 code in a 64-bit process)? (`node tools/checks/check-code-width.mjs [--list]`)
- [`checks/check-engine-promises.mjs`](checks/check-engine-promises.mjs) - Is a wasm module compiled or instantiated with no turn of the event loop, where a WebKit worker may lose the answer? (`node tools/checks/check-engine-promises.mjs [src...]`)
- [`checks/check-byte-atomics.mjs`](checks/check-byte-atomics.mjs) - Does a module change a byte with Atomics.or, and, xor or sub, which Safari's engine leaves out once the code is hot? (`node tools/checks/check-byte-atomics.mjs [src...]`)
- [`checks/check-stale-views.mjs`](checks/check-stale-views.mjs) - Does core make a view of a shared memory by memory.buffer, which a thread sees short for a while after another grew it, instead of bufferReaching or viewReaching? (`node tools/checks/check-stale-views.mjs [src]`)
- [`checks/check-machine-buffer.mjs`](checks/check-machine-buffer.mjs) - Does a site in core or cork make shared or large memory outside the machine buffer (a SharedArrayBuffer, a WebAssembly.Memory, a Cellar maker, an ArrayBuffer past 1 MiB) beyond the baseline? (`node tools/checks/check-machine-buffer.mjs [--write] [--list]`)
- [`checks/check-copies.mjs`](checks/check-copies.mjs) - Does core make a new copy of bytes the machine already holds: a guest block read into a new array and handed on, kept beside guest memory in a field, read for one value, or a typed array duplicated into a message or a GPU write? (`node tools/checks/check-copies.mjs [--write] [--list [--under layers/graphics]]`)
- [`checks/check-view-lengths.mjs`](checks/check-view-lengths.mjs) - Does core or cork ask a view over a wasm memory for its `length`, which V8 13.6 can take for a negative number once the memory has grown past 2 GiB, where `byteLength` is right? (`node tools/checks/check-view-lengths.mjs`)
- [`checks/copy-inventory.mjs`](checks/copy-inventory.mjs) - Where in core's source are bytes made again instead of read where they lie - a guest read into a new array, host bytes written into the guest, a typed array sliced, copied, spread, cloned or posted - by the compiler's types, so the board's copy inventory can be matched to the tree as it is now? (`node tools/checks/copy-inventory.mjs [--write] [--summary] [--json FILE] [--under layers/win32]`)
- [`checks/check-crt-names.mjs`](checks/check-crt-names.mjs) - Which functions of Windows' C runtimes do we not have, and has one we had been lost? (`node tools/checks/check-crt-names.mjs`)
- [`checks/check-crossings.mjs`](checks/check-crossings.mjs) - Does the modules' code cross the JS runtime where the baseline has no one-off reason for it: a JSON.stringify or JSON.parse, a postMessage, a structuredClone, a new TextEncoder or TextDecoder? (`node tools/checks/check-crossings.mjs [--write] [--list]`)
- [`checks/check-no-room.mjs`](checks/check-no-room.mjs) - Does every exported function tell what it answers when there is no memory for the call, by its result's type or `noRoom`? (`node tools/checks/check-no-room.mjs [--write] [--list [LIBRARY]]`)
- [`checks/check-pointer-outs.mjs`](checks/check-pointer-outs.mjs) - Does a handler or COM method write a pointer out (void **, IUnknown **, LPOLESTR *) as a dword, cutting it in a 64-bit process? (`node tools/checks/check-pointer-outs.mjs [--write] [--list]`)
- [`checks/check-out-widths.mjs`](checks/check-out-widths.mjs) - Does any export of any library, called in a 64-bit process with every place filled with 0xCC, write a pointer, a handle or a size as a dword? (`node tools/checks/check-out-widths.mjs [--list] [--only RE] [--write]`)
- [`checks/check-wide-addresses.mjs`](checks/check-wide-addresses.mjs) - A 64-bit process's handler answers the same call the same wherever its memory lies: RAX whole, what it writes, what it faults on; and none cuts an address it is handed whole back to a dword (`node tools/checks/check-wide-addresses.mjs [--list] [--high 0x90100000] [--known FILE] [--write-known] [--trace]`)
- [`checks/check-option-shapes.mjs`](checks/check-option-shapes.mjs) - Are the names and kinds createApp and the translator hold their options to those the types declare? (`node tools/checks/check-option-shapes.mjs [--write]`)
- [`checks/check-out-before-park.mjs`](checks/check-out-before-park.mjs) - A handler writes guest memory or its last error only as its wait ends, never before it parks (`npm run check:boundaries`)
- [`checks/check-tools-types.mjs`](checks/check-tools-types.mjs) - Does a tool import what is not there, call with an argument missing, or gain a type error (every file of tools/ read by TypeScript)? (`node tools/checks/check-tools-types.mjs [--write] [--list]`)
- [`checks/after-merge.mjs`](checks/after-merge.mjs) - After a merge, conflicts included: the generated files made anew, the baselines merged and only lowered, and what changed (`node tools/checks/after-merge.mjs`)
- [`checks/run-checks.mjs`](checks/run-checks.mjs) - Every rule of the code at once, each check run whatever the others say, and the list of them (`npm run check:boundaries -- [--only RE] [--jobs N]`)
- [`checks/check-is-main.mjs`](checks/check-is-main.mjs) - No script decides it was started by comparing paths itself (`npm run check:boundaries`)
- [`checks/check-link-slots.mjs`](checks/check-link-slots.mjs) - One machine a slot of a process's link (`npm run check:boundaries`)
- [`checks/check-run-links.mjs`](checks/check-run-links.mjs) - Every Cellar link core opens goes through linkSide (`npm run check:boundaries`)
- [`checks/check-lock-release.mjs`](checks/check-lock-release.mjs) - A locked word is not released by a plain store (`npm run check:boundaries`)
- [`checks/check-frame-writes.mjs`](checks/check-frame-writes.mjs) - Every write of the frame table is told to the runtime (flat addressing holds) (`npm run check:boundaries`)
- [`checks/check-overlapped-layout.mjs`](checks/check-overlapped-layout.mjs) - OVERLAPPED's offsets are written in one file (`npm run check:boundaries`)
- [`checks/check-struct-tables.mjs`](checks/check-struct-tables.mjs) - no structure's offsets, a pointer's field above all, are written down by hand past the baseline (`node tools/checks/check-struct-tables.mjs [--write] [--list]`)
- [`checks/check-text-pairs.mjs`](checks/check-text-pairs.mjs) - no A function and its W twin are written apart past the baseline (`node tools/checks/check-text-pairs.mjs [--write] [--list [library]]`)
- [`checks/check-control-structs.mjs`](checks/check-control-structs.mjs) - no common control and nothing in gdi32 reads a structure in guest memory by a number past the baseline (`node tools/checks/check-control-structs.mjs [--list]`)
- [`checks/check-source-characters.mjs`](checks/check-source-characters.mjs) - Does a module's source file hold a character above U+00FF, which makes V8 keep the whole file at two bytes a character in each thread? (`node tools/checks/check-source-characters.mjs`)
- [`checks/check-bundle-characters.mjs`](checks/check-bundle-characters.mjs) - Every built Core JavaScript file fits in Latin-1, including regular expressions (`npm run build && node tools/checks/check-bundle-characters.mjs`)
- [`checks/check-package-files.mjs`](checks/check-package-files.mjs) - Core's package ships what its files import (`npm run check:boundaries`)
- [`checks/check-reference-tests.mjs`](checks/check-reference-tests.mjs) - Which tests run what moved to Rust in the JavaScript no package has, and does each new one say why? (`node tools/checks/check-reference-tests.mjs [--list]`)
- [`checks/check-routine-leaves.mjs`](checks/check-routine-leaves.mjs) - A 64-bit process's graphics routine, and each compiled function the build marks one, is a leaf to the unwinder, and it can follow the others (`npm run check:boundaries`)
- [`checks/check-scan-windows.mjs`](checks/check-scan-windows.mjs) - A scan of guest memory stays in its region (`npm run check:boundaries`)
- [`checks/check-stack-pointer.mjs`](checks/check-stack-pointer.mjs) - A thread's stack pointer is read and moved whole, never by its low half (`npm run check:boundaries`)
- [`checks/check-store-protocol.mjs`](checks/check-store-protocol.mjs) - A store's protocol is spoken only in GameHub (`npm run check:boundaries`)
- [`checks/check-comment-length.mjs`](checks/check-comment-length.mjs) - Does core or cork hold more comment blocks over 10 lines than the baseline, file by file? (`node tools/checks/check-comment-length.mjs [--write]`)
- [`checks/check-text-codecs.mjs`](checks/check-text-codecs.mjs) - No TextDecoder or TextEncoder is made in core outside src/system/text.js, but the files it lists (`node tools/checks/check-text-codecs.mjs`)
- [`checks/check-module-registries.mjs`](checks/check-module-registries.mjs) - No FinalizationRegistry at a module's top level, holding runs past their end (`npm run check:boundaries`)
- [`checks/check-volume-spread.mjs`](checks/check-volume-spread.mjs) - No volume is copied by object spread (`npm run check:boundaries`)
- [`checks/check-wall-bounds.mjs`](checks/check-wall-bounds.mjs) - No test bounds a wall-clock time (`npm run check:boundaries`)
- [`checks/check-wide-limits.mjs`](checks/check-wide-limits.mjs) - A UTF-16 string read with the width named is given its limit in bytes, by the guest's present readers (`npm run check:boundaries`)
- [`checks/check-buffer-identity.mjs`](checks/check-buffer-identity.mjs) - Whether two views are of one memory is asked of the memory, not told by their buffers, of which a shared memory that grew has several (`npm run check:boundaries`)
- [`checks/check-doorbell-places.mjs`](checks/check-doorbell-places.mjs) - No word of ours lies in a doorbell's place, whose words are all Cellar's: one there was written over by a later Cellar, and an executor ran past its slice (`npm run check:boundaries`)
- [`checks/check-cellar-numbers.mjs`](checks/check-cellar-numbers.mjs) - Each number of Cellar's layouts written down in a small module of ours in Rust is Cellar's own still: one that moved with a version had a store look at other words, and go by where it might not (`npm run check:boundaries`)
- [`checks/check-rust-atomics.mjs`](checks/check-rust-atomics.mjs) - No module in Rust lost its atomic operations as it was built: the compiler makes plain ones of them where it is not told of the feature, and what another thread added meanwhile is gone (`npm run check:boundaries`)
- [`checks/check-wasm-places.mjs`](checks/check-wasm-places.mjs) - No wasm module kept in the repository names a place of the machine it was made on, which made another's build of the same sources other bytes (`npm run check:boundaries`)
- [`checks/check-unsigned-places.mjs`](checks/check-unsigned-places.mjs) - Is a place of the run's memory the Rust answers read unsigned, as one past 2 GiB comes below zero? (`node tools/checks/check-unsigned-places.mjs`)
- [`checks/check-kept-rooms.mjs`](checks/check-kept-rooms.mjs) - Who keeps a view of a room of the run's cache is told when the memory grew and the view is made anew, or holds an old buffer an engine counts whole (`npm run check:boundaries`)
- [`checks/check-buffer-words.mjs`](checks/check-buffer-words.mjs) - No buffer's length is cut to 32 bits, where a memory of 4 GiB has none (`npm run check:boundaries`)
- [`checks/check-wide-arguments.mjs`](checks/check-wide-arguments.mjs) - A host function or COM method taking a 64-bit, floating or wide structure argument by value says so to the bridge, for an x86-64 caller, and keeps an address the bridge hands it whole (`npm run check:boundaries`)
- [`checks/check-pointer-writes.mjs`](checks/check-pointer-writes.mjs) - Every guest pointer is read and written whole by the memory layer's reader and writer (or win32's guest ptr/setPtr), never as a dword and a zero made by hand (`npm run check:boundaries`)
- [`checks/check-method-signatures.mjs`](checks/check-method-signatures.mjs) - Every COM method is declared by its signature, which names the addresses it is handed whole; what is not yet is a baseline that only shrinks (`npm run check:boundaries`)
- [`checks/check-signatures.mjs`](checks/check-signatures.mjs) - How many exports have no signature, name a type of no kind, take their variadic arguments by hand, or patch a parameter's width; each number only falls (--list says which) (`node tools/checks/check-signatures.mjs [--write] [--list [library]]`)
- [`checks/check-decision-numbers.mjs`](checks/check-decision-numbers.mjs) - Each decision number is one heading, and every citation of one is carried (`npm run check:boundaries`)
- [`checks/two-emitters.mjs`](checks/two-emitters.mjs) - A second emitter answers as the JavaScript one: the module's bytes, the rows and the refusals of the digest's regions, at both widths, under every option, layout and host (`node tools/checks/two-emitters.mjs --other <module>`)
- [`checks/emit-digest.mjs`](checks/emit-digest.mjs) - The 32-bit translation is unchanged (--check against emit-digest.json) (`npm run check:boundaries`)
- [`checks/check-emit-density.mjs`](checks/check-emit-density.mjs) - The wasm bytes a guest byte takes did not grow, at 32 and at 64 bits (against emit-density.json; --write keeps a gain) (`npm run check:boundaries`)
- [`checks/check-catalog.mjs`](checks/check-catalog.mjs) - Every file under tools/ is in this catalog, in its category, and every instrument has a real sample (`npm run check:boundaries`)
- [`checks/check-cellar-commit.mjs`](checks/check-cellar-commit.mjs) - Does this tree stand with the commit of Cellar it needs (tools/checks/cellar-commit.json), or were its tests run over another? (`node tools/checks/check-cellar-commit.mjs`)
- [`checks/check-cork-settings.mjs`](checks/check-cork-settings.mjs) - cork's settings, its docs and the core's EngineConfig are one table (`npm run check:boundaries`)
- [`checks/check-garbage.mjs`](checks/check-garbage.mjs) - Does a settled run make garbage at a site not listed, on any thread: the scheduler, input, files, sound, OpenGL, Direct3D 8, 9 and 11? A listed site has grown past 4 times its bytes and by more than 2 % of its thread's list. `--chrome` (`npm run cdp:garbage`, by hand and before main, 10 minutes): the same in a headless browser, whose V8 boxes every number past 2^30, and whether a site is Chrome's alone (`node tools/checks/check-garbage.mjs [scenario...] [--part N/OF] [--chrome] [--write | --anew] [--list] [--sleeps] [--before <tree>]`)
- [`checks/check-live-heap.mjs`](checks/check-live-heap.mjs) - How many bytes of live heap does one held texture (with its levels) and one held shader, drawn with or not, cost the engine's thread and the graphics worker, and is it within the limit? (`node tools/checks/check-live-heap.mjs`)

### `generators/`

- [`generators/com-interfaces.mjs`](generators/com-interfaces.mjs) - Rewrite what the public headers say of each COM interface the engine names (methods in order, how each argument is passed) (`node tools/generators/com-interfaces.mjs <directory of Wine's include files> [--check]`)
- [`generators/x86-corpus.mjs`](generators/x86-corpus.mjs) - Rewrite the 32-bit instruction corpus a real processor answered (gcc -m32), or with --only floats the dense set of float operations beside it (`node tools/generators/x86-corpus.mjs [--only floats]`)
- [`generators/x64-corpus.mjs`](generators/x64-corpus.mjs) - Rewrite the 64-bit instruction corpus (clang) (`node tools/generators/x64-corpus.mjs`)
- [`generators/mp3-fixtures.mjs`](generators/mp3-fixtures.mjs) - Rewrite the reference samples the MPEG layer III decoder is held to (minimp3 from git history) (`node tools/generators/mp3-fixtures.mjs --reference <dir>/minimp3.js`)
- [`generators/films.mjs`](generators/films.mjs) - Rewrite the films the video decoder is held to, and what the reference build decodes them to (ffmpeg) (`node tools/generators/films.mjs --reference <checkout> --wasm <video-decoder.wasm>`)
- [`generators/x64-decode-fixture.mjs`](generators/x64-decode-fixture.mjs) - Rewrite the 64-bit decoder's reference from compiled code (`node tools/generators/x64-decode-fixture.mjs`)
- [`generators/sign-specs.mjs`](generators/sign-specs.mjs) - Move each signature comment over a host function into its spec as sig, and take out the fields the signature derives (--table <module> gives the specs an old table of address arguments knew by name theirs) (`node tools/generators/sign-specs.mjs [--write] [--table <module>] [path...]`)
- [`generators/bc-corpus.mjs`](generators/bc-corpus.mjs) - Rewrite the BC6H/BC7 decoder corpus (`node tools/generators/bc-corpus.mjs`)
- [`generators/tess-corpus.mjs`](generators/tess-corpus.mjs) - Rewrite the tessellator's corpus from Microsoft's reference tessellator (`node tools/generators/tess-corpus.mjs`)
- [`generators/gl-registry.mjs`](generators/gl-registry.mjs) - Rewrite OpenGL's command sizes from Khronos' gl.xml (`node tools/generators/gl-registry.mjs`)
- [`generators/glsl-corpus.mjs`](generators/glsl-corpus.mjs) - Write down every shader the OpenGL tests compile, for the gate of the shading language in Rust (`node tools/generators/glsl-corpus.mjs`)
- [`generators/glsl-functions.mjs`](generators/glsl-functions.mjs) - Rewrite GLSL's built-in functions from the GLSL specification (`node tools/generators/glsl-functions.mjs`)
- [`generators/steam-interfaces.mjs`](generators/steam-interfaces.mjs) - Rewrite the Steamworks interfaces' vtables from the SDK headers (`node tools/generators/steam-interfaces.mjs`)
- [`generators/windows-libraries.mjs`](generators/windows-libraries.mjs) - Rewrite the loader's list of the libraries Windows itself carries, from Wine's configure.ac (`node tools/generators/windows-libraries.mjs <configure.ac>`)
- [`generators/uia-ids.mjs`](generators/uia-ids.mjs) - Rewrite UI Automation's identifiers from the SDK headers (`node tools/generators/uia-ids.mjs`)
- [`generators/crt-dictionary.mjs`](generators/crt-dictionary.mjs) - Rewrite cork's dictionary of C runtime signatures (`node tools/generators/crt-dictionary.mjs`)

### `ci/`

- [`ci/ci-layers.mjs`](ci/ci-layers.mjs) - Which packages does a push make CI check? (`run by .github/workflows/ci.yml`)
- [`ci/readme-links.mjs`](ci/readme-links.mjs) - A package's README links point at the commit published (`run by .github/workflows/publish.yml`)

### `lib/`

- [`lib/cellar-numbers.mjs`](lib/cellar-numbers.mjs) - The numbers of Cellar's layouts a module in Rust has written down, held to Cellar's own sources
- [`lib/bundle-page.mjs`](lib/bundle-page.mjs) - The code of a page a Direct3D comparison serves, built one way for them all
- [`lib/engine-exports.mjs`](lib/engine-exports.mjs) - What the engine's own libraries export by name on a Windows and a width, for the checks that hold it against a list
- [`lib/memory-road-arm.mjs`](lib/memory-road-arm.mjs) - One arm of bench/memory-road.mjs: a program at two lengths, their difference timed, and the road its memory was on, the same in node and in a page's worker
- [`lib/capture-borrower.mjs`](lib/capture-borrower.mjs) - The program's memory a graphics capture kept, as a played device made again in Node reads it: what each call read, laid where it read it
- [`lib/piece-file.mjs`](lib/piece-file.mjs) - A gzip file written a piece at a time as a run makes it, whole up to its last piece however the run ended
- [`lib/commit.mjs`](lib/commit.mjs) - The commit a tree is at, for what is written down from it
- [`lib/test-run.mjs`](lib/test-run.mjs) - A set of test files run to its end under the progress reporter: a failing test is said with its place and the run goes on; a file whose process or runner dies is said as failed with that cause and the files left are run
- [`lib/shared-messages.mjs`](lib/shared-messages.mjs) - Which message carries shared memory past a thread's set-up, for which JavaScriptCore collects the heap of the thread that hears it: thrown where it is sent, in every thread of the tests (test-preload.mjs)
- [`lib/test-preload.mjs`](lib/test-preload.mjs) - Loaded into every test file by test-run.mjs: a turn of the event loop after each test, so that a file whose tests await nothing is heard of, and each t.after hook dropped once it has run, so that a file does not hold every engine it made
- [`lib/test-progress.mjs`](lib/test-progress.mjs) - A node test reporter: files done of all, tests passed and failed, the files running now and for how long; a test past its limit (30 s) has its file's process ended and is said as failed - written to a status file every few seconds
- [`lib/view-lengths.mjs`](lib/view-lengths.mjs) - In a node run (node --import), which functions of ours ask a view of a whole memory for its `length`, which V8 13.6 can take for a negative number from 2 GiB on? BOTTLIFY_VIEW_LENGTHS names the file they go to; its test holds core and cork to none.
- [`lib/copy-guard.mjs`](lib/copy-guard.mjs) - In a node test run (node --import), which core functions copy the bytes of memories marked as the program's, or write host bytes into them - for copy-guard.mjs
- [`lib/emit-corpus.mjs`](lib/emit-corpus.mjs) - The image walk, seeded sequences and host options shared by the emit digest and translation benchmark
- [`lib/guest-code.mjs`](lib/guest-code.mjs) - Core's own guest code and its call stubs as programs for a translator's gates, at either width
- [`lib/two-emitters.mjs`](lib/two-emitters.mjs) - The same batches down two emitters, everything they answer compared, an option read with one case alone told, and what is left where room runs out
- [`lib/region-pairs.mjs`](lib/region-pairs.mjs) - Two runtimes' live regions laid side by side, for two-writers.mjs
- [`lib/wasm-code.mjs`](lib/wasm-code.mjs) - A wasm function's body read an instruction at a time: bytes by kind, runs of instructions that repeat, for live-wasm.mjs
- [`lib/wasm-atomics.mjs`](lib/wasm-atomics.mjs) - Whether a wasm module's code has atomic operations, whether a source in Rust asks for them, and what sources a root of Rust is made of
- [`lib/rust-wasm.mjs`](lib/rust-wasm.mjs) - Rust compiled for the run's memory of either width: the one compiler and flags
- [`lib/common.mjs`](lib/common.mjs) - isMain, options, a median, where bundles lie (BOTTLIFY_BUNDLES)
- [`lib/audio-thread.mjs`](lib/audio-thread.mjs) - The page's audio thread in node: a worker running the real worklet over a run's sound output, on its own clock
- [`lib/endless-programs.mjs`](lib/endless-programs.mjs) - Programs that run one path of the engine and never end, for a measure of a settled run
- [`lib/heap-paths.mjs`](lib/heap-paths.mjs) - The shortest way from the roots of a heap snapshot to each object of a name (`heap-held.mjs --path`, the player's gate)
- [`lib/heap-snapshot.fixture.mjs`](lib/heap-snapshot.fixture.mjs) - A heap snapshot in V8's layout, of a list of nodes and edges, for the tests of what reads one
- [`lib/machine-speed.mjs`](lib/machine-speed.mjs) - How fast the machine itself was while a run went on, a line in the reports of `game.mjs` and `webkit.mjs`: the same work each ten seconds beside it, loud where it did not cost the same, and the time stolen by other machines of the host.
- [`lib/garbage-scene.mjs`](lib/garbage-scene.mjs) - An endless program of the garbage gate at work, the same in node and in a page's worker: the fake GPU, a mark of how far it is, and garbage made on purpose for the window to find.
- [`lib/jit-names.mjs`](lib/jit-names.mjs) - Which function's machine code lay at an address at a moment, by the JITDump JavaScriptCore writes?
- [`lib/source-names.mjs`](lib/source-names.mjs) - Which function of our sources a minified build's function is, by the hash JavaScriptCore names it with?
- [`lib/thread-time.mjs`](lib/thread-time.mjs) - What a thread did with its time by its CPU profile: worked, waited in a spin, slept in a wait, by who asked for it, or was idle. In every profile's report; a wait under a name it does not know fails its test.
- [`lib/known-differences.mjs`](lib/known-differences.mjs) - Which scenes the Rust and the JavaScript Direct3D 9 are known to draw apart, on which adapter and by how much, so that `d3d9-compare.mjs` fails on any other
- [`lib/draw-repeats.mjs`](lib/draw-repeats.mjs) - How much of a frame's drawing says again what the draw before it said, or the frame before: what joining draws or a recorded bundle could save, counted at the browser's own calls on any build (`/draws?seconds=10` of `game.mjs --control PORT`)
- [`lib/pipeline-list.mjs`](lib/pipeline-list.mjs) - The list of pipelines beside a bottle, read for a run and written after it (`game.mjs --keep-pipelines`)
- [`lib/threads-stand.mjs`](lib/threads-stand.mjs) - Where every thread of a page stands when no frame comes: the word it sleeps on, or the function it runs, told from outside, the engine asked nothing (`game.mjs --stands S`, off unless asked for: a look stops them)
- [`lib/fault-report.mjs`](lib/fault-report.mjs) - Who holds the memory a program goes wrong over, at the moment it does: every pointer to it in all of the program's memory, by the kind of place each is in, the managed array that held a bad one, and where each thread stands; or stop it at an address where a value is out of its bounds (`game.mjs --fault-report JSON`, off unless asked for)
- [`lib/long-calls.mjs`](lib/long-calls.mjs) - Which single call of Windows held the program for 8 ms or more, when, and was the engine at work on it, at something else, or waiting for its answer? In the report of `game.mjs`, from the second the level began
- [`lib/run-opening.mjs`](lib/run-opening.mjs) - When did a program finish loading and begin to play, by general signs, and how many frames a second came after? In the reports of `game.mjs` and `webkit.mjs`, whose averages leave the load out
- [`lib/webkit-threads.mjs`](lib/webkit-threads.mjs) - Where each worker of a WebKit page stands when no frame comes: its wait in the kernel and its stack by gdb, nothing put into the page (`webkit.mjs --stands S`)
- [`lib/heap-sites.mjs`](lib/heap-sites.mjs) - V8's sampling heap profile summed by the JS function that allocated, a built-in's bytes its caller's, over a window or between two readings, as rows and as a report's lines
- [`lib/jsc-places.mjs`](lib/jsc-places.mjs) - Where JavaScriptCore makes objects in a source, and the source with a counter at every function and block
- [`lib/thread-ticks.mjs`](lib/thread-ticks.mjs) - Whether the timers of an engine's threads come while a program plays, and their longest silence
- [`lib/shipped-form.mjs`](lib/shipped-form.mjs) - The engine's sources run in node as the build writes them for a player, the places still told by the sources' lines
- [`lib/shipped-form-make.mjs`](lib/shipped-form-make.mjs) - Writes those forms, in a process apart from the one measured
- [`lib/thread-kinds.mjs`](lib/thread-kinds.mjs) - What a thread of a node run does, by its name
- [`lib/node-heaps.mjs`](lib/node-heaps.mjs) - V8's sampling heap profiler on this thread and every worker of a node run, read while they run
- [`lib/side-allocations.mjs`](lib/side-allocations.mjs) - which side of a command path allocated a sampled byte, the engine's or the graphics worker's, when both run in one thread: marks in the samples' order, the fake GPU's left out
- [`lib/closed-clock.mjs`](lib/closed-clock.mjs) - the machine's time taken out of a counted run: the clock and the timers moved by what the program does
- [`lib/thread-profile.mjs`](lib/thread-profile.mjs) - a V8 CPU profile of the Node thread a tool runs the engine on, over a window of the run (install-watch and launch-probe --cpu-profile FILE:FROM:FOR)
- [`lib/stretch-host.mjs`](lib/stretch-host.mjs) - A tree's bare cpu host, made to play a recorded stretch of a run.
- [`lib/by-turns.mjs`](lib/by-turns.mjs) - The time of one program under two trees that run by turns, a process each.
- [`lib/machine-blocks.mjs`](lib/machine-blocks.mjs) - Which machine instructions a run of a guest block executes, from V8's listing (cork-asm's --blocks)
- [`lib/machine-causes.mjs`](lib/machine-causes.mjs) - What each machine instruction of translated code is for, by its shape and its neighbours' (--causes of pe-count and run-count)
- [`lib/qemu-count.mjs`](lib/qemu-count.mjs) - node under qemu-x86_64 with the counting plugin: marks, totals by kind of code (the guest's translated code by tier, our JavaScript, V8's own), the plugin built
- [`lib/cellar-commit.mjs`](lib/cellar-commit.mjs) - How does the Cellar in node_modules stand to the commit this tree needs: right, wrong, or not measured?
- [`lib/btl.mjs`](lib/btl.mjs) - The tools' path to core's bundle reader and writer
- [`lib/relay-option.mjs`](lib/relay-option.mjs) - --network and --roots for the runners
- [`lib/disk-directory.mjs`](lib/disk-directory.mjs) - A folder of this disk shaped as OPFS, for the translation store in Node
- [`lib/chromium-v8.mjs`](lib/chromium-v8.mjs) - Node's V8 set as Chromium's, for a tool that measures cork
- [`lib/fake-gpu.mjs`](lib/fake-gpu.mjs) - A GPU for the shipped build that takes every call and draws nothing: a module its workers import first (`import { fakeGpuModule } from '../lib/fake-gpu.mjs'`)
- [`lib/canvas-texture.mjs`](lib/canvas-texture.mjs) - A canvas for a browser whose software GPU loses the device once one is shown: a plain texture in its place (`import { CANVAS_ON_TEXTURE } from '../lib/canvas-texture.mjs'`)
- [`lib/cdp.mjs`](lib/cdp.mjs) - A Chrome DevTools Protocol client
- [`lib/browser.mjs`](lib/browser.mjs) - Find and launch a Chromium with a GPU and a CDP endpoint
- [`lib/shipped-script.mjs`](lib/shipped-script.mjs) - A source of ours as a shipped bundle has it, for a harness that runs the sources
- [`lib/server.mjs`](lib/server.mjs) - A static server for the pages, the sources and a bundle
- [`lib/connect.mjs`](lib/connect.mjs) - Attach to the shared browser and the launcher tab, for live.mjs
- [`lib/profile.mjs`](lib/profile.mjs) - Sample the engine's workers and fold a CPU profile, for game.mjs and frames.mjs
- [`lib/settings-option.mjs`](lib/settings-option.mjs) - How does a tool take the engine's settings from its command line, Infinity among them, and refuse a name the engine has not? (`import { settingsOf } from '../lib/settings-option.mjs'`)
- [`lib/wasm-modules.mjs`](lib/wasm-modules.mjs) - How many wasm modules and instances, of how many bytes, does each thread of a page hold, as it stands and once collected? (`node tools/run/game.mjs <bundle> --worker --coi --modules S`)
- [`lib/realm-probe.mjs`](lib/realm-probe.mjs) - How does a script get into every thread of a page before its own runs? (`import { probeRealms } from '../lib/realm-probe.mjs'`)
- [`lib/copy-probe.mjs`](lib/copy-probe.mjs) - Which lines copy the guest's memory into buffers of their own, which make buffers at all, and which send a message by structured clone, by bytes and count, and by the frame in a window of play, for game.mjs --copies, --copies-from and --allocations
- [`lib/indices-past.mjs`](lib/indices-past.mjs) - How many draws by index of a capture reach past their vertices, and how many good ones Safari drops after them (`graphics-replay.mjs --indices`)
- [`lib/gpu-trace.mjs`](lib/gpu-trace.mjs) - What the browser's GPU process did over some seconds, by thread and by Dawn's names, and its main thread's longest tasks (`game.mjs --gpu-trace FROM,TO`)
- [`lib/plain-draws.mjs`](lib/plain-draws.mjs) - The least a Direct3D 9 draw by shader costs in JavaScript, its GPU calls held to the engine's own (`d3d9-ring-draws.mjs --floor`)
- [`lib/draw-differences.mjs`](lib/draw-differences.mjs) - In what does each draw of a capture differ from the draw before it: pipeline, buffers, textures, uniforms, what the pass sets (`graphics-replay.mjs --differences`)
- [`lib/submit-bytes.mjs`](lib/submit-bytes.mjs) - How many bytes of uploads does each submit of a capture carry, and so what does a load hold at once (`graphics-replay.mjs --submits`)
- [`lib/tab-account.mjs`](lib/tab-account.mjs) - Put a tab's whole memory in one table that adds up to its footprint: the bottle by who has room in it, both threads' heaps by section, the unnamed rest last
- [`lib/take-tab.mjs`](lib/take-tab.mjs) - Take that table from a run going on (`game.mjs --tab S`)
- [`lib/memory-dump.mjs`](lib/memory-dump.mjs) - What each browser process holds by allocator (malloc, PartitionAlloc, V8 by isolate, Blink GC, the GPU's) and, on macOS, by page tag, span and owner (regions with vmmap's protections), the page's isolates measured in play and collected, for game.mjs --memory-dump and its /memory order
- [`lib/native-heap.mjs`](lib/native-heap.mjs) - A renderer's native heap sampled over CDP (Memory.startSampling), its frames named from breakpad .sym files and atos, and the live bytes by the first frame that is not an allocator, for game.mjs --native-heap and tools/read/native-heap.mjs
- [`lib/electron-sym/chromium-sym.mjs`](lib/electron-sym/chromium-sym.mjs) - A Chrome-compatible launcher (CDP_TEST_CHROME) for the Electron build whose symbols are public: an Electron app that opens pages in windows (hidden under --headless) and a CDP proxy that adds Target.createTarget; where.mjs says where tools/run/electron-sym.mjs put it
- [`lib/device-lag.mjs`](lib/device-lag.mjs) - How far the device is behind the engine, for game.mjs
- [`lib/made-sites.mjs`](lib/made-sites.mjs) - How often each place of a module's source makes an object, a list, a closure or a string, and how much room its lists take as they grow, counted in the source as it is loaded, whatever the engine
- [`lib/made-twice.mjs`](lib/made-twice.mjs) - What one executor of a process translated that another had made already, and why it was not taken, for game.mjs
- [`lib/run-report.mjs`](lib/run-report.mjs) - Which process a game report is of, the run's cache as its keeper stood, whence its relinks' functions came and how many of its modules are alive, for game.mjs
- [`lib/frame-window.mjs`](lib/frame-window.mjs) - The frames a watched window holds, for frames.mjs
- [`lib/png.mjs`](lib/png.mjs) - Pixels as a PNG - a frame opaque as the page shows it, a texture with its alpha - for game.mjs, install-watch.mjs and the live snapshot
- [`lib/timeout-report.mjs`](lib/timeout-report.mjs) - What a run that did not answer leaves, for game.mjs and drive
- [`lib/thread-window.mjs`](lib/thread-window.mjs) - A --series window by thread and executor, for game.mjs
- [`lib/webkit-disk.mjs`](lib/webkit-disk.mjs) - A disk for a page in WebKitGTK, whose build has no synchronous file handles: the tool's own server keeps the file
- [`lib/webkit-owners.mjs`](lib/webkit-owners.mjs) - Whose memory a stack of WebKit's asked for, by the names of its frames

### `fixtures/`

- [`fixtures/allocation.mjs`](fixtures/allocation.mjs) - How many bytes a function allocates a call, JS heap and ArrayBuffer backing stores apart, for the tests that hold a hot path to making no garbage
- [`fixtures/call-program.mjs`](fixtures/call-program.mjs) - Build a PE program of either width from the calls it makes, with routines and COM objects of its own for the system to call
- [`fixtures/make-pe.mjs`](fixtures/make-pe.mjs) - Build PE programs for the packages' tests
- [`fixtures/width-code.mjs`](fixtures/width-code.mjs) - Write the instructions of a program of either width: a value into a register, a call, an instruction on memory (under `call-program.mjs` and `width-program.mjs`)
- [`fixtures/guest-heap-world.mjs`](fixtures/guest-heap-world.mjs) - Run the guest's heap routines of either width on cork's test machine over the memory the host's half has, each call saying whether it was handed over (`guest-heap.test.js`, `long-blocks.test.js`)
- [`fixtures/width-program.mjs`](fixtures/width-program.mjs) - Build a seeded program of either width whose every answer folds, in order, into its exit code, and run it counting the calls that crossed (`call-program.mjs` is for what the system hands a program's own routines)
- [`fixtures/once-programs.mjs`](fixtures/once-programs.mjs) - Programs that show one picture through one drawing API (OpenGL, Direct3D 7, 8, 9, 11, DirectDraw 7) in a window that owes a paint, then sleep, or let the API go and draw there with GDI
- [`fixtures/vulkan-program.mjs`](fixtures/vulkan-program.mjs) - A Vulkan program from its instance to the shown frame: a swapchain, a render pass that clears to each colour in turn, the last left standing
- [`fixtures/ddraw-frames-program.mjs`](fixtures/ddraw-frames-program.mjs) - A program that draws as a 2D game of DirectDraw's does, a fill, sprites through a colour key, a lock and a copy to its window for ever, and one whose Direct3D 7 device draws there, for the garbage gate
- [`fixtures/ddraw-still-program.mjs`](fixtures/ddraw-still-program.mjs) - A DirectDraw program that leaves its last picture standing: fills, a sprite through its colour key, GDI by a surface's DC and a flip, at each depth a mode has or in a window, for the picture gates
- [`fixtures/gdi-frames-program.mjs`](fixtures/gdi-frames-program.mjs) - A program that draws as a 2D game does, a whole picture put on its window by SetDIBitsToDevice for ever, for the garbage gate
- [`fixtures/tone-program.mjs`](fixtures/tone-program.mjs) - Programs that play a tone of a known pitch and length through WASAPI, waveOut and DirectSound, for the sound delivery test
- [`fixtures/film-programs.mjs`](fixtures/film-programs.mjs) - Programs of either width that play a film made here through the filter graph and its video window, and stop at the first picture, paused in the middle and played out, each with the pixels it has
- [`fixtures/still-programs.mjs`](fixtures/still-programs.mjs) - Programs that show a few frames and leave the last standing, each with the pixels it has: Direct3D 8, OpenGL, Vulkan, a GDI window from a worker of the program's own and one over a device's picture, one that ends, a film
- [`fixtures/sound-delivery-run.mjs`](fixtures/sound-delivery-run.mjs) - One run of the sound delivery test in a worker of its own: the engine, the real audio worklet on its own clock, and what it played measured
- [`fixtures/managed-exe.mjs`](fixtures/managed-exe.mjs) - A managed (.NET) program image for the packages' tests
- [`fixtures/d3d9-program.mjs`](fixtures/d3d9-program.mjs) - A Direct3D 9 test program
- [`fixtures/d3d9-frames-program.mjs`](fixtures/d3d9-frames-program.mjs) - A Direct3D 9 program shaped like a game's frame: draws, a waited occlusion query and a present a frame, for measuring the graphics worker's transport (`node tools/fixtures/d3d9-frames-program.mjs OUT.exe [FRAMES] [DRAWS] [QUERIES] [immediate]`)
- [`fixtures/graphics-wait-program.mjs`](fixtures/graphics-wait-program.mjs) - A Direct3D 9 program that lends the graphics worker more than its stash holds, beside a thread of priority 15 that wakes every 20 ms, for what a stall of the worker holds up (`graphicsWaitProgram({ by: 'stores' | 'updates', rounds }) (imported by modules/core/src/graphics-wait.itest.js)`)
- [`fixtures/d3d9-beside-program.mjs`](fixtures/d3d9-beside-program.mjs) - A Direct3D 9 program that draws on a thread held to another executor while its first thread has the engine at the same device by UpdateTexture, for how often a setter leaves for the engine because of the device's lock (`besideProgram({ frames, draws }) (imported by modules/core/src/device-lock.itest.js)`)
- [`fixtures/direct3d-two-threads-program.mjs`](fixtures/direct3d-two-threads-program.mjs) - A Direct3D 9 or 10 program whose two threads, each held to an executor of its own, lock buffers and set states of one device at once, for what the race for the device's lock costs and whether it loses anything (`twoThreadsProgram({ rounds, version }) (imported by modules/core/src/device-lock.itest.js)`)
- [`fixtures/d3d9-scene-program.mjs`](fixtures/d3d9-scene-program.mjs) - A Direct3D 9 program shaped like a game's scene: draws by shader out of dynamic and managed buffers, textures with levels of detail, constants, a blend by a colour, a stencil, a scissor and an occlusion query, in a pass into a texture and one onto the screen, for what the graphics worker allocates a frame (`node tools/fixtures/d3d9-scene-program.mjs OUT.exe [FRAMES] [DRAWS] [RESERVE_MB]`)
- [`fixtures/d3d11-frames-program.mjs`](fixtures/d3d11-frames-program.mjs) - A Direct3D 11 program of either width shaped like a game's frame: draws that map and update constants, polled occlusion queries, the pipeline read back by the getters and a present a frame, for counting what each of its calls costs in crossings (`node tools/fixtures/d3d11-frames-program.mjs OUT.exe [FRAMES] [DRAWS] [QUERIES] [SAVES] [64]`)
- [`fixtures/d3d8-frames-program.mjs`](fixtures/d3d8-frames-program.mjs) - A Direct3D 8 program shaped like a game's frame: a dynamic vertex buffer filled, transforms, states, textures and draws from a buffer and from memory, then a present (`node tools/fixtures/d3d8-frames-program.mjs OUT.exe [FRAMES] [DRAWS]`)
- [`fixtures/gl-frames-program.mjs`](fixtures/gl-frames-program.mjs) - An OpenGL 1.x program shaped like a game's frame: a matrix, a colour, a texture, an immediate-mode triangle and a client-array draw a draw, then SwapBuffers (`node tools/fixtures/gl-frames-program.mjs OUT.exe [FRAMES] [DRAWS] [vsync]`)
- [`fixtures/gl-arb-program.mjs`](fixtures/gl-arb-program.mjs) - An OpenGL program shaped like the start of Doom 3: a context, one ARB vertex program loaded by glProgramStringARB from the guest's memory, then a clear and a swap every frame without end (`node tools/fixtures/gl-arb-program.mjs OUT.exe`)
- [`fixtures/heap-blocks-program.mjs`](fixtures/heap-blocks-program.mjs) - A program that gives a block of its heap back and takes one of another size, round and round, both calls the host's
- [`fixtures/heap-program.mjs`](fixtures/heap-program.mjs) - A program that lives in its heap: VirtualAlloc of a size, each stretch gone through many times, in order or scattered, its exit code the sum
- [`fixtures/file-programs.mjs`](fixtures/file-programs.mjs) - Programs over files and their views at either width, written as a list of calls, reads and writes, each leaving a journal of what it saw; a bundle that counts the bytes read of it
- [`fixtures/scan-program.mjs`](fixtures/scan-program.mjs) - A program that measures a text over and over: bytes through al and cl, a table look-up and a pointer in a short loop of several blocks, as a game's own code has them (`node tools/fixtures/scan-program.mjs OUT.exe [ROUNDS] [LENGTH]`)
- [`fixtures/spin-program.mjs`](fixtures/spin-program.mjs) - A program one of whose threads waits in its own loop with no call and stores at every turn, for a recorded run that cannot end a turn at a call (`node tools/fixtures/spin-program.mjs OUT.exe [ROUNDS] [still | copies | adds | drawsAdds | fills | moved]`)
- [`fixtures/threads-program.mjs`](fixtures/threads-program.mjs) - A program of worker threads calling the host while the main thread waits on them a millisecond at a time: a process waiting on and answering its other executors (`node tools/fixtures/threads-program.mjs OUT.exe [ROUNDS] [THREADS]`)
- [`fixtures/big-library.mjs`](fixtures/big-library.mjs) - A library of so many megabytes mapped and nothing on disk, as a big DLL's data is
- [`fixtures/d3d-made-draw.mjs`](fixtures/d3d-made-draw.mjs) - A draw of a buffer and a texture made for it, for the Direct3D 8 and 9 frame programs
- [`fixtures/gl-program.mjs`](fixtures/gl-program.mjs) - The pieces of an OpenGL test program
- [`fixtures/file-rounds-program.mjs`](fixtures/file-rounds-program.mjs) - A program that reads a file by 4 KB into its heap and writes each piece to another, for ever
- [`fixtures/load-rounds-program.mjs`](fixtures/load-rounds-program.mjs) - A game that loads: opens a file and reads it, asks for one that is not there, takes a heap block and gives it back, for ever
- [`fixtures/frame-calls-program.mjs`](fixtures/frame-calls-program.mjs) - A program that makes for ever the calls a game makes in a frame beside its drawing and its sound: waits, messages, clocks, timers, text
- [`fixtures/input-program.mjs`](fixtures/input-program.mjs) - A program that reads a buffered DirectInput keyboard and mouse and the clocks for ever, as a game does each frame
- [`fixtures/load-program.mjs`](fixtures/load-program.mjs) - A program that loads as a game does, a megabyte a step, and ends: files read by pieces and by views, unpacked, new code run hot, textures uploaded
- [`fixtures/gl-glsl-program.mjs`](fixtures/gl-glsl-program.mjs) - An OpenGL 2.0 GLSL test program (also triangle.mjs --glsl)
- [`fixtures/launched.mjs`](fixtures/launched.mjs) - A test's program started by a launcher, in a worker of its own
- [`fixtures/spawn-program.mjs`](fixtures/spawn-program.mjs) - A parent-process test program
- [`fixtures/count-sleeps.mjs`](fixtures/count-sleeps.mjs) - How often each thread of a node run slept on its event loop, counted from ahead of its first module
- [`fixtures/count-views.mjs`](fixtures/count-views.mjs) - Each view over shared memory a thread of a node run makes or keeps, by who made it, imported ahead of the engine
- [`fixtures/fake-graphics-worker.mjs`](fixtures/fake-graphics-worker.mjs) - A graphics worker over the fake GPU, for tests
- [`fixtures/cpu-time.mjs`](fixtures/cpu-time.mjs) - A thread's processor time, for tests that bound a cost

### `docs/`

- [`docs/site.mjs`](docs/site.mjs) - Build the documentation site from docs/ (npm run docs); check.mjs fails a link that leads nowhere (`npm run docs`)
