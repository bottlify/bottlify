# The translator's runtime in the emitter's wasm

**Status: not taken, measured 2026-12-25.** Step 0 below was asked of Doom 3 and System Shock, on
Chrome 159, 4 cores, one executor (5043988b6, sampled): `publish.js`, `relink.js`, `store.js` and
`code-writes.js` together make 8 and 9 % of the engine thread's garbage, 13 and 14 % without boxed
numbers, and hold 6 and 10 % of its live heap. That is not most of it, which was the condition.
Worth asking again if those shares grow. The rest was made by reading and counting.

## Why

The emitter in Rust ([rust-emitter.md](rust-emitter.md)) takes the translation workers' work. What an
executor keeps of its translated code - which regions there are, where they are entered, which pages
they lie on - is JavaScript on the engine's thread and on every executor's, and stays there whatever
the workers become.

## What each part is

Lines are code without comments. "Lists" are the lines that make a `Map`, `Set`, `WeakMap` or
`RowList`; "engine" those that call the WebAssembly API, a table or an instance's exports.

| Part | Lines | Lists | Engine | Where its data lies today |
| --- | --- | --- | --- | --- |
| `entries.js`, `candidates.js`, `region-facts.js` | 937 | 2 | 0 | words in the run's memory already |
| `summary.js`, `record-words.js`, `batch-rows.js`, `first-rows.js` | 849 | 5 | 0 | words; the summary is written by the Rust too |
| `cache.js`: keys and packing | 404 | 3 | 0 | bytes, and text for keys |
| `publish.js` | 929 | 8 | 0 | an object a region (`RegionRecord`), a `Set` a page |
| `code-writes.js`, `pages.js`, `shared-code.js` | 1,086 | 6 | 0 | flags in shared memory; what is dropped in `Map`s |
| `queue.js`, `forming.js` | 775 | 5 | 0 | words and objects |
| `variants.js` | 537 | 9 | 0 | `Map`s by entry and top |
| `relink.js` | 1,099 | 17 | 0 | objects made for each choice |
| `store.js` | 1,184 | 13 | 1 | promises, objects, the cache's API |
| `modules.js` | 596 | 14 | 14 | instances, and what holds them |

## What must stay JavaScript

- `WebAssembly.Module`, `compile`, `Instance`, `Table.set` and `grow`, an instance's exports and
  globals: `modules.js`, whose objects no words can hold. It would keep a module's number, and the
  rest would know it by that.
- Messages to the workers, promises and turns of the event loop: the ends of `translators.js` and
  `store.js`.
- The store's reads and writes, which are Cellar's API. Its keys and packing are not.
- Entering a region. The run loop calls a function object. `enterRegion` can go through the table
  by an index instead, but today only where the runtime has a doorstep (`doorstep` in `modules.js`); the row's function
  (`fns` in `entries.js`) has to go before the entries can.

## The crossings a batch would leave

A batch is up to 32 regions (`batchRegions`). A region can be entered from the guest once its row is
in the hash, so its function must be in the table before that. Hence three calls, not one:

1. **Ask:** the wasm picks the candidates and writes the request; JavaScript posts it.
2. **Judge:** the answer is there. The wasm checks each region against what was written, closed or
   changed since, and answers a list: function number, table index, or dropped and why.
   JavaScript instantiates the module, then reads one export and sets one table cell a region.
3. **Enter:** the wasm writes entries, pages, flags and records. JavaScript clears the table cells
   of the regions this let go, from a list.

So 3 calls a batch, and one export and one `Table.set` a region at most, which are there today.
Outside a batch: one call where a write is found in code (with the list of cells to clear), and one
for each address the run loop asks about. That last is the hot one: `entryOf` is asked before each
turn. It reads words, so JavaScript can keep reading them; only their writer moves.

## In which order

Each step lands alone, off by default, with the JavaScript beside it and a gate that runs seeded
programs down both and compares the entries, the flags and the records.

0. **Measure first.** The engine's thread sampled by site over a load, two games, two runs an arm:
   which of the parts above make the garbage and which hold the heap. If `publish.js`, `relink.js`,
   `store.js` and `code-writes.js` together are not most of it, this plan is not worth its cost.
1. **Records as rows, still JavaScript.** `RegionRecord` has 44 fields, and its links
   (`module`, `held`, `replaces`) are objects. As rows of words with numbers for links it can be
   read by either language. It is the largest step, pays by itself in heap, and is needed by all
   that follow.
2. **Publishing:** judge and enter. Its reads are words by then, and it is called once a batch.
3. **Writes into code:** it drops what step 2 publishes, over the same rows.
4. **Keys, packing and the summary** of `cache.js`. The Rust has the summary already.
5. **The queue and `variants.js`,** once the first batch is formed on a worker and the engine's
   thread forms nothing itself.
6. **Relinking last, or not.** It is choice more than work, the most lists, and rules still changing.

## What could make it not worth it

- Each executor has its own table and its own instances, so it needs its own instance of the wasm
  and room for its rows. The code is one module; the rows are in the guest's memory either way.
- The emitter's bytes are 565 KB and an executor would load them for the runtime alone.
  Two modules from one source tree may be right.
- Two threads never write one row today, but workers read them as they change (`held-reader.js`).
  The Rust must write in the same order, with the same fences, which no gate on one thread shows.
- Steps 2 and 3 are where a mistake runs stale code. A gate comparing tables is not enough: it
  needs programs that write their own code, on several executors.
