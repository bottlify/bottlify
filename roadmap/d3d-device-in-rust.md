# The Direct3D device's state in Rust, as the program's side of one ring

Status: plan, nothing wired, 2027-01-01. Judged by reading the README of
[`d3d-device-rust`](../modules/core/src/layers/graphics/d3d-device-rust/README.md) and its entry, not every
line of its 15,783 of Rust, and by what is measured below. Its own gates pass here, 118 of 118, both widths.
It goes with [`one-ring-d3d9.md`](one-ring-d3d9.md).

## The answer

**Yes as the one owner of what the program is answered, no as the road a draw goes by.** The records of the
ring stay the road: the graphics thread reads them itself, and its core in Rust keeps the state it draws
with. The device crate takes the same records on the engine's thread, and only when a call asks: a getter, a
state block, a lock, a creation. No draw is made twice then, and no JavaScript goes over a record.

Measured (node 24.24.0, memory of 32 bits, four runs, each the median of 9 rounds, one device):

| call | cost |
| --- | --- |
| SetRenderState | 37 to 53 ns by the checked entry, 38 to 42 by the raw one |
| SetStreamSource | 112 to 117 ns, once 220 |
| a draw as a record of its own (`record89`), over a buffer of 64 KB | 5.1 to 5.2 us, 142 KB written |
| the same over a buffer of 2 MB | 183 and 198 us, 2.2 MB written |

Such a record holds the whole state and every byte of what is bound, and is right for a gate. 2,400 draws a
frame would write 340 MB. Receipts (`submit`) have up to 64 places, hold the same records and are confirmed
in order, by one thread: they fit a readback or a query, not a frame.

## What it takes the place of

| today, JavaScript on the engine's thread | lines | then |
| --- | --- | --- |
| `d3d9/device.js`, `d3d8/device.js`, `d3d7/device.js` | 12,644 | state, checks, resources, references, Reset: the crate. Its calls of a renderer stay a narrow glue |
| `d3d9/stateblock.js`, `d3d8/stateblock.js` | 1,035 | the crate |
| `d3d8/owed-states.js`, the walk's laying of states | 592 | gone: the crate lays a run of states at once, there is no device to spare |
| `remote/replay.js`, for these versions | part of it | gone with the second playing; what crosses stays |
| `d3d8/render.js` | 14,979 | not by this crate: it is the renderer, which `d3d9-core` stands for. It goes with the JavaScript renderer |

## What it has not, and has to have before it is wired

1. **An entry for a run.** Each call is one crossing from JavaScript. It needs `play(run, from, to)`: our
   records, our slots, draws passed over but for what a draw by pointer unbinds, stopping at one it refuses.
   Without it nothing is won.
2. **Room for a game.** 4,096 objects for all devices, and 512 KB of shaders and declarations, both fixed.
   Call of Duty 4's count is not measured; a program past either is refused. The rooms have to grow.
3. **One count of references.** The crate keeps its own. The guest's AddRef and Release count in words of
   the guest's (`createCountCells`). Two owners would part: it has to count in those words.
4. **Storage as we have it.** One window of the program's memory, and a buffer's spares in one piece with it.
   Ours lie apart and a page may be closed or away. It takes no page fault and pins nothing.
5. **What it says itself it has not**: COM, windows, modes, pacing, cursors, readbacks. They stay in the
   seam and the glue, as calls with an answer.

## The table by pointer

It is the joint. `seam/ring-names.js` gives an object's number for a pointer; the crate has a number of its
own, with a generation in it, that a dead object's cannot pass for. So the table keeps the crate's number
beside the pointer, and both readers, the crate and the graphics thread, name an object by the same word. An
entry goes as the publisher forgets the pointer, which is when the crate's row ends.

## In what order

One switch for all of it, and each piece takes out the JavaScript it stands for in the same change. The
gate is one: the seeded programs of `replay-contract.itest.js` and the seam's contract gates, the crate in
the place of the JavaScript device, every answer and the block the guest reads compared.

1. The five gaps above, in the crate alone, each with a test. Here it is known whether it can be.
2. **State**: states, transforms, lights, constants, blocks. Fed by the run, read by getters and `ringState`.
3. **Objects and bindings**, with the count and the table. `owed-states.js` goes.
4. **The graphics thread reads the ring** ([the last step](one-ring-d3d9.md#the-last-step-the-worker-reads-the-ring)).
   It can be here and not at the end: after 3 nothing on the engine's thread needs a draw. This is where
   the frame gains; 2 and 3 alone may cost what they save.
5. **Resources**: locks, copies, surfaces of DirectDraw. Then the devices' life: Reset, Present, queries.
6. Direct3D 9 goes first, 8 with it where the records are the same, 7 after.

**Where it stops.** At 1, if the count of references cannot be one without a crossing a call. At 3, if the
engine's thread is no faster in Call of Duty 4 and Crysis with 4 tried beside it. At 4, by its own rule: most
of the draws from buffers that go back to being lent.
