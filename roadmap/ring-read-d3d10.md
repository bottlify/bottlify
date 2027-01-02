# The worker reads Direct3D 10 and 11's ring, and the engine stops playing it

Status: plan, no code. 2027-01-02. What is read off the code is said as it is; a number is measured, with
its conditions, or said to be a guess. The words, the places and the order between the two threads are
[`ring-read-in-place.md`](ring-read-in-place.md)'s, which Direct3D 7 to 9 follow already; here is only what
Direct3D 10 and 11 add.

## What it is for

The engine goes over each run of the ring before the graphics worker does. In Crysis, 64 bits, that was
91 thousand plays and 25 s of a run of 285 s (the stand, one run, before copies went into the ring). In a
program of 2,000 Direct3D 11 draws a frame, each with constants mapped and updated, the engine's thread was
busy so (`tools/fixtures/d3d11-frames-program.mjs`, 32 bits, V8's profiler, 8 s, one run, other tests on the
machine: shares, not times):

| of the engine's thread | share |
| --- | --- |
| recording the run for the worker (`remote/`, `seam/`, `d3d8/commands.js`) | 20 % |
| the engine's own device: bindings, buffers' bytes (`d3d10/`) | 16 % |
| of both, finding objects by their pointers (`commandObjects`, `objectAt`, `list`, `listed`) | 13 % |
| copying runs and the bytes beside them (`putRows`) | 3 % |

So **reading in place alone saves the copy, some 3 %**. What is worth having is the last step, in which the
engine goes over the ring no more: up to a third of its thread in this program. Not measured in a game.

## What is ready

- The reader (`createCommandReader`) is one for all, and Direct3D 10's block has the same words
  (`SHADOW.READER`): `farRead` and it makes the hand (`createRingHand`).
- The words on the wire (`RING.LIES`, `RING.THROUGH`), the comparison, the end of a ring, the worker a round
  behind: none knows which API it is.
- The core in Rust takes a run as words from a byte to a byte (`d3d10-core/live.mjs`, `commands`), so it
  plays a view of the run's memory as it plays a copy.

## What is in the way

1. **A run is not one call.** Copies, and since 2027-01-02 a query's begin and end, have no slot in the
   table, so the host cuts the run at each and makes it by its object's method (`seam/d3d10-ring.js`,
   `apart`). `ring.lies()` says where the whole run
   begins, not its part, and a part cut from a span has no hand. Either the hand is told of parts, each with
   its own beginning, or copies get slots, which both walks then have to know: the engine's since
   2a9ffa2345, the drawing core's not. Parts first, as the smaller step; slots before the last.
2. **The ring is 64 KB**, Direct3D 9's 1 MB, and 2 MB read in place. A worker a round behind leaves every
   call to the host, each a crossing. Bytes a frame in a game: not measured; the comparison counts them.
3. **An update's bytes lie in the ring**, up to a whole buffer. The worker has to have them copied before it
   says the run is read through. It says so after the run today; that none is kept longer is for the gate.

## What the engine needs of a run

| of a record | who needs it | instead |
| --- | --- | --- |
| objects' pointers as numbers | the worker, for every call that names one | the worker's own table by pointer, as Direct3D 9's plan has: an entry as an object is made, taken out at the place it is let go of at |
| what is bound | the getters (`VSGetConstantBuffers` and on), `ClearState`, a context's state put aside | the engine catches up when one is asked: it goes over what it has not, which has to be there still |
| what is bound | an object's life: one let go of and bound lives on | let go of at a place: no record before it names it unread |
| what is bound as a target | a shader's view of it is unbound, and said | the worker does the same walk; only a getter sees it here |
| `Buffer.Unmap`: the storage the buffer is on | what is lent, the count of moves played (`PLAYED`), a later map on the host | the block has it (`CURRENT`); `PLAYED` is the worker's; nothing is lent once a storage waits for its place |
| `UpdateSubresource` | bytes kept on the host for a buffer that has them | which buffers do in a game is not measured; those keep the engine's walk |
| copies | the same bytes, and a staging resource's | the same |
| draws counted | pipeline statistics | the worker counts |

**The getter is the hard one.** The ring is cleared as it is read, so the engine cannot catch up later. Three
ways: the guest's routines keep what they bind in a block of their own, and the getters are answered there
(costs each call some stores, and ends the crossing of a getter as well); the worker's bindings are asked
(a wait each time); the worker leaves what is bound in the run's memory at each run's end, and the engine
waits for the place. The first is what Direct3D 9's block does, and is proposed.

## In what order

1. **Compare.** The hand for Direct3D 10, told of parts; the copies go as ever. The gate: seeded programs of
   both widths with copies between draws, a ring that starts over, a worker that stands. Then a game.
2. **In place.** No copy of a run; the ring as long as the comparison says it has to be.
3. **Slots for copies**, in both walks. A run is one call again.
4. **Bindings in the guest's block**, and the getters answered from it. Useful alone: those crossings go.
   Built first, 2027-01-02 (`BOUND10`, `seam/d3d10-ring.js`): the stages of shader model 4, the input
   assembler, the rasterizer and the output merger. Not in it: stream output, hull, domain and compute
   stages, constant buffers' windows, which the routines do not carry.
5. **Objects by pointer in the worker**, let go of at a place.
6. **The engine goes over the ring no more**, but for devices that have bytes on the host. Until a gate has
   both ways the same, one run plays as today beside it and compares.

Steps 1 and 2 are a day's work at the most, by guess; 4 to 6 are each larger than both, and were not
counted. Each is worth merging by itself but the fifth.

## Open

- Which calls of a game the plays are for: the report has them by name (`playedFor`, `seam/d3d10.js`). To be
  read from a run first: fewer calls that reach the host may pay before step 6 does, as copies did.
- Buffers' DISCARD and NO_OVERWRITE by place are another's work, under way (`seam/d3d10-ring.js`,
  `moveOnto`): `PLAYED` goes up only for the oldest storage left, as the guest counts them in order.
- Not in the ring: Direct3D 11's deferred contexts; the begin and end of a timestamp and of the disjoint
  query around it, whose answer is the moment of the call; an answer asked for (`GetData`), which plays
  the ring first.
