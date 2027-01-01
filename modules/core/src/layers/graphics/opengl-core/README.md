# The OpenGL renderer in Rust, and what it takes from a context

`live/renderer.wasm` draws OpenGL with WebGPU. This page is for whoever writes the other half: the
context on the program's thread, which answers the program (today `../opengl/context*.js`).

**It reads no word of the context's state.** It keeps a state of its own, made of the same commands
in the same order. A context need not hand it matrices, bindings or images in any layout; it has to
send the same stream.

## What it is sent

- **Runs of the command ring.** Little-endian words, a record after a record: the command's slot,
  the record's length in bytes with these two words in it, the arguments, then what the call carries
  (texels, indices, a matrix). A slot is the command's place in `GL_COMMANDS`
  (`../opengl/commands.js`), which says how many arguments there are and what follows them. The
  module holds a stamp of that table and is not loaded beside another (`../internal/command-table.js`).
- **Calls by name**, for what the ring does not carry: `glLinkProgram`, `glGenTextures`, a texture
  from the program's memory. The same names and arguments as the JavaScript context's methods.

A run is played as it is written. An elements draw may come cut from its copy of the indices, which
are then read at the program's address (`RING_KEPT`, `RING_HANDED`).

## What has to hold

1. **Order.** A call by name is played after the whole of the ring written before it.
2. **Names.** `glGen*` sends a count, not names: each side gives the lowest free ones. Another rule
   in a context is another texture drawn.
3. **Errors.** The context says them to the program. It tells this side of each (`raised`), which met
   it too; an error here alone is a right call that cannot be drawn, and is reported as a loss.
4. **Refused calls are still sent** where the ring carries them: this side refuses them by itself.
5. **Addresses are the program's.** Past 4 GiB one comes in two parts (`live/far.mjs`). What a call
   reads is lent till it is played (`../remote/lending.js`), not copied.

## What it answers

Only what needs the GPU or what the context does not keep, listed in `ANSWERED`
(`../remote/opengl.js`): pixels and images read back, queries, a buffer's bytes, parameters of
programs. All else, `glGet*` and `glGetError` among it, the context answers at once.

## How a context is held to this

`../opengl/gl-ring-contract.itest.js` makes each call of the ring twice, by the guest's routine and
at once, and compares the error and every piece of state a getter reaches; a new
context goes through it in place of today's. The words a context must lay out in a set place are those the guest's routines
read and prove calls by (`GL_BLOCK`, `../seam/block.js`), not this renderer's.
