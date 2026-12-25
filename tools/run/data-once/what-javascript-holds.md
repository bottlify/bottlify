# What JavaScript holds in the tab, by part and thread

Put together on 2026-12-25 from tables that existed; no run of the game was made for it. Doom 3's demo, 512 MB.
"Not measured" is said where it is so.

## The whole tab, WebKitGTK 2.52.6

From cb56b6ad2 (whole-tab-play.txt, whole-tab-peak.txt): two runs of cloud/zero eef5c24fa as shipped, each tab taken whole
as it stood still, every page of it laid to a row. In play: over a minute into the level, after two full collections. At
the peak: 92 s, the climb into the level, nothing forced. The rows come to 20 MB over the tab, where two of them
share a page.

| MB | In play | At the peak |
| --- | --- | --- |
| THE TAB | 1,312 | 1,385 |
| the bottle | 320 | 318 |
| the browser's library files, which a Mac does not count to a tab | 144 | 144 |
| JAVASCRIPT, all but its machine code | 504 | 481 |
| of it cells | 117 | 119 |
| of it records of optimised code (FTL, DFG) | 143 | 144 |
| of it records of the first tier, inline caches, metadata | 116 | 119 |
| of it bytecode, scripts' text and their tables | 101 | 85 |
| of it storage of large objects, arrays, Maps | 27 | 15 |
| JavaScript's machine code | 50 (98c5f7558) | not measured apart |
| wasm's machine code | 111 (161 less the 50) | 154 with JavaScript's |
| wasm's records: modules, functions, instances | 63 | 117 |
| typed arrays and buffers | 14 | 14 |
| the allocator's empty room, and its own tables | 81 and 23 | 123 and 23 |
| the page and the rest of the engine | 9 | 11 |
| WebKit's other: pages of heap, stacks, libraries, nameless | 10 | 12 |
| told to nobody | 5 | 8 |

SO JAVASCRIPT IS SOME 530 MB OF THE 1,312 IN PLAY, 40 %; of what is neither the bottle nor a library's file, 848 MB, 62 %. The
rows add up to 554; by the memory session's check some 25 of them are wasm's in this look (6 to 26 in six looks), which
makes wasm's records 88 and at the peak 132. In which rows they lie is not split.

ITS BOUNDS. An owner is found by following pointers, and 100 to 130 MB of each look could be claimed by two; the first has it.
Of the 117 MB of cells 59 were alive, 23 dead and 35 empty room in their blocks. Without cells, what JavaScript costs as code
is some 410 MB with its machine code: 31 % of the tab, 48 % of the 848.

By thread, without machine code: engine 264, translator 131, graphics 92, the page and the log 17.

THE FIRST VERSION OF THIS PAGE SAID 420 MB, 31 %, AND WAS WRONG. It put three tables together, and counted bytecode, text and
tables as 39 MB where they are 101, the storage of large objects not at all, and records only where a function was found for
them. "390 MB of nobody" was that shortfall, with the allocator's empty room and wasm's records.

The stand's share: no software card draws here, WebKitGTK has no WebGPU and the card is a stand-in; what it keeps is among
the typed arrays and cells of the graphics thread, not told apart. The library files hold the software OpenGL the page is
composed with (LLVM 42 MB in another look), which a Mac has not.

## By part

Compiled: MB in the tab in play. Garbage: Chrome, objects without boxed numbers, dd2bdd847; the load in MB, a frame in KB.
Lines: of code, without comments, tests and generated guest code. Calls: places in the source that call the browser
(WebGPU, storage, messages, clocks, wasm); how often each runs is not measured.

| Part | Compiled | engine / translator / graphics | Text, KB | Load | engine / executor / translator / graphics | A frame | the same four | Lines | Calls |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| emitter | 82 | 1 / 81 / 0 | 1448 | 121 | 2 / 1 / 119 / 0 | 0.8 | 0.0 / 0.2 / 0.6 / 0.0 | 26496 | 12 |
| OpenGL | 47 | 16 / 0 / 31 | 2100 | 24 | 11 / 0 / 0 / 13 | 0.8 | 0.5 / 0.0 / 0.0 / 0.3 | 66388 | 46 |
| Cellar | 25 | 18 / 0 / 5 | 1290 | 30 | 20 / 7 / 1 / 2 | 1.7 | 1.2 / 0.2 / 0.1 / 0.3 | 35864 | 135 |
| translator's runtime | 22 | 15 / 6 / 0 | 411 | 162 | 23 / 101 / 38 / 0 | 1.1 | 0.3 / 0.5 / 0.3 / 0.0 | 18953 | 119 |
| decoder and region former | 18 | 6 / 12 / 0 | 420 | 39 | 2 / 4 / 34 / 0 | 0.4 | 0.0 / 0.1 / 0.2 / 0.0 | 10899 | 1 |
| win32 | 13 | 13 / 0 / 0 | 2959 | 43 | 43 / 0 / 0 / 0 | 0.2 | 0.2 / 0.0 / 0.0 / 0.0 | 361259 | 45 |
| WebGPU backend | 10 | 1 / 0 / 9 | 205 | 3 | 0 / 0 / 0 / 2 | 0.1 | 0.0 / 0.0 / 0.0 / 0.1 | 9594 | 122 |
| graphics/remote (recording, playing) | 8 | 5 / 0 / 3 | 115 | 2 | 1 / 0 / 0 / 1 | 1.0 | 0.4 / 0.0 / 0.0 / 0.6 | 11092 | 64 |
| cpu layer | 8 | 8 / 0 / 0 | 165 | 22 | 9 / 13 / 0 / 0 | 0.2 | 0.0 / 0.2 / 0.0 / 0.0 | 10614 | 77 |
| app, host, system | 7 | 4 / 0 / 0 | 218 | 16 | 14 / 2 / 0 / 1 | 0.4 | 0.3 / 0.1 / 0.0 / 0.0 | 20562 | 122 |
| (no place) | 7 | 2 / 1 / 4 | 0 | 16 | 8 / 3 / 3 / 3 | 0.7 | 0.0 / 0.2 / 0.4 / 0.0 |  |  |
| memory, cache, loader, input, log | 6 | 5 / 0 / 1 | 73 | 6 | 5 / 0 / 0 / 1 | 0.1 | 0.1 / 0.0 / 0.0 / 0.0 | 11183 | 27 |
| kernel | 6 | 6 / 0 / 0 | 58 | 1 | 1 / 0 / 0 / 0 | 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 6336 | 6 |
| files | 4 | 4 / 0 / 0 | 169 | 22 | 22 / 0 / 0 / 0 | 0.1 | 0.1 / 0.0 / 0.0 / 0.0 | 18985 | 120 |
| interpreter and rest of cork | 4 | 4 / 0 / 0 | 73 | 5 | 2 / 3 / 0 / 0 | 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 3403 | 12 |
| graphics, the rest (gdi, seam) | 3 | 3 / 0 / 0 | 146 | 9 | 9 / 0 / 0 / 0 | 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 34689 | 39 |
| bridge | 3 | 3 / 0 / 0 | 28 | 6 | 6 / 0 / 0 / 0 | 0.3 | 0.3 / 0.0 / 0.0 / 0.0 | 3587 | 6 |
| sound | 2 | 2 / 0 / 0 | 106 | 1 | 1 / 0 / 0 / 0 | 0.1 | 0.1 / 0.0 / 0.0 / 0.0 | 10045 | 12 |
| Direct3D | 1 | 1 / 0 / 0 | 378 | 1 | 1 / 0 / 0 / 1 | 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 63381 | 82 |

The page and the log's thread hold 2.9 and 3.6 MB more, which are in the sums by part.

## The price of a script that is only loaded

Measured on a bare page (WebKitGTK 2.52.6, four workers alike, two runs): importing eight large DLLs, 815 KB of text,
cost 3.7 and 4.9 MB a worker, 4.6 to 6.1 MB for each MB of text, before any function of them is called. By that price
the 10.1 MB of text in the table above come to some 46 to 62 MB, reckoned. It is NOT TO BE ADDED to the 530: the text
held twice, the cells and the first bytecode are in both. It is what a part costs for being there, so a part that leaves
JavaScript whole gives back its compiled code and this: win32's 2,959 KB some 13 to 18 MB, OpenGL's 2,100 some 9 to 13,
the emitter's 1,448 some 7 to 9, each over all the threads that load it.

TWO PRICES WERE MEASURED, of different scripts. The Safari and the signatures sessions, each apart, loaded core-program with
its imports, 4 MB: about 9 MB for each MB, 35 to 36 before a program starts. That script makes its tables as it loads;
the DLLs above mostly declare functions. So win32's part is 13 to 18 MB by the lower price and up to some 26 by the higher
(its 2.5 MB there at the start perhaps 20, by share of text): by part it was not measured.

WHY THEY DIFFER (the Safari session, 4dfb0a77e, one run each): the cost goes by where code stands. Past the text's two
copies, a function at a module's top level never run is 450 to 460 bytes, one inside a function that has not run 1 byte, an
object of five short methods made at load 1,980. So a price a MB is an average of a script and foretells no part of it:
the figures by part above are rough. Of core-program's 24.8 MB that stay, text is 8.2, the top level's names and scopes 4,
bytecode 3.4, cells 7.6; 17.9 are there before a line of ours runs.

## Checked

The signatures session added up 98c5f7558 by itself, with other lines between the parts: 275.0 MB in all, 115.3, 100.0,
53.1 and 6.5 by thread, and the same by part: emitter 76.8 without the wasm encoder (82 here with it), OpenGL 47.0,
Cellar 25.5, win32 13.0, WebGPU 10.3. Lines agree but for what is counted as made by a build.

## What is wrong or missing in it

- One function's code holds what was inlined into it, so a part pays for others' small functions: Cellar's and the
  runtime's most.
- 98c5f7558 lays about 12 MB of the engine's own pools to four functions by chance (its author says so): 4.5 to the
  WebGPU backend, 3.0 to OpenGL, 3.0 to Cellar or the log, 1.6 to cork.
- By part there are only the 275 MB below, of some 530. The rest (cells, large storage, most of the bytecode, text and tables,
  records laid to no function) are known by thread alone.
- A second executor's thread in WebKit: not measured, the runs had one.
- A Direct3D game in WebKit: not measured by part. Its 0.5 MB here is because Doom 3 is an OpenGL game.
- One run each.

## What a move gave where it was tried

The emitter's integer part in Rust (roadmap/rust-emitter.md at 82c66284b): a translation worker 127 MB in WebKitGTK as
JavaScript, 10 as wasm; 65 KB of garbage a region, then none; five to seven times as fast. No fewer lines. No other
part was tried, so no other part's gain is measured.
