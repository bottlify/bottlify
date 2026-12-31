# One ring for Direct3D 9: the guest's records played once, by the side that draws

Status: plan, no code. 2026-12-31. It goes on from [`one-transport.md`](one-transport.md), whose
measured numbers are repeated here with their source; a number that is not from there is marked.

## What it is for

A Direct3D 9 call that needs no answer is a record in a ring of the guest's memory. The engine's
thread plays the ring on a device of its own that draws nothing, and sends the same bytes to the
graphics worker, which plays them on the device that draws. The first playing is JavaScript in the
hottest place there is.

In the bench of `one-transport.md` (2,400 draws a frame, node 24.24.0) the engine's thread took 4.0
ms a frame, and 1.7 with nothing played on its device. States, matrices and constants are left out
since (`d3d8/owed-states.js`). Draws, streams, indices and textures are not, and are what is here.

Dead Space on a Mac, a second of play, of the program's own profile: CreateVertexBuffer 212 ms,
Release 229 ms, SetSamplerState 269 ms. Each plays the ring before it is made, so most of that is
thought to be the draws waiting there. **Not proved**: `ringPlay` in the game says it, and this plan
waits for its numbers in Dead Space, The Sims 2 and Call of Duty 4.

## What the engine must see of a record

| What | Why today | What takes its place |
| --- | --- | --- |
| the bytes of a dynamic buffer a draw reads | it lends the worker those, copied where the program may write again | the storage itself, below |
| the object a pointer names | the record has a COM pointer, the worker's objects have numbers | a table of the worker's by pointer, told as an object is published and let go of |
| that a target was drawn into | a later lock or copy of it waits for the GPU | the ring's place at its last draw, kept by the routine in the surface's block; no draw is played to know it |
| what a state block captures | the values as they were in the middle of the ring | as now: `owed-states.js` lays them by from the records, with no device |
| the count of references a binding holds | `Release` of what the ring may still bind | the ring names the pointer: the look there is today (`syncFor`) |
| a draw refused | D3DERR_INVALIDCALL is answered at once | proved in the guest already (`SHADOW.DRAWABLE`), else the call crosses |

**The dynamic buffer is the one that decides it.** A lend is made because the program writes again
into bytes the worker has not read. Direct3D says when it may: NOOVERWRITE promises not to touch what
was drawn from, and DISCARD gives other memory. The guest's Lock moves a buffer to another storage by
itself where the device made one ahead (`leftBehind`). So:

- the Unlock routine writes the range into the ring, as a record;
- the worker reads it in place when it comes to it, and its place in the ring is a word the guest sees;
- a storage left by DISCARD is taken again once that word has passed the last draw of it;
- a Lock with neither flag over bytes not read yet is the host's, and waits, as it does today.

No lend, no hold of pages and no copy, for the buffers that go this way. A program that writes with no
lock, or under NOOVERWRITE over what it drew, is not caught by it: such a buffer is found by the
pages it writes, as now, and goes back to being lent.

## With Direct3D 9 in Rust

The reader must be the Rust one, or the work is done twice. So the contract is the ring, not a
JavaScript class:

- **records**: the command table's, whose stamp a module already has to match (`bottlify.commands`);
  new ones (a range unlocked, an object published, one let go of) join that table;
- **words**: the worker's place, a storage's last draw and a surface's last draw, in `seam/block.js`,
  with a copy of the offsets in Rust that the build checks against it;
- **the JavaScript renderer reads the same ring** by the same table, for a run where the Rust is off,
  and as what the Rust is held to.

`d3d9-core` is another's area now. What this needs of it is the reader and the table of pointers;
the routines, the block and the JavaScript are on this side.

## Steps

Each stands alone, is measured alone, and can be the last.

0. **`ringPlay` in three games.** If finding objects and making draws is not most of the time, stop.
1. **Draws over static buffers are not made on the engine's device.** No new protocol: they need
   neither a lend nor an answer, only the target's mark. `one-transport.md` names it the largest part
   left.
2. **The worker finds objects by pointer**, and the engine no longer turns each into its own.
3. **The range as a record, storages by the worker's place**: draws over dynamic buffers follow
   those over static ones. The largest step, and the one that can lose a picture.
4. **The worker reads the guest's ring itself**, in Rust. The second writing goes, which was 8 % of
   OpenGL's ring and is not known for this one.

## Gates

- `replay-contract.itest.js` and `frames-contract-9-*`: each step a way of its own beside those there,
  the seeded programs down it and through the device that draws on the program's thread, everything
  the GPU was asked compared.
- Step 3, a program of its own: DISCARD, NOOVERWRITE and plain locks in every order with draws, a
  worker held back at any record, a storage taken again too early made to show.
- An object let go of and its pointer given to another while records name both.
- The Rust and the JavaScript over one recorded ring, word for word.
- A game each of a run of draws over static buffers and over dynamic ones: the frame rate, the engine's
  thread and the memory, none worse.

## What may stop it

- The worker is the busier thread in some games: what is taken from the engine is not added there, as
  it plays the records already, but reading in place holds storages longer.
- A program that asks in the middle of a frame waits for the worker each time. Nothing here makes a
  new question; one the engine's device answers from a draw it made is to be looked for in step 1.
