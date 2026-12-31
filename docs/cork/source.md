# Source and tests

## Source

| Part | Files | What it does |
| --- | --- | --- |
| Decoder | [`src/decode/`](../../modules/cork/src/decode/) | Turns bytes into instructions. The opcode tables are written by hand: for each instruction the decoder knows its operands, its length, which flags it reads and writes, and how it can fault. An unknown opcode stops it, named. On a worker miss the decoder borrows instruction and operand records until that job has emitted. A nested batch gets separate storage. The executor keeps its own records. |
| Region former | [`src/region.js`](../../modules/cork/src/region.js), [`src/helpers.js`](../../modules/cork/src/helpers.js), [`src/crt-dictionary.js`](../../modules/cork/src/crt-dictionary.js), [`src/hash.js`](../../modules/cork/src/hash.js) | Forms a region from an entry, its small callees formed in whole or not at all. Recognises the compiler's helpers and the C runtime's functions a program links in by their bytes and puts what they do in place of the call (`emit/crt.js`; the list is in [How cork works](how-it-works.md#functions-cork-knows-by-their-bytes)), and forms a direct call to an import thunk (`jmp [slot]`) as the call through its slot. Every key cork makes - a region's bytes, a helper's fingerprint, a module's digest, a layout's id - is hashed by `hash.js`, FNV-1a and a lane of its own beside it. |
| Translator in Rust | [`src/emit-rust/`](../../modules/cork/src/emit-rust/), [`emit-rust-regions.js`](../../modules/cork/src/emit-rust-regions.js), [`emit-rust-former.js`](../../modules/cork/src/emit-rust-former.js), [`emit-rust-module.js`](../../modules/cork/src/emit-rust-module.js) | What Bottlify translates with, at both widths: decodes, forms a region, emits it and builds the module, in the run's memory. The files beside it lend it room and read its answers. [`scripts/build-emit-rust.mjs`](../../modules/cork/scripts/build-emit-rust.mjs) builds `emit-rust.wasm`, `emit-rust64.wasm` for a memory past 4 GiB, and the reader of single instructions the unwinder uses, with the rustc it names and no crate; the results are in the repository, and `emit-rust.itest.js` fails when a source changed and they did not. The opcode map is not written twice: `tables.rs` is made from `decode/table.js`. |
| Emitter in JavaScript | [`src/emit/`](../../modules/cork/src/emit/) | The reference: the Rust gives the same bytes for every region of the gates (`emit-rust*.itest.js`). With the decoder and the region former it is in no package. Turns a region into WebAssembly functions for integer instructions, flags, memory, the x87, MMX and SSE (`simd.js`), `lock`-prefixed instructions as atomics (`locked.js`), each in a file of its own. It works straight from the decoded instructions, with no intermediate language. A callee formed in that a loop calls and other code calls too is copied for the call in the loop (`sited` in `region.js`), so the loop stays a loop of its own blocks. |
| Block analysis | [`emit/edges.js`](../../modules/cork/src/emit/edges.js), [`emit/region.js`](../../modules/cork/src/emit/region.js), [`emit/x87.js`](../../modules/cork/src/emit/x87.js) | The index maps block starts to their original positions and tracks where each block is emitted. Edge tags say which jumps carry flags or memory checks. The region and its loop copies share flag masks and register facts until emission ends. Each function owns its writes. |
| Memory checks | [`emit/memory.js`](../../modules/cork/src/emit/memory.js), [`emit/workspace.js`](../../modules/cork/src/emit/workspace.js) | The region and its loops share one access descriptor per instruction for the duration of emission. The planner keeps a window only when its accesses qualify for a combined check. Each entry shares its descendants’ store spans and adjusts their offsets. If planning runs short of workspace, the emitter checks accesses individually. The region function and its loop copies share the plan. Each function tracks its own frame deltas and which planned accesses it emitted. |
| Function layout | [`emit/region.js`](../../modules/cork/src/emit/region.js), [`wasm/encoder.js`](../../modules/cork/src/wasm/encoder.js) | The emitter records exits in the translation workspace. If the table cannot grow, later exits branch directly to the full epilogue. Once the stores and shared tails are known, it writes instruction spans and fixups in order. A hint at a fixup follows the inserted code. A whole function's locals are then numbered again, those its code names most first and those it never names left out ([`wasm/numbering.js`](../../modules/cork/src/wasm/numbering.js)). The module owns the finished bytes until encoding. The cache reads the body and records call offsets during that loan. |
| Encoder | [`src/wasm/`](../../modules/cork/src/wasm/) | Modules with the same memory limits, address and register widths, base globals, table and trap imports reuse packed types and imports. Each module can append declarations without changing that prefix. The section writer inserts lengths between spans and copies bodies directly into the final buffer. Space before the module lets the worker pack the store record in place. |
| Runtime | [`src/runtime/`](../../modules/cork/src/runtime/) | Everything around translation. `runtime.js` assembles it and runs regions (`run`, the host's notes); its parts are made over one state object (`state.js`, the settings in `settings.js`), each in a file of its own: the candidate queue (`queue.js`), forming batches under the engine thread's time credit (`forming.js`), the translation workers (`translators.js`, `translating.js` with its entries `translator.worker.js` and, with no emitter in JavaScript, `translator-rust.worker.js`), the worker that compiles functions ahead (`ahead-compiler.js`, its entry `ahead.worker.js`), the translation store's keys and lookups (`store.js`, its records in `cache.js`), where a new region stops at code other regions hold and at code that never ran (`translated-once.js`), publishing (`publish.js`), the modules translated code lives in and their eviction (`modules.js`), the published regions (`regions.js`), the variants a region is formed in (`variants.js`), dropping rewritten code (`code-writes.js`), relinks, merges, indirect call prediction and copies (`relink.js`) and the diagnostics (`diagnostics.js`). Beside them: what is read off a batch module's bytes (`module-bytes.js`), a step's regions cut out of one (`cut-module.js`) and a relink's functions taken out of the stored ones (`module-functions.js`, `stored-functions.js`), the entries, in rows of words in the run's spare pages, and their hash (`entries.js`), what each running region was formed of, a run of words there (`region-facts.js`), page flags (`pages.js`), the compiled modules the processes sharing a store share (`shared-modules.js`), and what the executors of one process share about code (`shared-code.js`). |
| Interpreters | [`src/interp.js`](../../modules/cork/src/interp.js), [`src/fast.js`](../../modules/cork/src/fast.js), [`src/emit-rust/run.rs`](../../modules/cork/src/emit-rust/run.rs) | The one in Rust, built into WebAssembly, runs what is not translated yet; the one in JavaScript is its reference in the tests, and cork's own machine runs on it. The one in C it took the place of ([`src/interp-wasm.c`](../../modules/cork/src/interp-wasm.c)) stays for its gate (`interp-c.itest.js`). A package has the first alone. |
| Instruction model | [`src/ir.js`](../../modules/cork/src/ir.js), [`src/ir-x87.js`](../../modules/cork/src/ir-x87.js), [`src/ir-simd.js`](../../modules/cork/src/ir-simd.js) | A slow, simple account of what each instruction does. The JavaScript interpreter runs on it, and translated code is checked against it. |

How cork sits in Bottlify (loading by URL, the executor contract in
[`engine.js`](../../modules/core/src/layers/cpu/engine.js), threads, the translation pool, several executors
of one process) is in [cork in the engine](../architecture/cork.md).

## Testing

```sh
npm test -w @bottlify/cork                  # unit tests and gates, a minute or two
npm run test:integration -w @bottlify/cork  # the suites over the corpus, and the gates
node modules/cork/bench/run.mjs             # the benchmark (bench/README.md)
node modules/cork/bench/micro/run.mjs       # what the benchmark does not cover, x86-64 too
node tools/bench/stand.mjs                  # the stand: the work recorded, and the speed here
node tools/bench/serve.mjs                  # the same stand as a page, for any browser
```

- **Instruction corpus** ([`src/x86-corpus.json.gz`](../../modules/cork/src/x86-corpus.json.gz), in the
  repository): short random instruction sequences from templates written from the Intel SDM, run on
  a real processor by [`tools/generators/x86-corpus.mjs`](../../tools/generators/x86-corpus.mjs), which makes it again
  with clang, lld and llvm-mc on an x86-64 Linux host. Each case goes through the decoder, both
  interpreters and translated code, and the result has to match the hardware; what is not compared,
  and why, is in [`src/testing/x86-corpus.js`](../../modules/cork/src/testing/x86-corpus.js), and
  the cases an engine still gets wrong are listed with their reasons in
  [`src/testing/x86-known.js`](../../modules/cork/src/testing/x86-known.js).
- **Float operations** ([`src/x86-floats.json.gz`](../../modules/cork/src/x86-floats.json.gz)): SSE's
  and x87's arithmetic over every pair of NaNs, infinities, zeros, denormals and range edges, and
  the conversions under each rounding, by the same processor (`--only floats` of the same
  generator), through the interpreter in wasm and translated code.
- **A browser's own engine** ([`x86-corpus.mjs`](../../tools/run/webkit-probe/x86-corpus.mjs)): both of
  these as a page, `node tools/run/webkit-probe/x86-corpus.mjs --serve`, for Safari on a Mac or any
  other: each case once, then its region called till the engine has compiled it at its best.
- **Sequence corpus** ([`src/testing/sequences-judge.js`](../../modules/cork/src/testing/sequences-judge.js)):
  generated chains of instructions run on the model and in translated code and are compared bit for
  bit.
- **The Rust against the JavaScript** (`emit-rust*.itest.js`): the regions of real programs and of
  seeded ones at 32 and 64 bits, by both emitters, byte for byte; whole programs by the Rust alone,
  with no module refused (`runtime/runtime64-rust.itest.js`). A module the engine calls invalid
  fails the test it is met in.
- **Gates**: every fast path has a slow twin, and the two are compared on generated programs.
  Translated against interpreted (`machine.test.js`), a worker's translation against one on the
  same thread (`runtime/translators.test.js`), the relink from the stored modules (`runtime/stored-functions.test.js`), a batch
  formed and published in parts against one formed whole (`runtime/forming-parts.test.js`), a
  process started again on the modules an earlier one compiled and the regions it formed against
  one making them (`runtime/run-shared.itest.js`),
  `lock`-prefixed instructions against the model (`emit/locked.test.js`), the corpus translated
  for a process's shared layout and run on its third executor against the hardware
  (`emit/corpus-shared.itest.js`), the corpus made for its process's range at 0 and run with
  the range past the RAM, every byte code that missed the range's place would reach set to all ones
  (`emit/corpus-placed-N.itest.js`), the corpus flat over a run with its data and stack in a frame
  elsewhere, each access left to the interpreter (`emit/corpus-away.itest.js`, a slice of it),
  long mode's alignment faults where a block tests a pointer once (`emit/aligned.itest.js`), and
  accesses off one sum of their registers at both ends of the memory
  ([`shared-bases.itest.js`](../../modules/core/src/layers/cpu/internal/shared-bases.itest.js)).
- **Region shapes** ([`src/region-shapes.itest.js`](../../modules/cork/src/region-shapes.itest.js)):
  what a worse region does to a program is only slower, never wrong, so the corpus gates cannot
  see it. This gate counts how each micro workload, 32-bit and x86-64, moves between its regions
  once warm (transfers, calls and returns that leave, jumps through the dispatch) and holds the
  counts to the ones recorded in `src/testing/region-shapes.json`, within each workload's own
  spread. A workload whose counts its run's timing decides is listed there with the cause and
  skipped. A change that moves shapes on purpose records them again
  (`CORK_SHAPES_WRITE=5 node --test modules/cork/src/region-shapes.itest.js`).
- **Predicted callees** ([`src/prediction-order.itest.js`](../../modules/cork/src/prediction-order.itest.js)):
  the callees an indirect call has formed into its region come from samples of where it went,
  and which samples a reading holds is the run's timing. The gate runs the micro workloads with
  such calls in slices of several lengths and holds each call to the same callees, named in the
  same order: the call finds its target among them by address, so the same callees are the same
  code.
- **The guest's own clock** (`clock: 'virtual'`, [settings](settings.md)): a run on it
  translates the same code however busy the machine is, which
  [`virtual-clock.test.js`](../../modules/core/src/layers/cpu/internal/virtual-clock.test.js)
  checks against a clock that jumps.
- **The stand** ([`tools/bench/`](../../tools/bench/)): the micro workloads on the guest's own
  clock, so each one's work (instructions, regions, every way between regions) is the same on any
  machine and in any browser, held to `tools/bench/expected.json`; its speed is the machine's,
  with the noise of its rounds beside it. The page runs it in a person's own browser;
  `npm run cdp:bench` runs the page in Chromium and holds its work to the record Node made.
  `tools/bench/build.mjs --arm A=REV --arm B=.` makes the page with two builds of cork as static
  files, run on a device several times over with B's speed against A's in each run; an arm's
  `,callTargets=off` runs with no predicted callees; `stand.mjs --space GIB` runs every
  checkout's 64-bit workloads in a space of so many GiB and the 32-bit ones in one of 2 GiB (cork's
  `spaceLayout`), one value a root where they differ (`--roots A,A --space 0,8`). A change that
  makes cork form otherwise records it again (`node tools/bench/stand.mjs --write`).

## Judging a change

Each stand answers one question, and a number from one is no evidence for another's. A change to
cork is accepted when it is still right, is no slower on 32-bit and on x86-64 code, and is faster,
smaller, simpler or holds less memory. It is judged in this order, the exact counts before any
time, each arm a checkout of its own (a worktree or a copy, never the tree being edited):

| Question | Run | How |
| --- | --- | --- |
| Is it still right? | `npm test -w @bottlify/cork`, `npm run test:integration -w @bottlify/cork` | Always, both. A change that reaches the core's cpu layer also runs `node --test "src/layers/cpu/**/*.test.js" "src/layers/cpu/**/*.itest.js"` in `modules/core`. |
| Did the 32-bit translation change at all? | `node tools/checks/emit-digest.mjs --check` | A change meant to keep it fails here if it did not. One meant to change it writes the digest (`--write`) and raises `CACHE_VERSION`. |
| Did translations grow? | `node tools/checks/check-emit-density.mjs` | The wasm bytes a guest byte takes, both widths, accesses through the frame table. Fails past 0.2 % either way; `--write` keeps a gain. Fewer wasm bytes can be more machine code (a helper's call spills what is live): compare V8's code sizes too. |
| Do regions still move between each other as recorded? | `region-shapes.itest.js` (in the integration run), `node tools/bench/stand.mjs --work` | A change that moves them on purpose records both again (`CORK_SHAPES_WRITE=5`, `stand.mjs --write`). |
| What does translated code cost to run? | [`tools/translator/run-count.mjs`](../../tools/translator/run-count.mjs) `--qemu DIR --root BASE --root NEW` | Exact: machine instructions an iteration of each micro workload, 32-bit and x86-64 (the default `--bits both`, 100 warm, 20 counted). Read each workload's ratio, not only the geometric mean; the square bracket is what one of the guest's own instructions cost, and the last line the workloads by it, the dearest first. |
| What does a whole program's code cost once it has settled? | [`tools/translator/pe-count.mjs`](../../tools/translator/pe-count.mjs) `--qemu DIR --root BASE --root NEW --variant x87 entities spread` | Exact, and closed from the machine's time: machine instructions for each of the guest's own in a window of one run of a PE benchmark workload as the app runs it, so what the runtime does over a long run (callees formed in by their samples) is in it. One tree twice gives the same figures. `--causes` on a recorded stretch says what the instructions are for. |
| What does translating cost? | [`tools/translator/emit-count.mjs`](../../tools/translator/emit-count.mjs) `--qemu DIR --root BASE --root NEW` | Exact. Judge by the work, V8's own compiles apart; the price list says where the cost moved. Same wasm bytes unless the change meant otherwise. |
| What machine code does a form become? | [`tools/translator/cork-asm.mjs`](../../tools/translator/cork-asm.mjs) | With `--runner` a node whose V8 is the browsers' (node 22's is older and spills where they do not); arm64 through an arm64 node under `qemu-aarch64`. Its static weighing is a model: compare arms, never absolutes. |
| What does it cost on an arm64 host? | `run-count.mjs` or `pe-count.mjs` with `--arm64 NODE` | Exact as on x86-64: an arm64 build of node under `qemu-aarch64` (built with plugins), its count V8's arm64 code. `--node-flags --no-wasm-bounds-checks` is V8 as it is on macOS, where a store past the memory is left to the fault. Judge arm64 by this, not by cork-asm's model. |
| What does a module hold in memory? | [`tools/translator/module-memory.mjs`](../../tools/translator/module-memory.mjs) | `node --expose-gc`, with each of the three flag sets its comment names. |
| Is it faster on this machine? | `node tools/bench/stand.mjs --roots BASE,NEW` | Ten runs on a quiet machine, alternated; one run's rounds vary by a fifth. Only to confirm what the counts said. |
| Is it faster on a person's device? | `node tools/bench/build.mjs --arm base=REV --arm new=.`, then the page (`serve.mjs --dir OUT`) | Five runs on the device; `--check` with `CDP_TEST_CHROME` holds the page's work to the record first. |
| Is everything else still right? | the full set in the repository's rules | Before anything goes to main. |

Nothing else runs beside a timed run on the same machine (a count does not depend on the load),
and no source of an arm is edited while a suite runs from it. A result that did not pay goes into
[`roadmap/negative-results.md`](../../roadmap/negative-results.md) with its numbers.

Plain ES modules with JSDoc, tests on `node:test`. Licensed MPL-2.0.
