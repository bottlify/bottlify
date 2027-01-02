# The program's side of Direct3D 10 and 11 in Rust

Status: pieces 1 and 2 are done, the rest is a plan (2027-01-02). By the code, over next-set e994a4cf94. The side that draws is
[`d3d10-core`](../modules/core/src/layers/graphics/d3d10-core/README.md) and not this page's.

## How a call goes today

1. The program's own code writes a record into the device's ring (`seam/d3d10-inguest.js`).
2. The engine's thread reads the ring in JavaScript at the next call it has to answer (`seam/d3d10-ring.js`,
   `d3d10/commands.js`): what it binds is laid by a walk in Rust (`d3d10/bound.js`), and `d3d10/device.js` answers the
   program and draws nothing.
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
2. **What is bound, by the records.** Done ([`bound.js`](../modules/core/src/layers/graphics/d3d10/bound.js) over
   [`bindings-rust`](../modules/core/src/layers/graphics/d3d10/bindings-rust/lib.rs)): one walk lays the 31 calls of
   the ring into a flat block of words, and counts the draws for the queries. A block is a context's: the immediate
   one's, a deferred one's, a context state's, a command list's start. The setters no record carries and the getters
   are JavaScript over the same block: a program calls them seldom, and a getter hands out objects. A record, its
   objects found with it: 77 to 93 ns for Direct3D 10 and 129 to 145 for 11, 155 to 180 and 200 to 226 in JavaScript
   (medians of 9, six runs on a shared machine; 701 records of 100 draws, node 24.24.0, 32 bits). Finding the objects
   is 45 to 59 of it, the walk 17 and 27. Not measured in a game. Out of the package: `pipeline.js`, the gate's
   reference now (`pipeline.fixture.js`). The side that draws keeps a deferred context's bindings there too.
   `stateblock.js` and `slot-calls.js` stay: the first is the program's getters and setters called in turn, the second
   holds a call's count to its slots before the program's memory is read by it. The records are read where the
   program's routines wrote them. An object is still found by its pointer in JavaScript: what is sent to the graphics
   thread wants it too, until piece 5.
3. **Resources**: the pages a buffer's unmap names held and read in place, not lent and copied; descriptions, Get*,
   Map and Unmap over `resources-rust`. Out: `resources.js`, and of `render.js` what the recording side has of it. It
   wants a pool of the run's memory that grows, and storage whose pages may be away.
4. **States, shaders, queries, creation**. Out: `states.js`, `queries.js`, `device.js` on this side.
5. **The run goes to the core as it lies**, and `replay.js` has nothing of Direct3D 10's calls in it.

## Rules

- **A count of references** is a word of the program's, and only the engine's thread takes it through zero
  ([one count](d3d-device-in-rust.md#one-count-of-references)). Direct3D 10 keeps nothing alive by a binding but the
  rasterizer state: what is bound is looked at when it is asked for, not at each draw.
- A record names an object by the program's pointer. The table from it to a number is one, for this side and the core.
- The gate: `remote/replay-contract.itest.js` and `seam/d3d10-ring.itest.js` with Rust in the place of the JavaScript, each
  answer compared. What the crate has not is refused by name.
