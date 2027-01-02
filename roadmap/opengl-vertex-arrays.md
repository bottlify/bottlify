# Vertex array objects in OpenGL's guest ring

Status: plan, no code. 2026-12-31. Nothing here was measured; what would decide it is under
"Before any code".

`glBindVertexArray` is not in the command ring, in a 32-bit or a 64-bit program: each call traps,
and the host plays the whole ring before it answers. A program of OpenGL 3 and later makes it
before every draw.

## Why it is not a line in the table

A call of the ring is written down and played later, and the routines after it go by words of the
context's block (`GL_BLOCK`, `GL_POINTERS` in `seam/block.js`). Four of those are the bound vertex
array's, not the context's:

| Word | Who goes by it |
| --- | --- |
| `ELEMENT_BUFFER` | `glDrawElements`: an offset into a buffer, or indices in the program's memory |
| `ARRAYS`, `CLIENT_ARRAYS` | every draw: one with an enabled array in the program's memory is the host's |
| `GL_POINTERS`, 18 of 8 words | a pointer call that says again what was said, left out |

Written down alone, the bind would leave them the last array's: a draw would copy indices from an
offset taken for an address, or leave a pointer call out that the new array never had.

## The design

- **A table in the guest**, one a context, beside its block: 256 entries of the array's name,
  `ELEMENT_BUFFER`, `ARRAYS` and `CLIENT_ARRAYS`, found by the name's low bits. The block has one
  word more, the name bound.
- **The routine.** The name bound already: no record, nothing written. A name whose entry is not
  its own, or a `glBegin` open: the host. Else the three words go into the bound array's entry, the
  new one's come out of its entry, the 18 kinds of `GL_POINTERS` are cleared, and the record is
  written. A cleared kind is a pointer call not known, which is written down.
- **The host** writes the entries: of the array bound, after each entry of its own, as it writes the
  block (`publishSources`); of another one changed while not bound (`glVertexArray*`,
  `glEnableVertexArrayAttrib`, `glDeleteVertexArrays`), as it changes. A name never generated has no
  entry, so its error is the host's to say.
- **What the host takes without playing** (`takeBound`: the bindings read from the block, the run's
  binds and pointer calls left unplayed) is of one vertex array. A run with a bind of another is
  played in order. It may cost what the ring saves, and is the first number to look at.
- **Zero is an array too**: the default one, with an entry of its own.

Vertex arrays are not shared between contexts, so `GL_DOUBT.SHARED` has no part in it.

## Before any code

1. The host calls of a real program on the third set, by count and milliseconds: whether
   `glBindVertexArray` is among the dear ones, and what plays the ring beside it. Another call that
   still traps before each draw would leave nothing gained.
2. How many runs of that program hold a bind of another array: each is one `takeBound` lost.

## Gates

- `gl-ring-contract.itest.js` and its 64-bit twin: a case a road (the same name, another, one never
  generated, one deleted, one whose entry another name has, an open primitive), and seeded programs
  that bind, change bound and unbound arrays, delete and draw, down the ring and by the host.
- Each changed word beside a draw that goes by it: an index buffer in one array and indices in memory
  in the next; an array of the program's memory enabled in one alone; the same pointer said in two.
- `block-words.js` compares the block with the context at each look: the entries join it.
