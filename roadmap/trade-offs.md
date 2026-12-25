# Trade-offs

Ideas that were measured and gave something at the price of something else: less memory or
garbage for some speed, speed for weight, one workload for another. They are not negative
results, which gave no positive signal; a trade-off is kept here until the owner weighs it,
one line each, grouped by area: when, the idea, what it gave and what it cost (each one number
with its conditions), its status, and what would settle it. "open" is waiting to be weighed,
"taken" went in (the commit says how), "declined" was weighed and left out (the line says why),
"stale" stands on code or conditions that have changed. A new entry is one line here, plus at
most five lines below its table of conditions the line cannot carry.

## Translator (cork)

| Date | Idea | Gain | Cost | Status | Settled by / revisit when |
| --- | --- | --- | --- | --- | --- |
| 2026-12-24 | regions not entered for 30 s let go, the rest of a module at least half quiet built anew (e3a689fc3 against dev e5d3f1aa5) | the tab, MB: Crysis, up to six executors, minute 10, one run an arm: 4884 -> 4539; Doom 3 512 MB, no GPU, last minute, two runs an arm: 899 and 916 -> 820 and 856 on one executor, 1122 and 1187 -> 997 and 952 on two | Crysis, the same runs: frames a second 5.36 and 8.64 -> 4.74 and 7.77, the reload between rounds 6.5 and 5.5 s -> 16.1 and 13.1, 9 650 of 29 207 regions let go came back, live modules 3 809 -> 8 745; Call of Duty 4 held no less: 1397 and 1370 -> 1402 and 1449 MB | declined: a region comes back from the store cut into a small module V8 compiles anew (386 of 389 returns counted in Doom 3 and Call of Duty 4; not counted in Crysis) | whole modules let go where memory is short; or returns gathered into one module |
| 2026-12-22 | the wasm interpreter looks at a frame's entry once an access and brings the frame back where another thread put it out since its check | a store went to the null frame and was lost, or zeros were read: within 0.2 s, 3 of 3, with a frame put out in a loop (`page-races.itest.js`); none since | the interpreter alone, a loop of nothing but loads and stores: best of 9 rounds, 3 runs an arm, 69 -> 59 M instructions a second (-15 %); `rep movs` 86 -> 86; Node 24.22.3, x64, 4 cores, a shared machine | taken | a cheaper test, or the interpreter's share of a game's time shown to matter |
| 2026-12-22 | a running region's summary read from its record in the store, not held beside it as text | micro corpus, Node 24.22.3: 825 characters a region at 32 bits, 1277 at 64, so 15.7 and 24.4 MiB of heap at 20 000 regions | the same run: 16 and 28 us to read one back, against 6 and 10 to parse the text held; paid once a region at a relink, and for every region where an executor missed a lap of the code-write journal (0.3 to 0.6 s at 20 000, or their translations again where the records are on the disk) | taken | a run that shows such laps: count them first |
| 2026-12-21 | no relink at all (`relinkAfter` 0), so no region is emitted twice | `tools/translator/live-modules.mjs` 32-bit, one executor: functions made 13 340 -> 7 723 (-42 %), peak alive before a collection 6 544 -> 4 362 (-33 %); Doom 3 512 MB, Electron, 110 s: allocated 3 767 -> 3 055 MiB (-19 %) | Doom 3 the same run: fps over the last 15 s 23.0 -> 6.3, guest instructions 55.6 -> 48.7 G; Safari 26.6.2: game reached at ~165 s against ~95 s, footprint after load 2 866 MB, not below the 2 7xx-2 9xx MB with relinks | declined: calls between small batch modules cost every frame what the relink removes once | a relink that reuses a batch's compiled code instead of emitting it again |
| 2026-12-21 | a single read's page flags looked at in any frame with a bit (`takeFrameEntry`), not only one with CHECK: twelve bytes less an access, `frameHit` deciding as before | lua+game in a space, 32 / 64-bit: wasm -0.6 / -0.6 %, optimised code -0.8 / -0.8 %, baseline -0.6 / -0.5 % (node 24.22.3 x64) | `run-count.mjs` 32-bit, 300 warm: vcall 1.029, vm and switch 1.000: a frame with SEAM alone loads the flags for nothing | open | frames laid out so that few have SEAM |
| 2026-12-22 | a 64-bit `ret` moves rsp once, after the test for a waiting call, and takes it back only on the way out before the instruction (`returnLong`), not once for every return formed in | lua+game in a space of 8 GiB, node 24.22.3 x64: wasm -0.26 %, V8's optimised code -0.14 % | `run-count.mjs --bits 64`, 600 warm, one run: calls512-scatter 1.0090, vcall 0.9916, lua 1.0012, the rest level | declined: a quarter of a per cent of the bytes does not pay for scattered calls | `returnLong` changes form |
| 2026-12-23 | a 32-bit `mov r, [table + i*4]; jmp r`, as a threaded interpreter's handlers end, read as a switch (`cloud/cork-jump-tables`; the 64-bit half of it, an index its own load writes over, went in) | `translator-bench`, node 24.24, one count an arm (counts repeat), machine instructions a guest instruction: Lua's own code, 32 bits, 7.63 -> 7.40 (-3 %) | the same run: the first 300 M instructions 152.8 -> 165.6 (+8 %), the whole 69.4 -> 77.1 (+11 %), V8's compiling of the one large function 29.9 -> 37.0; SQLite, `vm` x87 and 64-bit Lua level | open | a program that runs a threaded interpreter for minutes, or a bound on handlers times cases that spares V8 |
| 2026-12-24 | only a loop with a switch of more than 16 cases is no wasm loop, not every loop past 32 blocks (fd0fc69c7 in cloud/one-formation, not landed) | translator-bench, machine instructions a guest instruction, one count, node 24.24.0 under qemu 8.2.2: entities-sse code 0.922, whole 0.854 | wasm made 1.07 to 1.81 times on our programs but spread (level) and lua32 (0.98); a recorded 2000 M instructions of Call of Duty 4's level (node 24.22.3): code level, whole 0.935 -> 0.964 of the base, wasm +2.1 -> +11.5 %; Doom 3 and Crysis not measured | declined | the copies of a loop's blocks for the ways in past its head made only for the ways that are used |

Doom 3 runs: dev bd4c47c4a, `--route --worker --graphics-worker --coi --memory 512`, compressed
textures, one run an arm, quiet Apple M1, 8 GB; Safari footprint of the WebContent process
every 15 s for 180 s.

## Loading

| Date | Idea | Gain | Cost | Status | Settled by / revisit when |
| --- | --- | --- | --- | --- | --- |
| 2026-12-22 | the graphics worker loads only the drawing API a program uses (`remote/apis.js`) | shipped build, headless Chromium on SwiftShader, 5 runs, median: the worker's heap 8.17 -> 4.13 MiB in a Direct3D 9 program, 8.72 -> 7.77 in an OpenGL one (measured again at work, `tools/run/thread-heaps.mjs`; the 7.31 -> 3.26 and 8.24 -> 7.33 written first are invalidated: the software GPU was lost after the first frame); the first frame over HTTP/2 at 50 ms 2500 -> 2351 ms and 2124 -> 2094, inside the spread | OpenGL's first frame over HTTP/1.1 at 50 ms 2629 [2595-2964] -> 2947 [2783-3249] ms: more files, six at a time (Direct3D 9: 3107 -> 3120) | taken | the pieces OpenGL shares with Direct3D 8 and 10 in modules of their own, so the bundle is cut into fewer files |
| 2026-12-22 | the layers of a process's machine brought apart (`layers/machine.js`), so the engine's thread has none with `concurrency` 2 or 4 | shipped build, headless Chromium, a program of three threads: that thread's heap 12.2 -> 5.4 MB, source 7.9 -> 2.5 MB, the renderer process 246 -> 232 MB of RSS (medians of 5); hello.exe over HTTP/2 at 50 ms, concurrency 2, median of 4: 2080 -> 1880 ms, 17.4 -> 12.0 MB fetched | concurrency 1 over HTTP/1.1 at 50 ms: hello.exe 2019 [1972-2059] -> 2199 [2156-2238] ms, 13 files more, six at a time; level over HTTP/2 (1295 -> 1279) | taken | fewer files where layers share modules |
| 2026-12-23 | a new batch's functions compiled on the translator before it answers, as a relink's are (`compileFunctions`) | a program that changes scenes, cold, full Chromium headless, 4 cores, 3 runs an arm (64-bit 3 and 2), the longest frame: 32-bit 40 37 37 -> 31 33 35 ms, 64-bit 55 53 48 -> 35 45; a frame of new code 20.4 21.2 20.1 -> 17.9 18.1 18.5 ms | hot to running, median: 32-bit 143 143 156 -> 185 185 185 ms, 64-bit 143 143 143 -> 202 202; executable memory at its peak 31.3 30.9 31.2 -> 32.3 32.1 31.2 MB, 64-bit 38.6 38.0 38.9 -> 39.8 40.1 | open | the answer sent first and the functions compiled after it, by whoever comes first |

## Graphics

| Date | Idea | Gain | Cost | Status | Settled by / revisit when |
| --- | --- | --- | --- | --- | --- |
| 2026-12-24 | an OpenGL ring's lists of indices under 2 KB go with their draw's record each time, none looked for among those the worker keeps | Doom 3, NVIDIA L4, real Chrome, three runs a side by turns, f21755216 against a04cf5b36, a whole level: 26.28 26.42 26.10 -> 27.97 27.20 27.31 frames a second; the worker's own time the same | some 90 KiB a frame more to the graphics worker; `gl-ring-draws.mjs` at 100 indices sends 1010 bytes a draw where it sent 649 | taken | a program whose lists are mostly just under 2 KB |

## Storage and memory

| Date | Idea | Gain | Cost | Status | Settled by / revisit when |
| --- | --- | --- | --- | --- | --- |
| 2026-12-24 | a space of the run's cache keeps the whole names asked lately, 256 in each of two generations, not up to 65,536 (1c6e56fee) | 30,000 names read once leave 11 KB, not 2.5 MB (node 24.24, a synthetic space over Cellar 83726e2, one run); Doom 3's two threads held about 1,970 and 2,050 names, each asked once | a thread that goes round 256 names or more pays 125 to 150 ns more a hit: 400 names in turn 329 to 337 ns against 193, 3 runs | taken | a space found that does so in a program |

## Win32

| Date | Idea | Gain | Cost | Status | Settled by / revisit when |
| --- | --- | --- | --- | --- | --- |
| 2026-12-24 | user32's GetCursorPos, ShowCursor, GetForegroundWindow and an empty queue's PeekMessage answered in the guest from words the host keeps (`win32.userWords`) | GetCursorPos 1158 -> 14 ns, ShowCursor 346 -> 42 ns (`host-call-bench`, node 24); Call of Duty 4 on e00027e: calls into the host in 80 s 147,460 -> 124,574 | the same runs, words / none, two pairs, the second in the other order: 24.4 / 28.5 and 28.4 / 30.5 fps; waits blocked at a mutex 6,285 / 3,669 and 6,108 / 4,137 | open, off by default | why threads meet at that mutex more: the kernel's `contended` of a game run, then one word at a time (`userWords: ['ShowCursor']`) |

Call of Duty 4: bog_a, 240 s, two executors, two runs an arm, by the session that runs the games;
browser, GPU, driver and power plan: not recorded here.
