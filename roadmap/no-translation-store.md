# Without the translation store

**Status: a plan, no code.** *2026-12-26.* Under `emitRust: 'alone'` a run keeps no translations
already (`decisions.md`, A363). This is what leaves the tree once that holds for every run, and what
has to stand in its place first. Lines are those of the files as they are, comments and all.

## What waits

- A phone: not measured without the store.
- 64 bits: the Rust does not emit them yet, and the JavaScript emitter, dearer a region, still
  has a use for a record.
- Whoever runs with `emitRust` unset: the store goes with the JavaScript emitter, not before it.

## What goes whole

| File | Lines | What it is |
| --- | --- | --- |
| `cork/src/runtime/stored-blocks.js` | 182 | the store's map of blocks to regions |
| `cork/src/runtime/shared-modules.js` | 285 | compiled modules kept for the next runtime by their store key |
| `cork/src/runtime/record-frame.js` | 967 | a record's frame and its compression |
| `cork/src/runtime/stored-functions.js` | 177 | a relink's functions out of records |
| `cork/src/runtime/module-functions.js` | 318 | the same, off a module's bytes; `stored-functions.js` alone reads it |
| `cork/src/runtime/cut-module.js` | 218 | a few regions cut out of a stored batch |
| `core/src/layers/cpu/internal/translation-store.js` | 1223 | the store over the run's cache, and the seed |
| `core/src/layers/cpu/internal/store-relay.js`, `store-link.js`, `store-writes.js` | 938 | the store across threads and processes |
| `core/src/process/directory-translation-store.js` | 51 | a store in a folder, for tools |

4,359 lines, and the tests that are theirs alone.

## What goes in part

- `store.js` (1,729): keys, records, look-ups, asks ahead and `relinkedElsewhere` go. What forms a
  region once more by what is known of it is to be told apart from them first.
- `cache.js` (641): packing and `CACHE_VERSION` go. `moduleDigest` and what `batch-rooms.js`,
  `built-module.js` and `emit-jobs.js` take of it are to be looked at one by one. `record-words.js`
  stays: a batch's rows are read by it.
- `publish.js`, `relink.js`, `translating.js`, `forming.js`, `modules.js`, `state.js`: the puts, the
  waits for a record (`relinkWaits`, `STORED_BACK_MS`), hits, the worker's answer to `from`.
- `shared-code.js`: `formingElsewhere`, and the word by which one executor relinks for all.
- `app.js`, `beside.js`, `process.worker.js`, `executor.js`, `executor.worker.js`, the cpu layer's
  `module.js`: the opening of a store, the lock by the bundle's name, its handlers and accounts.
- `storage-budget.js`: the kind `translations`. The part that lets old ones go stays for as long as
  a browser may hold them: `forget` in `run-cache.js` for this layout, the folders for those before.

## Settings

Go: `store`, `bundleId`, `cacheVersion`, `sharedModuleBytes`, `sharedCharge`, `sharedWholeBytes`,
`sharedModulePart`, `cutStored`, `moduleBytes`, `formingMarkMs`, `summaries`, `traceStore`, and
`translations` in `cache.hotMost`.

**`cork.config.store` given by the page's owner goes too, as a break in the contract.** It is public: a
`TranslationStore` of one's own, with its type in `engine.js` and its row in
`docs/core/configuration.md`. So is `clearTranslations` (`storage.js`). Both go in a new version, with
a line in what changed. Whoever passes a setting that is gone is to be told, and is not today:
`runtimeSettings` takes any key and says nothing of one it does not know. That check is one for
every key, and comes before this.

## The bundle's translations

A `.btl` may carry a seed (`translations` in its index). Go: `packSeed`, `unpackSeed`, `seededWith`,
`exportTranslations`, the event `bundle-translations`, the part of `bundle-mount.js` that reads the
seed, the writing in `bundle-node.js` and `make-btl.mjs`. Stays: reading an index that names one, and
passing over it, for bundles made before; `format.js` and `bundle-saved.js` know where it lies. A
first start on a machine then has no translations ready: not measured against a seeded one.

## What rests on it past the start

1. **Code let go comes back from it.** `evictCold` and the tab's limit let modules go because the
   store has them. Without it such a region is formed and emitted again, which costs less than
   feared (measured below).
2. **A relink takes functions from records.** Without them the Rust forms and emits each region
   again, which `relinkJob` already asks for; a region whose hash differs stays where it is.
3. **Executors take each other's code from it.** Without it each makes its own: `vcthreads` on
   three was no slower, a game's threads were not measured, nor the memory of the second copy.
4. **Processes too.** An installer that starts one program again and again translates it each time
   (measured below).
5. **Which region a block belongs to** (`stored-blocks.js`): code met in a region's middle forms that
   region, so that its record answers, and not another beginning there. Without records it answers
   nothing; whether knowing the regions of an earlier run was worth anything apart was not measured.
   No list of regions to make ahead of their first call was found resting on the store.
6. `docs/core/configuration.md` says the number of executors a bundle opened is kept in the store.
   No code that keeps or reads it was found: the sentence is wrong today, store or none.

## Measured

`emitRust: 'alone'`, `hotThreshold` 2 for the first, Node 24, one executor, a 4-core VM, 2be8533e94.
No game: made programs, so the shares are theirs. *2026-12-26.*

- **A program that starts another, twice** (`textforms.exe`): the second child made 246 and 254
  regions, 222 and 226 of them the first's over again; with a store it made 1 and 3. **Six times**, three
  runs each, by turns: 3.51 to 3.67 s in all without a store, 3.58 to 4.11 with; the Rust worked 879
  to 950 ms on the workers against 382 to 519.
- **Two halves of a program by turns** (400 functions, 12 turns), a module let go after 60 ms of work
  without a run: 393 to 396 regions let go, 383 came back. Made again: 82 to 103 ms of the Rust in
  the run against 55 to 79 with a store, the run 2.73 to 3.02 s against 2.69 to 2.91; nothing let go,
  2.42 to 2.49.
- **The same, 6 turns, under a ceiling its code does not fit** (`cacheBytes`; 490 KB of code, some
  1.9 s with none): at 420 KB 2.85 to 3.00 s without a store, 4.13 to 5.47 with; at 350 KB 3.09 to
  3.18 against 24.0 to 26.8. A store gives a region back at once and another goes for it: 50,000 to
  57,000 times. That is a fault of the ceiling with a store, there today where one is set.

## Tests, tools and pages

- Theirs alone: `stored-*.test.js`, `cache.test.js`, `record-frame.test.js`, `cut-module` and
  `shared-modules` tests, `translation-store`, `store-relay` and `store-link` tests,
  `back-again.itest.js`, `executors-store.itest.js`, `shared-translations.itest.js`,
  `bundle-seed.itest.js`.
- To be kept with another claim: `executors-functions.itest.js` (each makes its own, both right),
  `executors-relink.itest.js`, `held-modules.test.js`, `translated-once.test.js`.
- Tools that read records: `live-wasm`, `live-modules`, `module-owners`, `overlap`, `wasm-record`,
  `external-bytes`, `region-garbage`, `emit-stages`, `launch-probe`, `install-watch`. The first five
  have nothing to read then; the rest lose a part.
- Pages: `docs/architecture/` (`cork`, `graph`, `hello-world`, `owners`, `startup`, `storage`,
  `threads`), `docs/core/` (`api`, `configuration`, `limits/processes`), `docs/cork/` (`README`,
  `settings`, `source`).

## In what order

1. A phone, still to be measured.
2. The bundle's seed, which nothing else rests on.
3. The records in cork, with the relink by forming again as the only road.
4. The store in core, its relay and its settings, the public option among them.
