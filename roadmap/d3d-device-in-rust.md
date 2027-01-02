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

1. **An entry for a run.** There since 2027-01-02 for Direct3D 7, 8 and 9 (`play`): 28 ns a record, 11.9 us for a run
   of the bench, some 0.4 ms of a frame. It leaves targets, copies and dirty rectangles to the host yet.
2. **Room for a game.** There since 2027-01-02: rows, pages and ranges are laid out twice as large where a
   creation finds none free, to 65,536 objects (`larger`, `grow`). Call of Duty 4 made 841 textures and 675
   pixel shaders in 125 s of play, on one thread of two; how many live at once is not measured. State blocks
   and DirectDraw's rows do not grow yet.
3. **One count of references.** The crate keeps its own. The guest's AddRef and Release count in words of
   the guest's (`createCountCells`). Two owners would part: it has to count in those words, and
   [can](#one-count-of-references).
4. **Storage as we have it.** One window of the program's memory, and a buffer's spares in one piece with it.
   Ours lie apart and a page may be closed or away. It takes no page fault and pins nothing.
5. **What it says itself it has not**: COM, windows, modes, pacing, cursors, readbacks. They stay in the
   seam and the glue, as calls with an answer.

## One count of references

Status: what it rests on is held by a test of the engine as it is (`getters-contract.itest.js`, "only the
host takes a count to zero"), 32 bits, one thread, 2027-01-02. The crate can keep a count so (`countAt`,
`count.itest.js`), a second thread moving it meanwhile, both widths. Nothing is wired.

**It can be one.** The count stays where the program's AddRef and Release move it, a word of guest memory
(`createCountCells`). The crate keeps its address in the object's row and no number of its own. What the
device holds (bound, recorded, in a state block) stays the crate's own word, `HELD`.

Why nothing is missed, for an object with no owner: the routines (`COUNT_CODE`, `bridge/internal/vtable.js`)
go to the host at a count of 0 and at the last Release, and so does a getter of what is bound
(`boundGetterCode`). So another thread's guest code may move the count, but only the host takes it to zero
or from it. The crate asks nothing else of it: whether it is zero, as a binding goes or a Release comes.

**But it has to move the word too, not only read it.** An object of Direct3D 9 that the device owns, a back
buffer, crosses zero in the guest, and the routine then moves the device's word with it (Direct3D 8's has no
such word, and goes to the host). The first
reference to any object takes one on the device as well. So the crate moves the device's word by
compare and exchange, as the routines do, and never by a store.

| the program | count | `HELD` | the device's count | made by |
| --- | --- | --- | --- | --- |
| CreateTexture | 1 | 0 | 2 | the host |
| AddRef, Release | 2, 1 | 0 | 2 | the guest |
| SetTexture, a record of the ring | 1 | 1 once the run is read | 2 | the crate |
| Release, answers 0 | 0 | 1 | 1 | the host, the run read first: it lives |
| GetTexture, the same pointer | 1 | 1 | 2 | the host, as the count was 0 |
| Release, answers 0 | 0 | 1 | 1 | the host |
| SetTexture of none | 0 | 0 | 1 | the crate: it ends here, and the pointer leaves the table |

**An end has a third condition** once the graphics thread reads the ring: it may still have to read a record
that names the object. So the row and its storage are given back when the count is zero, `HELD` is zero and
`READ` is past the last record that named it. Until then the pointer is not another's.

**For Direct3D 10 and 11 as well** (gone through by reading, `d3d10/com.js`): no object there has an owner
word, so every crossing of zero is the host's. Three things are theirs, and the form has room for them:

- a swap chain's buffer begins at 0 and passes it at every GetBuffer and Release: the chain is in `HELD`;
- a view holds its resource, and hands it out at a count of 0: a hold too;
- Direct3D 10 keeps nothing alive by a binding but the rasterizer state, and unbinds what ends; 11 keeps
  all that is bound. So whether a binding holds is the device's to say, not a rule for all.

The pages with the counts are held in the RAM (`placedRun`), as a ring's are: 512 objects a page. What would
refute it: a crossing of zero in the guest for an object with no owner, or a count the host stores rather
than exchanges. Both are to be looked for by the gate, with a second executor taking references meanwhile.

## What another thread of the program waits for

Call of Duty 4, its second executor waiting for the engine's thread, 125 s (the stand's count of
2027-01-01, times and milliseconds): UpdateTexture 1,813 and 1,064; a texture's LockRect 6,065 and 340,
UnlockRect 6,067 and 227; CreateTexture 841 and 305; a vertex buffer's Lock 184 and 265, Unlock 661 and 282;
an index buffer's Lock 385 and 215; CreatePixelShader 675 and 158. 2.9 s of the 16.8 it waited in all.

So the form has to let that thread answer some of it, where it stands:

- **What a lock asks is a word, not a call.** Whether a level is locked, its range and where its bytes lie are
  words of the row that guest code may read and change under the device's lock (`SHADOW.HELD`), as a buffer's
  block is today (`seam/routines/locks.js`). The crate finds there what was done and keeps no second state of
  it. A level in system memory asks the GPU nothing, so its lock can always be answered so.
- **UpdateTexture is a record of the ring**: both pointers, with the dirty rectangles taken out of the source
  as it is written. Its bytes are read later, so a lock of the source that may write waits for `READ` to pass
  the record, or has them copied: the rule of a buffer, for a texture.
  Since 2027-01-02 Direct3D 9's is, for two flat textures of one format, size and count of levels, no level of
  the source locked (`UPDATE_GUARD`, `seam/routines/command.js`). The host makes it between two runs of the ring,
  so the source is read later: any lock of either texture waits till then (`TEXTURE.SENT_AT`). A program that
  draws on another executor and sends 7 textures a frame, 300 frames of 200 draws, node 24, a fake GPU, three
  runs an arm: none of 2,100 such calls waits for the engine, 0.42 to 0.47 s before; 3.8 to 4.3 ms a frame
  before, 3.2 to 3.3 now. *Gate:* `seam/updates-contract.itest.js`, the crate drawing.
- **Creating** needs a row and memory. It stays the engine's until rows are handed out ahead.

Direct3D 9 refuses a program little here that is not known from the row: the same checks as a draw's.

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
