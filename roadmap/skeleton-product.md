# The skeleton in the product

Status: plan, no code, 2026-12-22. What it rests on: [the prototype](skeleton-plan.md) and its run
on Doom 3 (about 20 % less translated code held in each of three rounds, no loss of time seen, no gain
claimed; a lap of the code journal dropped regions for nothing in every arm, so a round is to be
repeated once that is fixed). Numbers marked (est.) are not measured.

**What it is.** For each image, where its functions and blocks start and which blocks lie on a
loop. A hint: it says what to form together, never what to leave out. Wrong or missing, it costs
time; the interpreter and the checks of today stay.

**Where the scan runs.** On a translation worker, a second kind of job beside a batch. It reads
the image from its file, not from the process: every image backed by a file is already described
as plain data any thread reads (`LaidLayout` and its blocks' place, `system/laid-image.js`), and
`mapFile` in `cork-host.js` is the one place they pass, their unmapping beside it. So the loader
needs no new call; the cpu layer tells its runtime. An image with no such place - written by the
program, unpacked to memory - gets no scan. The worker lays out the code sections, the relocations
and the words those point at in its own workspace, at the image's preferred base, so the answer is
the same wherever the image loads. No frame of the process is filled. What stays is the body below;
the workspace is given back, and the file's blocks go cold as any body does.

**When.** Not by the image's size but when it has formed 16 regions (est., to be measured): a late
scan loses little ([below](#a-late-scan)), and most libraries of a process run a few regions only.
The job waits behind waiting batches and is cut into pieces of a few milliseconds. With no worker (a
virtual clock) there is no scan, and regions form as today.

**What is kept, and where.** One flat body an image, in the run's cache beside the kept functions,
kept for later runs as the store's records are, read in place by every executor:

- a head: version, size, counts;
- a row a page: where its blocks begin, and the last function start before it, 8 bytes;
- a block, 16 bits: 12 of its place in the page, one for "a function starts here", one for "on a
  loop", two free.

SQLite x64, 909 KB of code and 55 370 blocks, is 113 KB; about an eighth of the code (est. for
games). Its name is the file's blocks' own (the bundle's prefix, the first block, the size) and
the version of the scan: nothing is hashed, and no byte of the image is read at a second start. No
JS object is made for a function or a block.

**Code that changes.** One bit a page in the process's shared memory, set by the path that drops a
page's regions (`storeIntoBlock`, `takeCodeWrites`) and when an image goes. A page with its bit set
has no skeleton: unpacked, patched and generated code forms as today. The kept body is never
changed. The first version does not scan written code again.

**Forming.** One path. `stopsOf` and the choice of where to begin ask one question, "what is known
of this page"; the answer "nothing" is today's behaviour. Two rules: a function is formed from its
start once, when a block in it runs hot; a region stops at a block another region of the function
holds, unless the block is on a loop of the function.

**What goes.** The prototype's image search, its globals and its scan on the executor. Nothing of
today's forming goes in this change: it is what runs until a scan is there. Afterwards, with
numbers: the second and third forming of one region (`formNew`), for functions the scan knows.

**Files.** New: the scan, the body's reader, a gate for each. Changed: `translators.js` and
`translator.worker.js` (the job), `forming.js`, `translated-once.js`, `code-writes.js`,
`shared-code.js` (the bits), `cork-host.js` (an image mapped, an image gone). Not touched: both
`region.js`. The dispatch commit before it touches `layoutBlocks` in `emit/region.js` alone, the
jump tables `switchTable` in `src/region.js` alone.

**Gates.** (1) Seeded programs with the skeleton, without it, and with a spoiled one (starts
missing, false, shifted): registers, memory, exits and faults equal, at both widths; among them
calls and jumps into the middle of functions, jump tables, tail calls, code written over inside a
cut region, an image unmapped and another mapped at its place, a library freed with its regions
live. (2) Two executors reading a body while a third writes the page. (3) A second start
scans nothing. (4) No forming step longer than today's longest, on the stand. Then instruction
counts and time at both widths, the digest, and the games on maps.

**Size.** About 700 lines of product and 500 of tests (est.). In commits: the dispatch; the scan
with its body and its gate, used by nothing; the job and the two calls; the forming rules and the
gates.

**Regions stored in the old shapes.** They are right as code, so they are taken as today and
nothing waits for them. A record says with one bit whether a skeleton stood behind its shape. A
relink that takes a region without the bit, in an image that has a skeleton by then, forms it by
the rules now and not as its record says, and stores that in its place. So an old shape lasts until
the first relink that touches it, and no start pays for all of them at once.

### A late scan

**Invalidated 2026-12-22** as figures of the rule, for the same error of the prototype's loops
([the plan](skeleton-plan.md#the-rules-apart-and-their-speed)); that a late answer keeps the gain is
to be seen again.

2026-12-22, the prototype on SQLite and Lua, its answer held back from the first hot block of each
image; three rounds, the median, output the same in every arm; dispatch and jump tables on from
the start in all but "today". Other tests ran beside it, so its times are not read.

| wasm made, MB | today | at once | 0.5 s | 1 s | 3 s |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite x86 | 22.2 | 19.2 | 18.9 | 18.6 | 18.4 |
| SQLite x64 | 33.7 | 25.6 | 25.3 | 25.6 | 26.2 |
| Lua x86 | 8.8 | 6.4 | 6.4 | 6.4 | 6.6 |

The runs last 16 to 30 seconds, so 3 s is a tenth of one or more. Transfers do not change.

**What was tried before and is near this.** Stopping at code another region holds was measured on
2026-12-03 and 2026-12-18 ([negative results](negative-results.md)): a stop at every held address
ran `switch` 3.8 times slower, one at held loops `sort` twice slower, and one at held code on no
loop of the region was lost in that machine's noise (7 % of Lua's wasm). A stop is a transfer by
the entry hash. The rule here is narrower than all three - the same function, and on no loop of the
function, not of the region - and adds 0 to 3 % transfers on SQLite and none on Lua. It is judged
as they were not: by machine instructions, whole programs, three windows each, both widths
(`pe-count.mjs`), before the forming rules are written.

**Not known yet.**
- Whether forming 6 to 8 callees in pays at a call with no main callee (Lua's call of its C
  functions): their bytes against the exits saved, one measurement, with the forming rules.
- A second start: the scan at once, the store filled by a run whose scan came late.
- The 16 regions, and whether a game's many libraries reach them.
- How the scan's reading of data words raises blocks of a large file, and for how long.
