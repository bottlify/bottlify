# Running a program: the reference

The flags and the reports of the tools that start a program, in a browser or in Node. Every
tool by the question it answers is in [the catalog](../README.md).


Everything a title needs before it draws (its files, its threads, its
registry) can be answered in Node. The moment it asks for a device, only a
browser can answer, and so only a browser can say what the title does next.
The scripts here put the engine in front of a real browser with a real
GPU, drive it, and ask what happened.

Nothing here is a unit test and nothing here is imported by a package. The
scenarios serve [`modules/core`](../../modules/core) and the translator beside it ([`modules/cork`](../../modules/cork))
from source, with no build step, and the engine is cork: there is nothing to
fetch first. The one prebuilt file a page reads is the optional video decoder,
`modules/core/vendor/prebuilt/video-decoder.wasm` (`npm run fetch:video-decoder`);
without it a title's films do not play. The title scenarios need a bundle under
`bundles/<id>/` (`bundle.btl` + `manifest.json`), which is not in the
repository; without one they say so and stop. A bundle mounts at `C:\App` in
the guest, its files directly in that directory.

> **`oneRun: false` is the slow road: a small bottle.** Its memory has no one run, every
> access of 32-bit code reads the frame table, and a program that does little else ran 1.45 times
> slower (24.12.2026, node and Chromium alike). The report's cork section says which road a run was
> on and the size from which a bottle has the fast one (`flatBytesOf` in core's app.js); never set
> a figure from one road beside one from the other.

## [`game.mjs`](game.mjs): a title, a run, a report

```
node tools/run/game.mjs <bundle-id> [--wait 900] [--turns 200000] [--calls 40]
    [--log FILE [--log-lines N]] [--profile [QUANTUM]] [--watch-writes ADDRESS:LENGTH]...
    [--dump-draws] [--max-draws N] [--skip-texture tN] [--probe tN]
    [--pointer x,y[,down]] [--click x,y[,after]] [--key Code[,after[,frames]]] [--turn dx,dy,after,frames] [--screen WxH]
    [--run-seconds N] [--command-line STRING] [--args STRING] [--windows NAME] [--gpu PROFILE] [--file HOST=GUEST] [--save-files] [--session opfs]
    [--profile-calls] [--watch-buffers] [--no-video] [--no-fog] [--no-mips] [--trace]
    [--worker] [--coi] [--keep-pipelines] [--no-pipelines]
    [--user-data-dir DIR] [--port N] [--store local] [--quota MB] [--prefetch] [--export-translations FILE]
```

The bundle is `bundles/<bundle-id>/` of this checkout, or of the folder `BOTTLIFY_BUNDLES`
names: a worktree without bundles of its own runs the main checkout's (`frames.mjs` reads it
too).

| flag | default | what it does |
|---|---|---|
| `--wait SECONDS` | 900 | how long to wait for the page's result, from the start: the run, then the report, whose read-back of the last frame waits for the device to finish every frame queued before it: a few frames with the graphics layer's bound; without it, on a software adapter, far longer than the run (see *A page that does not answer*). Bound the run itself with `--run-seconds` or a scene that ends |
| `--turns N` | 200000 | scheduler turns before the run gives up |
| `--calls N` | 40 | how many of the last host calls the report prints |
| `--log-match REGEX` | off | keep only the host calls whose formatted line matches, so a question about one family of calls (`"EnumDisplay|CreateDevice"`) is answered across the whole run instead of the last N lines of the frame loop |
| `--journal CAT=LEVEL,...` | off | journal categories on from the first instruction, each at its level (`input.message=trace,input.activate=trace`), their records written to `game-<stamp>-journal.txt`: `input.message` is every message a window procedure receives, `input.activate` each activation user32 decides -- what a program was told, where its calls say only what it asked. `kernel.slice=debug` is every slice that held the engine's thread 5 ms or more, for `tools/read/long-frames.mjs`. The journal's ring lies in the bottle's memory, a 32nd of `--memory`: with more records than it holds, the last are written |
| `--log FILE` | off | every host call, drained in chunks, to a file. The ring in a report holds the end of a run, and what a program decided it decided long before that |
| `--control PORT` | off | the run takes orders over HTTP on 127.0.0.1:PORT while it goes on: `/shot` (the frame presented last, as a PNG; answers its path), `/frames?count=N` (the next N presents, every one, read back as each is presented and written as PNGs into a folder of their own as they come, named by frame index and present count; answers the folder: a defect that lasts a few frames is caught whole, where shots seconds apart fall between its frames; with `--graphics-worker` these are the frames the worker hands the page, which it replaces while the page is behind), `/click?x=&y=&hold=MS&settle=MS` (the move is let settle 300 ms before the button: a game that reads the pointer a frame late clicks where it was), `/move?x=&y=` (the motion from the last position goes with it, as from a mouse: a program reading DirectInput's mouse sees it move), `/key?code=Enter&hold=MS`, `/eval?js=EXPR` (in the page, `window.__bottlify__`; `window.__bottlify__.debug('pick', 512, 384)` reaches any of the switches below by name, `debug('figures', 'sharedTime,runCache')` the layers' figures as JSON ([which to ask for](../live/DIAGNOSING.md#the-figures-by-name)), `dumpFrames(n)` then `lastDumped()` a frame dump; `readFile('C:\\WINDOWS\\setup.log', 4000)` the last characters of a text file of the volume as it stands, UTF-16 by its mark or a byte a character - a setup's or a tool's own log, read while it goes on; the graphics ones need `--graphics-worker`), `/draws?seconds=10` (how much of each frame's drawing says again what the draw before it or the frame before said, and its writes to buffers by their labels, by the browser's own calls, `lib/draw-repeats.mjs`: the counting costs time, so no rate of those seconds is a measurement), `/stop` (the run ends now and the report follows). A screen is walked by looking at it rather than by guessing when it comes; give a long `--run-seconds` and end it with `/stop` |
| `--log-lines N` | 400000 | how many of those to keep; the default holds the head of the run, where a program makes its decisions, and something that only happens once a title is up needs more |
| `--profile [N]` | off; quantum 2000 when on | samples the guest's instruction pointer at turn boundaries. A sample lands at a turn boundary, so the quantum is the resolution: lowering it is what makes a sample a measurement rather than a rumour |
| `--dump-draws` | off | every draw of the last frame with the state it ran under. Off unless asked for: it transforms every vertex a second time on the processor |
| `--dump-every N` | off | the same account for every N-th presented frame, the last 120 of them, written as `game-<stamp>-dumps.txt` (`== frame <n>` before each); each frame's first 48 draws end with `gpu=same` or `gpu=differs(...)`, comparing what the GPU held with what the program wrote. For a picture wrong in one frame of a few, which the last frame alone misses. The launcher takes `?dumpEvery=N` the same way |
| `--max-draws N` | -1 (all) | draws per frame, for bisecting which one painted a region |
| `--skip-texture tN` | off | a texture id from a draws dump; every draw sampling it is dropped, so two runs differ by that draw and nothing else |
| `--probe tN` | off | with `--dump-draws`: copy the colour target out right after each dumped draw that samples this texture, and put a few of its pixels on the draw's line. What a draw painted is otherwise only knowable from the finished frame, where every later draw has had its say |
| `--pointer x,y[,down]` | off | hold the pointer at a position in the program's own pixels, optionally with the button down |
| `--move-at x,y,ms` | off | the pointer moved at a wall-clock moment and left there (with `--pointer`, held there from then on): a program that finds the control under the cursor once a frame -- Source's VGUI -- sees it over a button before a click lands, as a person's mouse is. A click whose move comes in the same frame lands on nothing. Repeatable |
| `--click-at x,y,ms`, `--key-at Code,ms` | off | a click, or a key tap, at a wall-clock moment: `ms` after the run starts, held 120 ms. For a screen that waits without presenting (a dialog box, a film waiting on its first click), where a click counted in presented frames is never sent, because the frame it waits for never comes. Repeatable |
| `--route` | off | the title's saved route: `bundles/<id>/route.json`, `{ "reaches": "what screen it ends on", "args": ["--click", "512,400,20s", ...] }`, its `args` put behind the ones given, so a flag given by hand wins. A route takes a title through its launcher and menus to where it plays, so every run starts where the last one got to |
| `--press LABEL\|LABEL...` | off | for an installer: whenever the windows on the screen change and have had `--press-settle MS` (1500) to paint, the first of the labels an enabled button on the screen carries is clicked at its centre (a label matches without its `&`, in any case; a check box or radio button is clicked once). A wizard's pages come when its work is done, which no frame count or moment foretells; pair it with `--watch S` for the desktop it paints |
| `--click x,y[,after]` | off | a click in the program's own pixels after that many presented frames (30 by default): pressed on one frame, released on the next, with the motion that brings a pointer there from where the last click left it, for a program that reads the mouse as relative motion. Repeatable, for a path through several screens |
| `--screen WxH` | 1024x768 | the display the program is told it has; the default is the launcher's. A program centres its windows on it, so another size is a different picture and different click points |
| `--run-seconds N` | off | how long the engine itself runs before it stops and reports. A title that reaches its loop runs out the turns hours later; this ends the run while the page can still be asked |
| `--snap-frame N` | off | the frame presented N frames after the last stall of 1.5 s or more, written as `game-<stamp>-snap.png` and taken again after any later stall; with `--snap-count C --snap-every K`, C frames K apart from it, each also as `-snap-<frame>.png`; a series tells a scene that changes by itself from one drawn wrong |
| `--digest-texels` | off | every OpenGL upload digested as the program hands it over and as the graphics worker reads it, and the uploads that differ named in the report. It looks at every byte on the thread the upload holds, a millisecond a megabyte: not for a run whose speed is measured |
| `--keep-images N,M` | off | the texels of those uncompressed OpenGL uploads (indices as the report's `imageDigests` count them) written as `game-<stamp>-image-<N>.png`, to see how two runs' images differ once their digests say they do |
| `--keep-pipelines` | off | write `pipelines` beside the bottle as the run ends: what it asked for and what the list there had before, for `graphics.pipelines` of a first run (with `--coi --worker --graphics-worker`). A list that lies there is always given to the run |
| `--no-pipelines` | off | give the run no list though one lies beside the bottle, for a first run as it is without |
| `--no-hooks` | off | leave the bundle's `hooks.json`/`hooks.mjs` unbound, so two runs differ by the hooks and nothing else |
| `--snap-from-start` | off | count `--snap-frame` from the first presented frame instead of the last stall: a program whose clock steps once per frame is then caught at the same moment in two runs whose stalls differ |
| `--stalls` | off | two lines each time a game's frames stop for 300 ms, on the console and in the journal: each thread, asleep on which word of what and since when, with `which moved from A to B, unheard` where a wake was lost, or awake since when, and what lies unread in the rings; then who woke first and after how long, and what the program did in the stop: its instructions, those interpreted, its host calls, the milliseconds of its busiest executor in translated code, in slices interpreted for a tenth or more and in host calls, and the region it was in most with its nanoseconds an instruction beside the rest's (several times slower is code the engine has not compiled). The thread that holds the others up is the one awake for as long as the stop. In any browser: `sleeps: true` in the options of a page's run is the same |
| `--steady-frames N` | off | the log's frame averages (frame, guest, host, over its last 240 frames) taken once N frames came after the last stall of 1.5 s or more, printed as `steady`. For a program that advances one step a frame and is given no input those are the same frames of play in every run, so the guest milliseconds of two builds compare; a load draws a few hundred frames of its own before the map, so N is taken past them |
| `--series N` | off | a row every N presents: the log's frame, host and guest milliseconds averaged over those frames, and the draws the backend encoded, the host calls the bridge dispatched and the bytes uploaded, per frame (so per draw too), and the guest instructions retired on every executor (`M instr`). Below the table, the last window's frame by thread (M instructions each) and its host calls by function (calls and host ms a frame), where the report's table since the start is mostly a level's load. Printed as `frame series` and written as `game-<stamp>-series.json`. How a frame's cost moves with what it draws shows here and nowhere in a run's totals; each row reads every layer's diagnostics once, so a window of fewer than about thirty presents measures that as well |
| `--cpu-profile N` | off | with `--worker`: the browser's own sampling profiler on the engine's workers for N seconds from the start (or until the run ends). The report gets self time by file and by function (a translated region is a function named by its address, `r004ea329`; the interpreter, the runtime and the layers are their own functions), each thread's first line says how much of its time was WORK, waiting in a spin and asleep, by who asked for the wait, and idle (a spin shows as busy in every system monitor), and the raw `.cpuprofile` lands beside the report for the browser's Performance panel. This is how "translated code is slow" is told apart from "the interpreter is slow" or "the runtime is". Translated regions are also folded by the module and offset they translate (`fmodex.dll+0x29214`), which a time profile across every executor gives where `--profile` (instructions of e0's turns, credited to where each turn ended) cannot |
| `--profile-calls` | off | every host call timed as a phase of its own, so the phase table says which API a frame's host time went to rather than only that it went to the crossing |
| `--watch-buffers` | off | every ArrayBuffer, SharedArrayBuffer and wasm memory of 1 MiB or more each thread of the run made (engine, process workers, graphics worker), with its owner and size, listed at the end (`AppOptions.watchBuffers`); an unnamed one with the frame that made it, and what the platform made for each thread (bodies read whole, stream chunks) with the most held at once |
| `--stands S` | off | with `--worker`, for a run that hangs (10 is a good S): after S seconds with no frame each thread of the page is stopped for a moment, twice, and the report says at its top where it stands (three times a run at most; 0, never): `ASLEEP` on which word of which address, what it holds, with what deadline and who asked for the wait; `MOVED, AND THE THREAD NOT WOKEN`, a lost ring; `runs, in $r00401000`, a program's own loop by its address; and what the engine says each thread of the program waits for. It works when the engine's own thread is what stands. A thread in its event loop is only said to be there: which message or `waitAsync` it waits for is not told, nor who is to ring a word. A long load is told too. A look stops the page's threads for some milliseconds and says for how many, each by its own clock; they are taken off the frames, but the engine's own longest turns and holds have them still: no run that measures is made with it |
| `--cpu-profile-from S` | 0 | with `--cpu-profile`: the window starts S seconds into the run instead of at the start, so a scene is profiled without the load in front of it |
| `--heap-profile [old]` | off | with `--cpu-profile`: the same workers' allocations sampled over the same window, garbage included (`old`: only what lived long enough to be promoted, the garbage a full collection is run for), as `game-<stamp>-heap-<n>.heapprofile` (the browser's Memory panel opens it) and the top allocating sites in the report; and every worker's heap read once a second for the whole run, `game-<stamp>-heap-usage.json` (`usedSize`, `totalSize`, and `backingStorageSize`, the array buffers outside the heap). A long collection pause is paid for by what was thrown away, which is what this shows |
| `--heap-only` | off | with `--heap-profile`: the CPU profiler stays off, and the garbage is what a warm run makes. Starting it throws V8's compiled code away, and in a window after it the engine's functions make an object of every fraction they pass, tens of KB a frame a player never has |
| `--as-shipped` | off | the sources run without the diagnostic instruments a shipped bundle leaves out, and without the translator's timings: what a run makes or costs is then a player's. Of the 311 MB of boxed numbers on Doom 3's engine thread in 125 s, 110 were the instruments'. What the report reads from them is absent or zero |
| `--profile-load` | off | with `--cpu-profile`, its most: the window ends as the load does, ten seconds of play after its end, which tell it. The report's last line says whether the whole run ends the load there too: where it does not, the profile is not the load's |
| `--copies` | off | every copy of shared memory (the guest's, the run's) into a buffer of our own, and back, counted by the line that made it in every worker and the page (`tools/lib/copy-probe.mjs`); the report lists each worker's largest sites |
| `--modules S[,S...]` | off | at each of these seconds the wasm modules and instances every thread holds and the bytes of wasm they were compiled from, then the same once each thread collected (`tools/lib/wasm-modules.mjs`): the difference was let go of and not collected. In all, too, one that several threads hold counted once, and the private memory of the page's process at both moments. The look collects, so what the run does after it is not its own. With it `/modules` of `--control` looks when asked. Machine code is not told: Chrome gives it of no thread |
| `--allocations` | off | `--copies` and every buffer the workers and the page make besides - an ArrayBuffer or typed array of its own memory, a slice, `from`/`of`, a text encoded, a body read whole - as `made <how>` by site, bytes and count: what is made instead of read where it lies |
| `--heap-walk [S]` | off | `--allocations`, and S seconds into the run (at its end without S) every ArrayBuffer each worker still holds, counted by size and the line that made it, a collection first (`tools/lib/copy-probe.mjs`) |
| `--native-heap S` | off | the page's renderer sampled from its load (`Memory.startSampling`: malloc and PartitionAlloc of the page, its workers and V8's compilers) and, S seconds into the run, what is still live by the native code that holds it, as `game-<stamp>-native-heap.json` and the top lines in the report (`tools/lib/native-heap.mjs`; read again with `tools/read/native-heap.mjs`). Chrome's frames have no names on macOS: run it in the Electron build of `tools/run/electron-sym.mjs` (`CDP_TEST_CHROME=tools/lib/electron-sym/chromium-sym.mjs`), whose symbols are public. On Linux it wants a display (`xvfb-run`), and with no GPU `--chrome-flag --use-webgpu-adapter=swiftshader --chrome-flag --enable-features=Vulkan --chrome-flag --use-vulkan=swiftshader`; what V8 keeps for wasm's trap handler is not in its profile there |
| `--gpu-trace FROM,TO` | off | from this second of the run to that, what the browser's GPU process did, by Dawn's own names: its main thread, through which every WebGPU call goes in turn, its other threads, and the main thread's five longest tasks with what lay in each. For a `writeBuffer` that does not come back. The trace beside the report, for `chrome://tracing`. It slows the GPU process: no speed is measured in the same run |
| `--tab S` | off | at that second the page's whole process in one table that adds up to its footprint: the bottle by who has room in it (the program's pages, the cache by name for the program's side and the drawing side), the heaps of the engine's thread and the graphics worker by section of the source, buffers, translated wasm, the allocators; what has no name is the last line, `UNNAMED IN ALL`. Beside it the GPU's process and what we made there by holder. Needs `--worker --graphics-worker`. The run stands still for some seconds as it is taken, up to a minute in a large game: no speed is measured in the same run. On Linux and macOS the bottle and the compiled wasm are measured in the process's map; on Windows the bottle is the count of its pages touched, and the wasm is in the last line. The page loads the source unbundled: its text is about twice the shipped build's |
| `--heap-snapshot S[,S...]` | off | at each of these seconds into the run, the engine worker's heap as a snapshot, collected first, as `game-<stamp>-engine-<S>s.heapsnapshot`: what its live heap is and what holds it, read with `tools/read/heap-held.mjs` (by kind, by dominator, and `--diff` between two snapshots minutes apart for what grows). The worker stops while it is taken (seconds); keep it apart from `--memory-dump` |
| `--roots FILE` | none | A PEM bundle (`/etc/ssl/certs/ca-certificates.crt`) added to the machine's trusted roots: the ROOT store a program doing its own TLS has crypt32 judge a server's chain against |
| `--win32-config JSON` | none | createApp's `win32` for the run, e.g. `{"handleWords":false}`: events, mutexes, semaphores and their waits answered by the host instead of the guest's handle words, a run that differs from an ordinary one by that path alone |
| `--steam FILE` | none | a signed-in Steam account, as `node bottlify-ui/gamehub/tools/steam-account.mjs --session <session> --out FILE` writes it (its Steam ID, name and owned app ids): the run has the engine's Steam client running for it, the app being the manifest's `steam.appId` -- what a game that needs Steam running (SteamAPI_Init) starts with |
| `--cpu-config JSON` | none | createApp's `cpu` for the run, e.g. `{"cores":1}` |
| `--watch-writes ADDRESS:LENGTH` | off | record writes overlapping a guest byte range, e.g. `--watch-writes 0xc20f84:12`. Repeat for more ranges. See [Finding a writer](#finding-a-writer) |
| `--cork-config JSON` | `{"timings":true}` | the translator's own settings for the run, e.g. `{"countTransfers":true}` or `{"relinkAfter":0}`; the harness turns the translator's `timings` on (its milliseconds and `stalls`), which a shipped build leaves off, and `{"timings":false}` runs as it does; `{"traceStore":true}` writes every store key put and missed to `game-<stamp>-store.json` beside the report, for comparing a cold run's keys with a warm run's; `{"blockProfile":true}` counts every translated block's executions (with `"blockProfileFrom":S` only from S seconds on, so a profile holds the game and not its load) (no store is kept that run), prints the twenty hottest as `hottest blocks` and how calls, returns, transfers and `rdtsc`s went as `mechanisms` (cork's `Mechanism`) what the hot code is made of as `forms` (each instruction form's executions and wasm bytes) and what the regions formed first were formed with as `formed with` (their blocks by how the region came - a hot entry or a batched callee - and how forming reached each, those the interpreters had not jumped to when formed, and which ran by the end), and writes all of them to `game-<stamp>-blocks.json`, which `node tools/translator/cork-mix.mjs <that file> [--top N]` turns into the dynamic instruction mix (a DLL's blocks too, placed with `--image name.dll@base`, or `--file path@base` for an image on disk, such as a runtime a setup installed into the bottle) by operation and operand form with the wasm operations cork emits for each form, ranked by weighted cost, and `node tools/translator/cork-asm.mjs --image name.dll@base --entry A,B --blocks <that file>` into the machine instructions an executed guest instruction costs: the regions emitted again, compiled by a node's V8 (`--runner` another node, e.g. an arm64 one under qemu), each block's code found by a mark and weighed by its executions A name this tree's translator does not have, or a value it does not take, stops the tool, and so with the other `--*-config`. `Infinity` may be written as it is |
| `--js-flags FLAGS` | none | V8 flags for the browser (`--no-liftoff`), for a question about the wasm tiers |
| `--mode NAME` | none | a run mode by name, the player's own ([`../play/modes.js`](play/modes.js)): its cores and translator settings, under any `--executors` or `--cork-config` given |
| `--executors N` | the mode's | executors of the program's process (`createApp`'s `cpu.cores`): past one, threads ready together run at once |
| `--quantum N` | the engine's | guest instructions a thread runs before another has its turn, with `--profile` or without (over its quantum). On `--executors 1 --cork-config '{"clock":"virtual"}'` each N is another run that repeats: [`quantum-sweep.mjs`](quantum-sweep.mjs) goes over a list of them |
| `--placement spread\|concentrate` | the engine's | where ready threads run past one executor (`cpu.placement`, a debugging switch) |
| `--concurrency N` | the engine's | processes at once, each child in a worker of its own |
| `--opened-by REGEX` | off | the program's own line of output that says it began to play, where its files do not tell. Without it the report goes by general signs: files no longer opened, and a frame each second for ten seconds. It says the second (`THE PROGRAM BEGAN TO PLAY at 64 s`), the frames a second before it, which are of a loading screen and no speed, and after; how evenly the frames came is told of those after alone. Where the load is not told from the play it says so and gives no average. A load is judged by that second, a game by its frames after it: `frames in 100 s` once called a tree half as fast that was the faster in both |
| `--memory MB` | 2048 | the machine's memory as the launcher's setting gives it, so a run meets a player's address space |
| `--machine-memory MB` | 0 | every process of the run together (`machineMemory`); 0 bounds each process by `--memory` alone |
| `--watch-left` | off | the rooms of the run's cache and the pages of its memory filled with a pattern as they are given back and looked at as they are taken again: a write between is printed as it is found, and in the report, with whose the room was (`watchLeft`) |
| `--fault-report JSON` | off | a fault of the program's told with who holds the memory it is over: the registers and the stack, every pointer to what they lead to in all of the program's memory, each thread's place (`tools/lib/fault-report.mjs`). `{"faults":true,"standsIn":"game.exe"}` tells the first four and stands at one in that module's code; `"value":"rax","array":"r12"` names the register with the bad pointer and the one with the length of the managed array that held it; `"probes"` stop the program at an address where a value is out of its bounds. It holds the program's memory: not for a public place |
| `--cache-hot JSON` | `{"blocks":32}` | MiB of a space of the run's cache in memory at most, by its name (`cache.hotMost`): `{"blocks":16,"texels":8,"translations":8}`; the player's is `cacheHot=` in its address |
| `--disc FILE` | none | a disc image mounted as D: for the run, as the disc a program was installed from stays in the drive |
| `--type text,after` | off | text typed into whatever has the focus, a character a presented frame from `after`, each a key press with its character. Repeatable |
| `--paste text,after` | off | text put on the clipboard and pasted with Control-V at `after`. Repeatable |
| `--shots-every S` | off | a screenshot every S seconds of the run, beside the report |
| `--dump-at S` | off | S seconds in, the next frame written down draw by draw (`dumpFrames(1)`) |
| `--log-times` | off | each line of `--log` led by the page's clock in ms: where a run stood still is the gap between two lines |
| `--journal-calls` | off | the call areas a person's report is taken with, traced from the first instruction |
| `--steam-session FILE` | none | a signed-in session (`-`: stdin) the app's ownership ticket is asked for with, for this run only; needs the launcher's checkout beside this one (`bottlify-ui/gamehub/tools`) |
| `--steam-ticket APP=FILE` | none | an ownership ticket already in a file, for a run with no session. Repeatable |
| env `CDP_TEST_CHROME_LOG` | off | A file the browser's own log goes to (`--enable-logging=stderr`): its renderer's and GPU process's messages, the one trace a crash of the page leaves |
| env `CDP_TEST_MEMORY_MB` | 8192 | One memory ceiling for all the browser's processes together (Windows job object, `job-limit.ps1`); past it the browser dies, not the machine. `0` turns it off |
| `--no-video` | video on | assemble the engine without a decoder, so a run is not measured through a cinematic |
| `--no-fog`, `--no-mips` | on | render as if fog, or mipmaps, were off, so a run differs from an ordinary one by that and nothing else |
| `--key Code[,after[,frames]]` | off | a key in `KeyboardEvent.code` names (`Enter`, `Escape`, `KeyA`) pressed after that many presented frames and released `frames` later (default 1); a held `KeyW` walks. Repeatable |
| `--turn dx,dy,after,frames` | off | relative mouse motion of dx,dy on every presented frame from `after` for `frames` frames, which is how a first-person view is turned. Repeatable |
| `after` as `12s` | frames | any `after` above may be a time since the first presented frame instead of a frame count (`--click 520,400,12s`); a route timed in seconds survives a change in the frame rate, since the program's screens arrive on the clock |
| `--command-line STRING` | the bundle's manifest | what the program believes it was started with, image path first: `'"C:\App\Game.exe" +set r_mode 3'`. The manifest's `commandLine` is the default, so a title's usual arguments need not be repeated |
| `--args STRING` | the manifest's `commandLine` | the arguments alone, as the launcher takes them: the quoted image path is put in front, `--args 'map fort'` |
| `--windows NAME` | the bundle's manifest, else `winxp` | the Windows the title runs under ([`docs/core/api.md`](../../docs/core/api.md)'s `windows`): `win2000`, `winxp`, `win7` or `win10`. The manifest's `windows` is the default; any other name is refused before the browser starts. [`frames.mjs`](frames.mjs) takes it too |
| `--gpu PROFILE` | the bundle's manifest (`gpuProfile`), else the engine's default for `--graphics-api` | the card the adapter is shown as: `sm1` (GeForce4 Ti), `sm2` (Radeon 9800 Pro), `sm3` (GeForce 7800 GTX), `sm4` (GeForce 8800 GTX), `sm5` (GeForce GTX 480) or `host`. A title picks its render path and the settings it offers from the card it knows. Any other name is refused before the browser starts |
| `--file HOST=GUEST` | none | a file put on the volume before the program's first instruction, from a host path to a guest one (`dbg/bench.demo=C:\App\base\demos\bench.demo`): what one run wrote, handed to the next. Repeatable |
| `--save-files` | text | keep every file the program wrote as the bytes it wrote, whole, beside the report. Without it a file is saved as text and capped at a megabyte, which reads a log and ruins anything binary |
| `--session opfs` | off | the run saves its session into the profile's origin file system as a launcher does (`storage: 'opfs'`): what every save writes can be watched there |
| `--output FILE` | none | what the program printed, as it printed it - each write whole, the streams together, the first 20000 writes - for a reader that parses it (`wine-tests.mjs --browser`); the report has it a write a line, trimmed |
| `--graphics-api CHOICE` | none | the graphics a bottle chooses in the launcher, `createApp`'s `graphicsApi`: `directx7`, `directx8`, `directx9`, `directx10`, `directx11` or `opengl`. It decides which system libraries the machine has and which DirectX release it reports |
| `--graphics-config JSON` | none | fields of the graphics layer's configuration ([`docs/core/configuration.md`](../../docs/core/configuration.md), graphics) merged into `createApp`'s `graphics` option: `--graphics-config '{"compressedTextures":false}'` decodes DXT textures for one run |
| `--audio-config JSON` | none | fields of the audio layer's configuration merged into `createApp`'s `audio` option: `--audio-config '{"mp3":false}'` runs the program's own MP3 decoder instead of the hosted one, an A/B of the two |
| `--capture-audio FROM:TO` | off | what the sound device mixed from FROM to TO seconds of the run, written as `game-<stamp>-audio.wav` (16-bit stereo at the device rate). With `--worker --coi` the device runs on the page, off the engine's thread, as a launcher's worklet does, so a program the engine cannot keep fed is heard, and counted in the audio layer's `staleBytes`, as in the launcher |
| `--entry PATH` | the manifest's | another program of the bundle to start, with `--command-line` for its arguments: `--entry tool.exe --command-line '"C:\App\tool.exe" -x'` |
| `--trace` | off | peek every pointer argument of every host call for a string. Off by default: a title's draws pay for it and a measurement run should not without asking |
| `--hook SPEC` | none | a watch in front of a routine inside one of the program's own modules, `module:offset:label:argBytes:len,len[:what+what]` as the launcher's `?hook=` takes it, the offset in hex with `0x` (instruction lengths from a disassembly; no relative branch among them). Each call goes to `--log`, and its answer as `label -> result ...` with what `what` named: a stack slot or `ecx`/`edx` read as a C string, `ecx*104` as that many bytes of the object, `[ecx.88]*64` as the bytes of the object a field points at, `@hex` for an absolute address. With `--log`, the report includes a `[hook-log]` row per placed label. It counts calls and answers across the run, including lines excluded by `--log-match` (`filtered`) or dropped at the line limit (`omitted`). A library the program imports is watched as well as one it loads later. Repeatable |
| `--watch-import LIB[#ord+ord]` | none | every import from that library (`binkw32.dll`, or only those ordinals) goes to `--log` with its arguments and, as `name -> result`, its answer: what a program does with a library of its own that the engine does not implement; C++ exports (`?init@System@FMOD@@...`) are followed too, with eight dwords of arguments. Repeatable |
| `--record N` | 0 | the bridge's last N events (each host call that parked and finished, each call into the guest, each callback that returned), written as `game-<stamp>-bridge.jsonl`: how a thread's stack got to where a failure found it |
| `--peek address:length` | none | guest memory as the run left it, printed as hex bytes in the report: a flag, a counter or a table a program decides on without calling anything (a middleware's timer slots, a driver's state), which no call log shows. Repeatable |
| `--headed` | headless | a browser window on the machine's own GPU, as the launcher has it: a headless browser's adapter is not the one a person plays on, so a question about speed or about what the screen shows is asked headed |
| `--worker` | page thread | run the engine in a worker with the page's canvas transferred to it, which is how the launcher runs it |
| `--rust-graphics` | off | The shaders of Direct3D 10 and 11 in Rust too: `graphics.rust` of [the configuration](../../docs/core/configuration.md#graphics) set to `true`. Use `--worker --graphics-worker --coi` and no `--fake-gpu`; a build (`--as-shipped`) takes it too. Direct3D 7 to 9 and OpenGL are in Rust without it. |
| `--rust-gl-direct` | off | Experimental Rust/WASM OpenGL on the engine worker with direct Cellar access. Use `--worker --coi --memory 512 --graphics-config '{"compressedTextures":true}'`. Headed interactive runs have no default deadline. |
| `--rust-gl-yield-ms N` | unchanged (4 ms) | With `--rust-gl-direct`, set the game worker's periodic event-loop interval on the test server only. For Safari try `--executors 1 --rust-gl-yield-ms 12`. Check input latency and memory as well as FPS. |
| `--rust-gl-compact` | off | With `--rust-gl-page`, bundle and minify the engine worker with esbuild at launch and set the bundle block cache target to 8 MiB. Restart the server to pick up source changes. Check FPS and peak memory together. |
| `--rust-gl-page` | off | With `--rust-gl-direct`, print a loopback URL. The server opens no window. The page presents every frame, including in headless Chrome. No CDP reports. See [the launch command with Doom FPS](../../modules/core/src/layers/graphics/opengl-core/live/README.md). |
| `--rust-d3d9` | off | What `--rust-d3d9-page` needs, checked: `--worker --graphics-worker --coi` and a real GPU. Direct3D 9 is in Rust without it. |
| `--rust-d3d9-page` | off | With `--rust-d3d9`, print a loopback URL and open no window. |
| `--rust-d3d9-bytecode` | off | The JavaScript Direct3D 9 with its shaders' instructions read by the Rust reader. |
| `--graphics-worker` | engine thread | Direct3D and OpenGL drawn in a graphics worker, as the player draws them; a speed run goes with `--worker --graphics-worker --coi`, the launcher's configuration (without `--coi` the guest's RAM is not shared: the clocks are written into it through the checked path every turn, and Direct3D buffers are copied to the worker rather than lent). The worker has the page's canvas and shows there, as in the player: the engine's thread has no GPU device, and of the pictures only what is asked for (`/shot`, `/frames`, the last one) is read back. The report says which way the frames took (`frames presented: N, shown ...`). **Until 2026-12-24 every frame was sent back to the engine's thread and copied there, which no player's run does: times, memory and `--clicks`-like counts of presents from before are not comparable with those after.** `--graphics-worker bitmap` is that way still, for a pair with an old number, and `--snap-frame` takes it; with `--use-webgpu-adapter=swiftshader` frames come back as bytes (`pixels`), unless `canvas` is named and the browser has `--use-vulkan=swiftshader --use-angle=swiftshader` (a headless shell also `--disable-vulkan-surface`) |
| `--fake-gpu` | off | a GPU that takes every call and draws nothing, the devices played in a graphics worker over it: a run that measures the engine alone. A software adapter (SwiftShader, where the machine has no GPU) takes the same cores as the engine and holds it waiting for frames, which is not what a person's GPU does; nothing is drawn, so nothing about the picture can be asked of such a run |
| `--fake-pipeline-ms N` | 0 | with `--fake-gpu`: each pipeline takes N ms to build, as a GPU compiling its shaders does, so frames wait in the graphics worker behind their pipelines while the next ones are recorded |
| `--graphics-capture FILE` | off | everything the graphics worker is sent, from its start, written to FILE (gzip) as it is sent. The frames to measure are marked while it runs with `captureFrames(n)` (below), and the capture ends n presents after the mark. The program's memory the calls read is in it, each range once. The program sees only time by it: what a call is lent is read at once, so a store there waits where it would have been given a copy to write past, and the graphics worker waits for each 4 MB to be written down. **The file holds the program's own data** (textures, models, text): it stays on the machine that made it, never in the repository, a card or a message. `tools/read/graphics-replay.mjs` plays it again in node (below) |
| `--capture-limit MB` | 4096 | with `--graphics-capture`: the most it may be before compression. At the limit it stops, whole up to there, and the report says so; a replay holds the memory it keeps |
| `--stretch FILE` | off | a stretch of a program's run, of either width, written to FILE, and the run ended: the guest's memory and registers where it begins, then what the host did at each crossing. `tools/translator/stretch-play.mjs` checks it and runs the program's own code again from it, with nothing of the engine around it; `pe-count.mjs --stretch` and `translator-bench.mjs --stretch` count what that code costs. It puts the run on the guest's own clock (`clock: 'virtual'`) and one executor. The report's first lines say what was written, or `not measured` and why |
| `--stretch-after S` | 90 | with `--stretch`: how many seconds into the run it begins |
| `--stretch-millions N` | 1000 | with `--stretch`: its length in million guest instructions |
| `--stretch-proof N` | 0 | with `--stretch`: at every Nth trap a sum of the guest's memory, stacks left out, goes into the record, which the player holds its own memory to: a store of the engine's the record lacks is found there. Dear: every page is read each time |
| `--coi` | off | serve with the cross-origin isolation headers, so the page comes up `crossOriginIsolated` and `SharedArrayBuffer` exists, which the shared-table audio backend and its worklet need |
| `--user-data-dir DIR` | a fresh temp dir, removed on shutdown | a browser profile of your own, kept rather than thrown away when the run ends. Needed for `--store local` to warm anything: OPFS lives in the profile, so a later run only reads it back if it is the same profile. A browser an earlier run left on the same profile (its node process killed outright) is closed before the launch |
| `--port N` | random | fixes the static server's port, so `http://127.0.0.1:<port>`, the origin OPFS is scoped to, is the same every run. Pair with `--user-data-dir` for a warm store to survive between separate invocations of this tool; without a fixed port each run is a different origin no matter which profile it opens |
| `--store local` | none (nothing kept) | fetched bundle blocks are cached in OPFS instead of thrown away with the page. Requires `--worker` (only a worker can open OPFS synchronously) and, to survive to a later run, `--user-data-dir` and `--port` held fixed. The report's `origin storage` line (`storage` in the JSON) says what the origin held when the run ended and the quota the browser gives it (`navigator.storage.estimate()`): 10 GiB on a fresh headless profile on a 255 GB disk with 24 GB free, so a cache that writes past it fails as on a small disk |
| `--quota MB` | the browser's | the origin's storage quota for the run, as a browser on a small disk sets it (`Storage.overrideQuotaForOrigin`): an OPFS write past it is refused ("No space available for this operation"), as it is there. The `origin storage` line goes on showing the browser's own quota, which `estimate()` keeps answering |
| `--prefetch` | off | with `--store local`: fill the rest of the cache from the bundle in the background beyond whatever the run itself reads, for a fuller warm-up between runs at the cost of the bandwidth to do it |
| `--export-translations FILE` | off | once the run ends, what the translator made of the title (`app.exportTranslations()`, the store kept to what its lookups can reach) is written to FILE as the seed a bundle carries; `node tools/bundles/make-btl.mjs translations <bundle-id> FILE` puts it into the bundle, so every first run of it starts from those translations. The store is the origin's file system (`--worker` for its synchronous handles), so a run on a kept profile (`--user-data-dir`, `--port`) exports what earlier runs made as well |

`--cpu-profile`, `--heap-snapshot` and `--memory-dump` change what the others measure: take each in a
run of its own. A profile keeps its samples in the renderer (malloc 78 and 81 MB in a dump, 45 and 43
without) and slows the frames by about a tenth; a snapshot stops the engine for seconds, collects its
heap first and leaves malloc larger (98 MB) in a dump taken after it; a dump collects every isolate,
so a heap profile or a snapshot after it no longer sees the garbage. `/snapshot` needs
`--cpu-profile`: read what a heap holds from it, not the footprint or the frame rate. (Two runs each
of `gl-frames-program.mjs`, 50 draws, `--fake-gpu --executors 2 --memory 128`, the dump at 18 s, the
snapshot at 10 s; headless Chromium 1243, 4-core Linux VM, 2026-12-23.)

The run is headless unless `--headed`, on a fresh profile unless `--user-data-dir` names one.
The browser flags it needs are in [`browser.mjs`](../lib/browser.mjs) (below).

[`tools/run/install-watch.mjs`](install-watch.mjs) is the same question for an installer in Node: it
runs one unattended and prints every process's threads, waits and parked
calls every few seconds (`app.standing()`: with concurrency, every process in every worker,
a child running beside its parent there included), and with `--journal S` the last
cross-process COM calls S seconds in. `--trace S` also prints the live journal of every
process still standing in a worker (`app.standing({ journal })`): a helper its parent kills
hands no ring back as it ends. In the browser, `/eval?js=window.__bottlify__.standing(undefined, N)`
gives the same for a run of game.mjs: each process's threads and waits, its COM (`com`: every
apartment's queued and running calls with their ages, the calls it sent that are not answered,
to which endpoint and whether that process lives), its last N journal entries, and `lifetimes`,
every process started and ended with its exit code. `--bundle ID` runs an installed
program's launcher or entry the same way, with `--click`, `--key`, `--shots`
and, with `--attended`, its message boxes left on the desktop to answer.
`--copy DIR TO` writes a directory of the volume out once the run is over:
what a setup unpacked, for the audit below. `--cork-figures` adds each process's translator
figures; with `--cork '{"blockProfile":true}'` they hold how its calls went (`mechanisms`), and
`--profile-out DIR` writes every standing process's block profile, its images' bases and its
transfers' targets there at each status, for
`cork-mix.mjs --calls` and `cork-asm.mjs` (tools/translator/). `--watch-import 'lib.dll!Name=0+$1*8'` prints
each call a program makes to an import of a library of its own, as it returns, with the
arguments read as it was made (`modules/core/src/watch-arguments.js`: strings, bytes
through a pointer or a field, `$N*len` the stack itself, a double passed by value) - what a
program hands a library and never shows, a benchmark's results before they are sent. `--http HOST[,*.HOST]` lets
the program's WinINet and WinHTTP ask those servers, by this machine, and a line names each one it
asked and was refused; with none they have no network. `--network ws://127.0.0.1:8787/` puts the run
on a relay's network and `--roots FILE` adds a PEM bundle to the trusted roots, as for
game.mjs (`tools/lib/relay-option.mjs`); launch-probe takes both too. The relay for a machine
whose only way out is an HTTP proxy (a cloud container) is
`node modules/networking/src/server/cli.js --host 127.0.0.1 --allow '*' --proxy "$HTTPS_PROXY" --log`:
`--log` prints every host and port a program reached.

`tools/bundles/import-audit.mjs <file|directory|bundle.btl|disc.iso>...` reads the
import table of every PE image under the paths and lists what this build does
not export: each missing function or ordinal with the images that import it,
each library nobody provides, and each image that looks packed (its imports
are looked up at run time). Run it before a title's or a setup's first run.
`--used` lists every function of this build's libraries the images import;
`--dynamic --specs DIR` adds what the images name in their strings for
LoadLibrary and GetProcAddress, checked against the real libraries' export
lists (Wine's spec files, fetched once into DIR by `--fetch-specs DIR` and not
kept in the repository): a function a program looks up by name that this
build does not export is a NULL it may call.


[`tools/run/vcredist-matrix.mjs`](vcredist-matrix.mjs) runs Microsoft's own Visual C++ runtimes
in Node -- vcomp.dll (2005) and msvcr90.dll (2008), whose DllMain checks that it was loaded
through an activation context -- in seven deployment layouts each, and says where each runs
and where it stops with R6034, against what Windows does. `--fetch` downloads the two
redistributables into `to_install/vcredist/` (never committed) and unpacks them with the
engine's own cabinet and installer-database readers; without them every row is "not measured".
The report is `to_install/vcredist/matrix/report.md`, or `--out DIR`. Run it after any change to
activation contexts, the loader's search or a runtime the engine answers itself.

`tools/checks/arg-bytes-audit.mjs <spec directory>` checks the bytes every stdcall
entry of the win32 layer pops against Wine's export spec files kept locally:
one argument too many moves the caller's stack a call at a time, and the
program returns to nowhere far from the call that did it.

## [`frames.mjs`](frames.mjs): where a frame's time goes

The whole-run scenario is the wrong question for a frame rate: a run is
dominated by starting up. This one lets the title settle, watches for a fixed
window, and reports per frame: how much was ours and how much the guest's,
which phases made it up, and how the slow frames differ from the ordinary ones.
A frame is counted where the engine presents. The window's frames are read every two seconds and
kept once each, so the report also says how evenly they came (mean, 1% low, 0.1% low, worst)
and how many drops each cause made, as `app.log.drops` names them.

| flag | default | what it does |
|---|---|---|
| `--seconds N` | 60 | how long to watch once the title is up |
| `--settle N` | 20 | how long to let it start first; measuring through loading measures loading |
| `--video` | off | keep the decoder (a cinematic is minutes long and is not the steady state) |
| `--profile` | off | sample the guest's instruction pointer once a turn |
| `--allocations` | off | sample what the engine allocates in the window, by the function that allocated it |
| `--quantum N` | engine default | guest instructions per scheduler turn, the one number that decides how long a thread may hold the machine |
| `--no-trace` | trace on | without the per-call string peeks, which read guest memory on every host call |

## [`launcher.mjs`](launcher.mjs): the launcher path, profiled

The launcher is a different path from the scenarios: a real audio thread, a
decoder, a settings panel, and its own way of putting a frame on the screen. A
fix measured on the harness is not proven until it has been driven through the
launcher. This script needs `npm run ui` running (port 5180), opens a headed
browser on it, follows the `/library` link, clicks the card whose text matches
the first word of the bundle id, presses Play, lets the title settle (clicking
the canvas every five seconds from the tenth, which is how a person skips an
intro), then samples the page's main thread with
the browser's profiler and prints where the time went by file and by function.

| flag | default | what it does |
|---|---|---|
| `--seconds N` | 30 | the profiling window |
| `--settle N` | 40 | seconds to let the title start before the window opens |
| `--url URL` | `http://127.0.0.1:5180/` | where the launcher is |
| `--settings JSON` | none | settings written into the launcher's storage before it starts, as the panel would have saved them: `--settings {"traceStrings":false}` |
| `--heap` | off | sample allocations too, by site |
| `--headless` | headed | no window; the default is a window the person can watch, because what they see is the thing being measured |

It also prints two frame counts over the window: frames the engine drew into
the canvas, and frames the browser composed for the screen. They differ, and
the second is the one a person sees.

## [`browser.mjs`](../lib/browser.mjs): launching a browser that has a GPU

`findBrowser()` takes `CDP_TEST_CHROME` or `CHROME_BIN`, then the usual Chrome
and Edge install paths, then Playwright's Chromium; never Chromium's headless
shell where a whole browser is, as its renderer dies of a wasm access out of
bounds, which a translation worker makes on purpose. What was launched is said
on stderr and in the report (`browser`). Two launchers:

- `launch()`: headless, `--disable-gpu`. Right for the ping probe, fatal for
  anything that draws.
- `launchWithGpu({ headed })`: `--enable-unsafe-webgpu` (without it
  `requestAdapter` answers null and the machine looks like one with no WebGPU
  at all), `--enable-unsafe-swiftshader` (a software adapter where there is no
  hardware one; the report says which answered, because a software
  rasteriser and a real one are not the same measurement), and
  `--autoplay-policy=no-user-gesture-required` (a click sent through the
  protocol is not a gesture, and without this the audio context stays
  suspended and a run meant to measure sound measures its absence).

Both use a fresh temporary profile with the first-run screens switched off,
`--no-sandbox`, no proxy, a 1280x720 window, and `--remote-debugging-port=0`;
the handle carries `browserWs` (the CDP endpoint), `proc` and `profileRoot`.
`shutdown(handle)` kills the browser and removes the profile. `headed: true`
drops `--headless=new` and nothing else.

## [`cdp.mjs`](../lib/cdp.mjs)

`CdpEndpoint(wsUrl)`: `open()`, `send(method, params, sessionId)` (answers
the result or rejects with the protocol's error), `on(event, handler)`,
`close()`. Attach to a page with `Target.attachToTarget { targetId, flatten: true }`
and pass the returned `sessionId` to every page-level command. Every scenario
here evaluates expressions in the page with `Runtime.evaluate
{ returnByValue: true, awaitPromise: true }` and polls, because a command sent
while the engine holds the page's thread is not answered until it yields.

## [`server.mjs`](../lib/server.mjs)

`serveStatic({ sandboxDir, srcDir, extra })` serves `sandboxDir` under
`/sandbox/`, `srcDir` under `/src/` and any extra prefix, on a free port.
Every file is range-addressable, because one of the things served is a game
bundle: a gigabyte that must never be read whole to answer one block.

## What comes back

The report opens with what the engine did not do (an `E_NOTIMPL`, a stub, a refused shader), then what it did otherwise than Windows, each counted once with how often, taken from a list of their own so the events' cap cannot hide them. Every shader the program compiled is written to `game-<stamp>-shaders/`: the source with the program's macros and flags at the top, the files its includes handed over, and what the compiler made of it disassembled; `node tools/read/shader-diff.mjs <that directory>` compiles the same sources with the system's `D3DCompiler_47` and runs both programs on the reference machine with the same inputs (Windows only; pixel shader model 1 is compared with Microsoft's ps_2_0).

`tools/run/reports/game-<stamp>.txt` is the report, beside it
`game-<stamp>.png` (the screenshot), `game-<stamp>-draws.txt` when draws were
dumped, one PNG per texture the engine uploaded (and its device-side copy),
and every file the program itself wrote. A game's own crash report is its
account of what went wrong and beats any trace taken from outside it.

A run that never answers within `--wait` (a program still running, not only a
hung page) leaves no report; instead the debugger pauses the page and the
JS stack it was running is printed, `game-<stamp>-live.json` holds every
layer's metrics as the run stood (the kernel's threads and time, the
bridge's last call, the cpu's ports), and `game-<stamp>-frame.png` the frame
presented last, which a page screenshot of the WebGPU canvas does not show.

`game-<stamp>-presents.json` holds every present's wall-clock time. Two runs are
compared over the same frames rather than the same seconds with
`node tools/run/smoke.mjs span <presents.json>... [--skip N] [--frames N]`: the span
starts after the load's last long stall, and for a program whose simulation
advances one step a frame and is given no input it is the same work in every
run; it also says how evenly the span's frames came (the gaps' median, 95th and
99th percentile and worst, and the hitches: gaps over twice the median or over
100 ms); `--frames 0` runs the span to the last present, and `--seconds A-B` takes
the presents from A to B seconds after the first, as the frame series counts them. With `--cpu-profile`, the report also says how
many frames were presented inside the profile's window and how long each took,
so the profile's milliseconds divide into a frame's. Runs on one machine vary by
a quarter from one to the next: a difference is only a measurement across
several runs of each side.

`game-<stamp>-frames.json` holds every frame the profiler recorded (its start, time by kind, and
notes: instructions, interpreted, `translateMs` with the translator's `timings`, exits from
translated code), and the report prints how evenly they came and the drops by cause
(`app.log.drops`). What the drops did that the ordinary frames did not is
`node tools/live/live.mjs profile --file <base>-cpu-0.cpuprofile --drops <base>-frames.json [--from S] [--to S] [--cause NAME]` over a run with
`--worker --cpu-profile N`: each function's self time per frame in the drops against the
ordinary frames of the stretch, the two clocks laid together by an anchor the profiler sets
as it stops. A whole run is several scenes; `--from`/`--to` take one, in the frames' seconds.
Which drops are worth that hunt is
`node tools/run/smoke.mjs drops <frames.json>... [--bin S] [--share F] [--gap MS]`
over several runs of one scenario: each cut into scenes at its loads, the scenes laid
together, and the points of a scene (by seconds since it began) where most runs dropped,
with what grew there. A drop our code or the guest's causes repeats at its point; one the
machine causes lands elsewhere each run.

The report, in the order it answers questions:

1. adapter, elapsed, guest instructions, and `stopped:`, why the run ended.
2. imports nothing claimed, grouped by library, then names asked for by
   `GetProcAddress` at run time and not found.
3. each layer's own diagnostics metrics.
4. where the time went, as phase self-time.
5. graphics: which interfaces were created, `frames`/`draws`/`clears`, what was
   skipped, the lighting and fog state, the calls that failed.
6. `threads` by state, and one line per blocked thread naming what it waits on.
7. the bridge: calls in order, the last calls with their arguments and the
   error each left behind, and the hottest by count.
8. `frames presented`, and the frame's colours and opacity.
9. failure reasons with their traces, then the guest's own output, then page
   exceptions, then the profile.

Reading it:

- `frames presented: 0` with `graphics: created=[]`: it never reached a
  device. The question is what it was doing instead, which is in the last
  calls.
- `frames to the screen` (a graphics worker drawing real pictures): the worker
  sends one frame at a time, the next once the one before was shown.
  `replaced unsent` counts the frames a newer one replaced, the three times are
  the averages of a frame's wait there, its way here and the answer's way back,
  and `sent before their answer` the frames the shared word let go at a
  present. Few frames shown against many presented, with a long way back, is
  the showing that bounds the run, not the drawing. `presents held for the
  worker's GPU` appears once the run has asked the worker for its diagnostics.
- Every thread in a timed wait that always expires, while the clock advances:
  not a deadlock, and not stopped time. Something is never signalled, and the
  blocked lines name what.
- A wait of a minute and a half on a completion port means an operation
  finished without posting its completion.
- Direct3D 10 and 11: the graphics line's `d3d10Rings` (from `seam.direct3d10` in the
  layer's metrics) says per device how often the command ring was played on the host's way into its own methods
  and how long that took (`syncs`, `syncMs`: the time a trapped call spends before its own
  work), and why a dynamic buffer's maps reached the host (`maps`: not a write map, mapped
  already, a DISCARD with no storage free that was `added` as many as it had or found the buffer at
  the cap (`capped`, `largest` the biggest such buffer), or `otherwise`; `storages` and
  `storageBytes` are what was added in all),
  and how a routine's finding the device's lock taken ended (`its lock`: past another's hold, the
  host's, or had by waiting); `unattachedMaps` counts maps of buffers with no guest block, by usage.
- What Direct3D 8 and 9 resources take of the program's memory, by pool: `d3d9Held` on the
  graphics line. A managed texture's copy is owed by contract, a default one's is not. A default
  buffer is counted by whether it is DYNAMIC. `texture-systemmem-idle` is what of
  `texture-systemmem` an update carried and the program has not written since: a copy of what the
  GPU has. `openglLevels` is the same question of OpenGL's levels, by why each is kept. `d3d9Shadows` beside it is what the side that draws
  keeps of the same buffers a second time.
- What a program draws with GDI on a render target it took a context of (`GetDC`): `targetDraws` on
  the win32 line, null where none did. `spared` contexts were drawn on without need of the pixels
  under them, `firstNeeds` names the first call of each of the others, and `writtenBytes` is what
  was written of the `surfaceBytes` that went up (too low where `boxless` is not 0).
- What held a Direct3D core in Rust: `rustSpent` on the graphics line, how often it
  took textures for a fence, translated shaders, asked for pipelines and read back buffers and
  other targets, with the time of each and the longest. A pipeline's time is the ask alone: the
  browser builds it on its own process. Then what ended each pass, `the submit` once a frame that
  drew, and what made each submit: `a frame shown` once a frame, and no other most of the time, and what images each device holds, by kind and the heaviest first: how many a command
  read in the last sixty submits, how long ago the last was, how many have a surface held.
- Which renderer draws: `drawnBy` on the graphics line, `opengl in Rust: 1`, by the roots each was
  made for; `graphics.rust` asked for and not there means it did not reach the engine or did not load.
- What the GPU is asked to do: `gpuWork`, frames, passes, submits and writes from the start (take two reports
  and their difference), the texels copied up between draws (by Rust's own writes of a buffer, which are
  in `writeBuffer` too, and by mapped ones in JavaScript, which are not), and why a frame's commands went before its end, each a pass more.
- What the GPU holds for the run: `gpuHeld` on the graphics line, in a shipped bundle too - the
  textures and buffers alive, by who holds them, by format (what the program asked for `>` what it
  is kept in), by shape and by kind of buffer. The canvas's own textures are the browser's.
- Whose the run cache's rooms are: `workerHeld` on the graphics line is the graphics worker's, by
  who asked for them (its roots' and its backend's), and `heldByName` on the cache line the
  program's thread's; each with the most it came to. `reserve` at its end is the room
  the worker gives up where a frame's is refused, how many times it had to, and how many waits of
  up to a second brought no room (one a second at first, then after 2, 4, 8 and 16): more than a few, and the bottle is too full. `texelsHeld` is the texels a device keeps past
  the call that gave them: an oldest one thousands of puts ago is one no frame will let go of.
- Which rooms were asked of the run's cache in one piece of more than 1 MiB: `largeRooms` on the
  cache line for the program's thread, `workerLargeRooms` on the graphics line for the graphics
  worker's; by name, how often, the largest, and how often there was none. A bottle nearly full
  may refuse such a room with several times as much free in smaller pieces.
- What Direct3D 10 and 11 resources hold in the bottle, by kind: `d3d10Held` on the graphics line
  for the side that draws, and `heldByName` on the cache line (`d3d10/resource/<kind>`) for the
  program's thread, which with a graphics worker records and holds a copy of its own. Where the
  core in Rust draws them it is the core's memory instead (`d3d10-core/held.rs`): all of it, each
  kind, what is free of it, and the GPU's buffers that rest till they are used again.
- An unresolved import is a real answer, not noise: a program that cannot bind
  one may take a different path silently.
- With several executors, each other executor's line has two under it.
  `wakes`: the turns the process's executor (e0) ended in its channel and how
  many of them found it asleep and had to wake it, the turns it ended and how
  many woke e0 asleep on the bell, and how many of its waits for an answer
  slept. `answers by wait`: those waits counted by how long the answer took; a
  look before the sleep (`lookFor` in the cpu layer: 1 ms while the host has
  a core free, 0.05 ms when it has none) catches the counts up to its length, and
  every sleep it misses costs a wake on both sides.

### Finding a writer

`node tools/run/game.mjs <bundle-id> --watch-writes 0xc20f84:12 --log calls.txt`
watches the 12 bytes starting at 0xc20f84, including the pointer at 0xc20f8c.
Both numbers can be decimal or hex. Cork also accepts
`--cork-config '{"watchWrites":[{"address":12717956,"length":12}]}'`.
The switches add to those ranges. Keep them small. History has a 16 MiB limit
per process and stores on the same pages step through the interpreter.

This Node guest ran a translated `mov dword [edi], 0x12345678` at 0x20005.
The host then cleared the word. The report and the end of the call log
(prefixed with `#`) show the same history.

```text
write watch 0xc20f84:12 - 2 writes
  #1 translated eip 0x20005 executor 0 teb unset store 0xc20f8c:4 000000000000000000000000 -> 000000000000000078563412
  #2 host writeU32Data executor 0 teb unset store 0xc20f8c:4 000000000000000078563412 -> 000000000000000000000000
```

- `#` orders matching writes across the process's executors. Each range keeps
  its count and the first and last 64 writes. A store touching two ranges has
  the same number in both. Unchanged bytes count too.
- `translated`, `wasm` and `interpreter` name the tier that reached the
  instruction. The first two hand a watched store to the JS interpreter.
  `eip` is the instruction address at either width. `teb` identifies the
  thread by its FS base (32-bit) or GS base (64-bit) when set.
- `host` gives the active host call when charged, otherwise the memory
  operation. `store` gives its actual start and byte length. The two hex
  strings cover the entire watched range in memory order. A `partial store
  within` shows the requested span when a producer threw after changing
  watched bytes. REP copies show each matching element.
- `0 writes` means the watch answered. `not measured` means the trace or
  those bytes were unavailable, for example when a worker reports an
  already completed write and the old bytes are gone. On timeout the runner
  uses the last live frame report if it can get one.

### Translated code gone wrong

When a title fails only translated (`--cork-config '{"translate":false}'`
runs it whole on the interpreter): `{"interpretRange":[from,to]}` leaves
those addresses to the interpreter, so halving the range finds the code
whose translation breaks; `{"checkStale":true}` puts `stale regions` in the
report: published regions whose bytes no longer form as they did, code a
write should have dropped and did not.

### A NaN

A float exception (0xC0000090 and its kin), NaN vertices or an object that
flies off start where something first made a NaN, long before anyone notices.
Run with `--cork-config '{"precise":true}'` and the cork section of the report
names the first of each, by the guest address of the instruction:

- `first NaN made`: x87 arithmetic, a square root, a logarithm (`fyl2x`,
  `fyl2xp1`) or a remainder that made a NaN out of numbers (0/0, inf-inf, the
  root or the log of a negative), with its two operands;
- `first x87 stack fault`: a register read while empty or pushed onto while
  held; the indefinite it produces is a NaN;
- `first NaN result`: any x87 arithmetic whose result was a NaN, made or
  carried in from an operand;
- `first NaN loaded`, `first NaN stored`: an x87 float load that read a NaN
  and a store that wrote one, with the address in memory. A NaN read before
  any was made or stored was written there by something else (interpreted
  code, SSE, integer stores of what was never a float).

Only translated x87 code is watched; interpreted code and SSE are not.
Compare the addresses with a run that does not fail.

### A page that does not answer

The page's report reads the last frame back, and that read waits until the
device has finished every frame queued before it. A present waits for the
device once it is the graphics layer's bound of frames behind
(`maxFrameLatency`, three by default; [`docs/core/configuration.md`](../../docs/core/configuration.md),
graphics), so the report answers soon after the run. On a software adapter
(SwiftShader, what a machine without a GPU hands out) the program then goes
at the device's pace, several times slower than it would present. With the
bound off (`--graphics-config '{"maxFrameLatency":0}'`) the program presents
faster than the device finishes, a run whose program has stopped can still
have minutes of frames queued, and a `--wait` shorter than that drain ends in
`the page did not answer`. The result is read a piece at a time, since a
run's is larger than one answer carries.

So bound the run (`--run-seconds`, or a scene that ends by itself, such as a
title's own timed demo that quits when done) and give `--wait` the run plus
its drain. While it waits, the driver says how far behind the device is every
30 s once the oldest unfinished submit is five seconds old, and a timeout's
reason ends with the same count ([`device-lag.mjs`](../lib/device-lag.mjs) wraps `GPUQueue.submit` in
the realm the engine runs in, the page or its worker); a report that did
answer says how long after the start it did, and how many presents waited for
the device and for how long in all.

## `../host-call-bench.mjs`: what a call into an import costs

`node tools/translator/host-call-bench.mjs [N] [--rounds R] [--call SPEC]... [--root DIR] [--baseline DIR]
[--json]` runs, in node, a program that calls an import N times (1 000 000 by default) against
the same loop with the call's pushes and pops but no call, and prints the difference over N: for
a host handler one call out of translated code into the host and back, for an import that is
code in the guest's own library that code. A SPEC is `DLL!name(arg,...)[:st0][@cdecl|@stdcall]`,
each argument `s:text` (a pointer to the string, `s:"a,b"` with a comma), `b:N` (a pointer to N
zeroed bytes), `i:N` (a dword), `d:X` (a double, two slots), `x:X` (a double on the x87 stack,
for `_ftol`) or `c:` (a pointer to a cdecl comparator of two signed dwords in the program's own
code, for `qsort` and `bsearch`); `:st0` pops a double result; the convention is cdecl for the C
runtimes and stdcall otherwise unless one is named. Several
`--call`s are timed in one run; each is timed in every round, in turn with its loop, and printed
as the median over the rounds with the spread and the bridge's count of host calls. Some
imports never cross (`GetLastError` runs in the guest's kernel32, `strncmp` in its msvcrt), and a
count of one (the program's `ExitProcess`) means the call never reached the host. The default call
is `KERNEL32.dll!lstrlenA(s:a)`.

`--root DIR` times another checkout's engine; `--baseline DIR` times another checkout round for
round with this one and prints the two side by side with their ratio: a host handler against
the same function as code in the guest, with no switch in the engine for it (a checkout of the
commit before is `git worktree add --detach ../base <commit>`). `--json` prints the rounds for
`--compare BEFORE.json AFTER.json`. `--profile` runs the first call's loop once under the V8
profiler and prints the functions a crossing spends its time in (the dispatch, the reads of
guest memory, the bookkeeping), which is what a change to the crossing is judged by. Pin it to
one core (`taskset -c N`) on a quiet machine: the spread printed is how far to trust a median.

`--math [--pc 53|24|both] [--rows REGEX]` times a program's mathematics instead: each operation
(msvcrt's maths in its cdecl and `_CI` forms, d3dx9's matrices and vectors, MulDiv, 64-bit
division, or the x87's own instructions inline) N times over 256 doubles against the same loop
without it, under double and single precision control, with a digest of what it computed.

## `../graphics-replay.mjs`: what a title's frames cost the graphics worker

`node tools/read/graphics-replay.mjs FILE [--root DIR] [--reps N] [--profile OUT] [--heap OUT] [--all] [--uploads] [--json] [--digest OUT]` plays a
capture (`game.mjs --graphics-capture FILE`, the frames marked with `captureFrames(n)`) through
the played side of an engine, this checkout's or `--root DIR`'s, over a quiet fake GPU in node:
every root made as it was, every batch played in its order, the frames after the mark measured.
It prints, a frame, the played side's own time (the batches' calls and their replay onto the
device), the draws, bind groups and buffer writes with their bytes, and the texels handed to the
device. A change to the worker's draw path is judged here before a browser: the same frames of a
real title, both arms on one machine, `--root` for the commit before. `--reps N` plays it N
times, each on a fresh worker; `--profile OUT` writes a CPU profile of the last rep's measured
frames and `--heap OUT` a sampling heap profile of what they allocated, by the function that made
it (collected objects included); `--all` measures every frame of a capture that was never marked; `--uploads` prints what
each dynamic buffer and the uniform ring moved over the measured frames (writes, bytes written,
bytes marked by unlocks and draws), from the device's diagnostics the run asked for in them. The devices read the memory they read in the run. The first line says the commit captured. A capture is played once more first, untimed, to hold every read to what it has: the reads with no bytes in it (a checkout that reads more than the one captured), and how many of them in the measured frames, are the last line, and the tool fails. What a device does
with what it is handed (a real GPU's encoding, its copies) is not here. `--digest OUT` writes one
line for every batch that presents: a digest of all the device was asked meanwhile (each call,
the objects it names by the order they were made, the bytes it wrote by their content). Two
checkouts that play a capture into the same lines handed the GPU the same work, and the first
line that differs is where they parted: a change to the draw path that should only be faster is
checked with it before it is timed. The device keeps its call log then, so that run's times are
not a measurement.

## `../webkit-probe/tail-calls.html`: which wasm tail call takes a browser's page down

A page for a phone, served by the launcher (copy `tools/run/webkit-probe/tail-calls.*` to the
launcher's `dist/probe/` and open `/probe/tail-calls.html`): each shape of tail call cork uses --
inside a module, through a table to its own instance, into another instance, to an import,
cork's ring of instances -- and real cork on a guest loop with and without the iOS 27 workaround
(`crossTailCalls`), on the page and in a worker. A test that kills the page leaves no error, so
each one's name is kept in `localStorage` before it runs and the reloaded page marks it CRASHED
and goes on. On iOS 27 (Safari 27.0.1) every tail call into another instance crashed and real
cork with the workaround ran (WebKit PR 76671); run it again when an iOS release carries the
fix, before the workaround goes.

## `../webkit-probe/buffer-order.html`: does a write after a submit change what that submit draws

Any static server over `tools/run/webkit-probe/` (`?rounds=N`, 60 by default). WebGPU's queue works in
order, so the engine uses a buffer again as soon as the frame that read it is submitted, and does
not wait for the GPU. The page draws 256 costly cells, writes their buffer dark at once in each way
the engine does, and counts the frames with a dark cell, on the page and in a worker. The two
rows named CHECK say whether it can answer: the first is bad in every frame, the second in none.
Any other bad frame is the browser's, and its first dark cell says how far the GPU had come.

## `../webkit-probe/index-order.html`: do draws by index go missing as their buffer is written

One file, opened as it is or served (`?frames=N`, 600 by default). 400 draws by index a frame, the
index buffer written between the encoding and the submit, before the encoding, or a new one each
frame; every frame read back, its missing draws counted and its time beside them, on the page and
in a worker. The two rows named CHECK say whether it can answer. WebGPU allows each of these orders,
so a missing draw in any other row is the browser's. Safari 26.6.2 is WRONG in d and in e, a larger
mesh written over a smaller one's indices after it is encoded, and right in e2, the same written
before; Chrome 159 is right in all. The engine writes before it encodes for that (A331), and may
stop once Safari is right in e. In f each draw's indices are written right before it in one pass, as
the OpenGL in Rust gives them: Safari not measured yet.

## `../webkit-probe/stencil-reference.html`: does a long pass keep its stencil reference

One file, opened as it is or served (`?frames=N`, 30 by default). The reference is set once and each
of 2,048 draws lights a cell of its own where the stencil equals it, so a dark cell is the number of
a draw that compared with another. Each row does one thing more between its draws: indices, writes
before the frame, pipelines, offsets, scissors, index buffers. The two rows named CHECK say whether
it can answer. Two rows begin a new pass each 480 draws, and
three ask the same of the viewport, the scissor and the blend constant. Chrome 159 is right in all.
Safari 26.6.2 loses the reference from the 511th draw on wherever the indices are written before the
frame, one set right before that draw too. The engine begins such a pass again itself (A361), and may
stop once Safari is right in every row.

## `../webkit-probe/gpu-held.html`: what does a browser's graphics process keep of objects let go of

One file, opened as it is or served. A button makes many WebGPU objects of one kind and lets go of
them, by `destroy()` or by forgetting them. The page cannot read the graphics process: read it from
outside before a step, after it, after `end` (the device destroyed, the canvas unconfigured) and
after the tab is closed. By address, `?do=groups` runs one step and stands still, its state in the
title and in `window.answer`; `&times=5` repeats it, `&worker=1` runs it in a worker, `&end=1` ends
with `end`. `frame` makes 3,000 frames as the engine does, and `frame-writes`, `frame-shown` and
`frame-idle` the same with parts left out: the one that stops growing says which part is kept. A
step whose memory grows with `times` and does not come back is kept by the browser.
Chrome 159 on SwiftShader: at most 330 MB in any step, and back where it began after `end`.

## `../webkit-probe/tab-closed.html`: what does a browser's graphics process keep of a closed tab

One file, opened as it is or served; with no address it lists its arms. It makes 500 textures and 500
buffers and stands with all of them held. `?act=` says what is done to them (`nothing`, `destroy`
each, `device`, or `terminate` with `&worker=1`), `&when=hide` in `pagehide` or `&when=before` a
second ahead of the close; `&leave=1` goes to a blank page instead. `&pipelines=300` makes shaders
and pipelines as well, which no call destroys, of a text each or `&same=1`, with `&fresh=1` of texts no
page before had: with `&textures=0&buffers=0` it is what a browser keeps of a game's shaders.
`&gpus=5` and `&sleeper=5` add workers that only read `navigator.gpu` and that sleep on
`Atomics.wait` (served with COOP and COEP), and `&ends=1` has the page end all its workers as it goes. Count the objects or the memory of
the graphics process from outside: before, once the title says "ready to close", and 60 s after the
close. If `before` leaves nothing where `hide` does, the act never got through; if both leave it, the
browser keeps it whatever a page does. The next page opened says what the last one asked in time.
Chrome 159 on SwiftShader with `&side=256`: about 155 MB more while it stands, and within 5 MB of
where it began 2.5 s after the close, in every arm. `destroy` before the close does not lower it there
while the page stands: the textures are cut from pools that go with the device.

## `../webkit-probe/frame-shown.html`: what a browser keeps to show a canvas's frames

One file, opened as it is or served; with no address it lists its ways. It clears a canvas sixty times a
second and nothing else: `?way=offscreen` on the page's canvas in a worker, as the engine, `bitmap` by
`transferToImageBitmap`, `page` on the page itself, `nothing` with no frame. Count the regions of a
frame's size in the tab's memory map once the title says "count now", and take off those of
`nothing`. `&pace=screen`, `&pace=one` and `&ahead=2` hand over no faster than the page shows;
`&resize=1` changes the size after five seconds, and `&busy=300` holds the page's thread then, once.

## `../webkit-probe/storage.html`: what the origin keeps in a browser with no devtools

Served the same way (`/probe/storage.html`): what `navigator.storage.estimate()` says is used and
allowed, every file of the origin private file system summed by directory with the 40 largest and
their ages, and the Cache API's and IndexedDB's names; "Copy as text" puts the whole of it on the
clipboard. A file's size is its length, not what the disk holds: a bundle's `.blocks` file is as
long as the bundle unpacked, written only where blocks arrived, so the files can sum to many times
what the estimate says. A file a running engine holds open may not answer and is counted as locked.

## `../webkit-probe/write-drafts.html`: what a file replaced leaves behind

From the launcher or any local server, not as a file. Each button replaces one file 20 times with
10 MB in a worker (`?n=`, `?mb=`; `?run=close` presses one): `close` and `abort` through
`createWritable`, `move` as the engine does it. Count `FileSystemWritableStream*` in `$TMPDIR` before
and after each. WebKitGTK 2.52.6, 20 x 2 MB: a stream closed left 20 files, 40 MB, and one aborted
none. It has no synchronous handles, so `move` says so there; Safari has them.

## `../webkit-probe/simd-extmul.html`: has the browser's interpreter wasm's widening multiply

One file, opened as it is. Three modules of a few instructions, each called once, and 5 is right in
each: `i64x2.extmul_low_i32x4_u` of two constants, `i64x2.mul` of two loads, `extmul` of two loads.
WebKitGTK 2.52.6 with `JSC_useWasmIPIntSIMD=1` throws "Unreachable code should not be executed" at
the first and ends the page's process at the third, every time; without the switch all are right.
A `pmuludq` of a program becomes one.

## Two rules the numbers depend on

- A frame rate is counted on the canvas the person sees (the browser's
  screencast or compositor), never from the engine's own frame counter: the
  engine can present frames the page never shows.
- A hypothesis needs a measurement, not an argument. If the evidence is not in
  the report, widen the instrument, not the theory.
