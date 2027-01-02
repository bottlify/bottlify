# The program's side of Direct3D 10 and 11 in Rust

Status: plan, nothing joined but its first cut (2027-01-02). By the code, over next-set 5e3f2f2bb6. The side that draws is
[`d3d10-core`](../modules/core/src/layers/graphics/d3d10-core/README.md) and not this page's.

## How a call goes today

1. The program's own code writes a record into the device's ring (`seam/d3d10-inguest.js`).
2. The engine's thread reads the ring in JavaScript at the next call it has to answer (`seam/d3d10-ring.js`,
   `d3d10/commands.js`) and makes each call on `d3d10/device.js`, which keeps what is bound and draws nothing.
3. `remote/replay.js` sends the run on, and the graphics thread makes the same calls again.

So 2 is there for what the program may ask: a getter, a state block, a count of references, a query. The core can take the
ring's records as they lie (`drawing.ring`). Nothing else of step 2 is needed for a picture.

## What the crates cost as they are

`device-rust` and `resources-rust` hold themselves to the JavaScript and are right; they were not made for a hot call. Each
call of the device sums its header, every object in its table and what is bound. Nanoseconds, node 24.24.0, 32 bits, a cloud
machine with nothing beside, each the median of 9, two runs; 32 constant buffers made:

| | JavaScript, no renderer | Rust, a table of 64 | of 2,048 |
| --- | --- | --- | --- |
| a constant buffer set | 32 | 5,660 to 5,690 | 16,940 to 17,643 |
| a topology set | 28 to 30 | 5,159 to 5,176 | 16,411 to 17,026 |
| a draw | 64 to 66 | 15,214 to 15,222, 6,292 bytes written | 39,903 to 40,884 |
| Map and Unmap of a buffer, discarded | not measured | 1,318 and 2,190 | 1,349 and 1,335 |

2,000 draws with five settings each would take some 250 ms a frame (counted from the table, not measured). A device and a
table of 2,048 take 1.7 MB. So `device-rust` is not joined as it is: it is the reference of what follows, and its rules are
taken from it. `resources-rust` can be: a Map is asked hundreds of times a frame, not tens of thousands.

## The pieces, each with the JavaScript it takes out

1. **A draw looks at nothing it does not need.** Done: 590 ns to 30 with 28 objects bound. It is JavaScript, and goes with 2.
2. **What is bound, by the records.** The walk is there, not joined
   ([`bindings-rust`](../modules/core/src/layers/graphics/d3d10/bindings-rust/lib.rs)): it lays the 31 calls of the ring
   into a flat block of words, with no sum and no second record, and counts the draws for the queries. A record: 17 ns for
   Direct3D 10 and 27 for 11, 135 to 137 and 167 to 170 in JavaScript (701 records of 100 draws, node 24.24.0, 32 bits, two
   runs). It gives the host two lists: the records that are the host's too (a buffer's unmap, whose pages are to be held, and
   an update), and the objects nothing holds any more. Still to come: the setters no record carries (the hull, domain and
   compute stages, views written through, streams out, constant windows, predication), getters, state blocks and lists over
   the block, and rows that grow. Then out: `pipeline.js`, `slot-calls.js`, `stateblock.js`, step 2 for what is set.
3. **Resources**: descriptions, Get*, Map and Unmap over `resources-rust`. Out: `resources.js`, and of `render.js` what the
   recording side has of it. It wants a pool of the run's memory that grows, and storage whose pages may be away.
4. **States, shaders, queries, creation**. Out: `states.js`, `queries.js`, `device.js` on this side.
5. **The run goes to the core as it lies**, and `replay.js` has nothing of Direct3D 10's calls in it.

2 before 3, as it is where the frame is: each record is decoded and made in JavaScript. Which share of the engine's thread
it takes in a game was not measured here, and is to be before the piece is begun.

## Rules

- **A count of references** is a word of the program's, and only the engine's thread takes it through zero
  ([one count](d3d-device-in-rust.md#one-count-of-references)). Direct3D 10 keeps nothing alive by a binding but the
  rasterizer state: what is bound is looked at when it is asked for, not at each draw.
- A record names an object by the program's pointer. The table from it to a number is one, for this side and the core.
- The gate: `remote/replay-contract.itest.js` and `seam/d3d10-ring.itest.js` with Rust in the place of the JavaScript, each
  answer compared. What the crate has not is refused by name.

**Where it stops.** At 2, if a walk in Rust takes no less of the engine's thread than the JavaScript in Crysis and System
Shock.
