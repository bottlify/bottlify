# OpenGL in Rust as the default, and JavaScript's out of the package

Status: plan; of its steps the first is done and the default has moved, for every program. 2027-01-02, of the tree at 952473da66. Sizes and counts are measured (source
bytes with comments, static imports); an order of work is a judgement, and no time is promised.

## Where it stands

- Speed is not in the way. World of Goo, Safari 26.6.2 on an M1, two runs each, JavaScript | Rust:
  58.9 58.2 | 59.1 58.3 frames a second, the GPU 4.3 4.7 | 3.2 3.1 ms a frame. Warcraft 3 with
  `-opengl`, the stand, three each: 19.1 19.7 19.3 | 19.7 19.4 19.4, the graphics thread 38 39 38 |
  24 23 24 % busy, its passes 3.0 | 17.1 a frame before the fix for texels of an unused image.
- Of the 465 `gl*` methods of the JavaScript context each is there in Rust, but not each with all it
  takes. A depth texture is made, attached, sampled, given bytes, copied or blitted from a
  depth buffer and compared (`cdp:glsl`, `cdp:depths`); not a one-dimensional one, one of a display list, a stencil
  copied with it, nor a comparison an ARB program asks for. What else is not, a run says.
- A colour is kept in what its format holds - halves, floats, signed, sRGB, one channel or two - and
  given, cleared, copied, blitted, averaged, sampled and read back in it (`cdp:formats`). Whole
  numbers are too, and a multisample texture has one sample a texel, as JavaScript's (A150). Sixteen
  bits from nought to one are kept in halves, as JavaScript's are on a device without more.
- **Nor are vertex, fragment and compute shaders, since step 1.** Every GLSL source of our tests is
  taken or refused as JavaScript does, with the same log, attributes and uniforms and the same WGSL
  (`opengl-core/shader-language`, its gate); before, Rust compiled 60 of 134. What it draws is the
  JavaScript's pixels (`npm run cdp:language`, software adapter, 2027-01-02: 701 programs alike and
  none not). A SPIR-V module is
  written as GLSL first, the text the JavaScript writes (`shader-language/spirv_lift.rs`). A storage block in a vertex shader links in neither:
  `GL_MAX_VERTEX_SHADER_STORAGE_BLOCKS` is 0, as GL lets it be.
- A fragment shader's storage blocks, atomic counters and images are a pipeline's second group, and
  such a draw has a pass of its own (`glsl_kept.rs`). What WebGPU refuses a whole frame for is not
  bound, a loss: one part of a buffer or an image through two bindings, an image the same draw
  samples or draws into. A texture is made one a shader may store into by the first draw that does.
- A draw through a geometry shader has four compute passes before it (`glsl_geometry.rs`): the vertex
  shader, the geometry shader, the sums of what it made, the lists of its primitives. The last two are
  of no language (`shader-core/passes.rs`), for Direct3D 10's core to take too.
  The draw after them is repeated for each layer and viewport the shader chooses between.
- What those two kinds of shader make is captured by one more pass a target (`glsl_keep.rs`), and only
  the device knows how much: a draw of it takes its count there. A loss still: patches of what was
  captured so, and a capture of it through a vertex shader alone.
- Uniform blocks past what one binding holds are read where they lie, as storage buffers.
- Patches go through the tessellator's three passes (`shader-core/tessellator.rs`), with the control
  shader before and the evaluation shader as the draw's vertex stage (`glsl_tessellation.rs`). How much
  it makes is read back; patches past the room there was are a loss, and the next draw has more.
- A dispatch is a pipeline among the draws', with their textures, uniforms and second group, in a pass
  of its own (`glsl_compute.rs`).
- The module grew from 761 to 1712 KB. A program of two short shaders compiles
  and links in 0.17 ms, one of skinning and four lights in 0.41; the JavaScript takes 0.23 and 0.60
  (medians of 299, three runs, Node 24, this cloud's machine).

The engine's thread answers the program by JavaScript, so what Rust alone refused went by in
silence. Since `gl-rust-refused.itest.js` it is a loss that names the call and the GLSL, and the
report's `gpuWork` line counts them: a game run once in Rust says what it wants of steps 1 and 1a.

## What stays in JavaScript when Rust draws

| Road | Why | What becomes of it |
| --- | --- | --- |
| The context on the engine's thread (86 modules, 2.8 MB): state, errors, answers, names | a program is answered at the call, and the thread that draws is another | step 3: the same core in Rust, a model without a device |
| `glGetError` and errors | that context finds them; those of the graphics thread come late or not | the same step |
| A run with no graphics worker: SwiftShader, `'pixels'`, a thread that did not open | `renderer.wasm` is loaded by the worker alone; the direct way is a test server's | step 2 |
| Reads back, queries | answered over the link in either | nothing to do |
| Guest routines (`seam/`) | code of the guest's, by the block's words | they stay: they are neither's |
| `device.mjs`, `bridge.mjs` | glue: a call table to WebGPU | they stay, thinner: what they decide (whether an image is in the frame, room for uploads) goes to Rust, for a table Metal can run |

## Steps, each with its gate

1. **GLSL whole, in Rust.** The front end as JavaScript's is (15 modules, 0.7 MB: preprocessor,
   parser, types, versions, linker), a representation of our own, and WGSL as one writer of it. By
   what programs meet: control flow, functions, the preprocessor and the built-ins first, for
   vertex and fragment; then `struct`, arrays, blocks; then geometry, tessellation and compute.
   *Gate:* every source of the tests' compiles, or is refused, as in JavaScript, with the same
   uniforms and attributes; seeded random shaders down both, compared as pixels by the real
   browser's gate. Until it is whole, a shader Rust refuses and JavaScript took is a loss. *Done, 2027-01-02.*
   1a. **What calls take**: what the runs name.
2. **No worker, the same renderer.** The direct way of `bridge.mjs` as the product's. *Gate:* the
   player gate on `'pixels'` and without a worker. *Done, 2027-01-02.*
3. **The engine's thread asks Rust.** One core twice: with a device where it draws, without where
   it answers. *Gate:* `gl-threads-contract.itest.js` over it. Written out, with what a second core
   in Rust (`opengl/context-rust`) is for it, in [opengl-one-core.md](opengl-one-core.md). *Done, 2027-01-02.*
4. **The default moves**, after step 2, when on each of the owner's OpenGL games and the stands'
   Doom 3 and Warcraft 3 Rust is no worse in frames, the 99th percentile, passes, the tab's memory
   and garbage a frame, three runs each. JavaScript stays one release behind an option.
   *Done, 2027-01-02*, on one run an arm of Doom 3 and Warcraft 3 and with no option kept.
5. **JavaScript leaves the package**, and stays in the tree for the tests to compare with.
   *Done, 2027-01-02* of the renderer, 1.3 MB of the built JavaScript's 21.2; the context stays for
   a bitmap's and a run with no GPU, which the processor draws.

## What leaves

- With step 4, from the graphics thread: 86 modules, 3.1 MB of source. What plays in
  Rust loads 77, 1.5 MB, for the 187, 5.1 MB, of JavaScript, and the module of 0.75 MB.
- With step 5 and no step 3, from the package: 15 modules, 0.86 MB (`gpu.js`, the WGSL writers).
  The other 71 are the engine's context's as well and go with step 3 alone.

## Not known

Which programs of the owner's have GLSL: `glslPrograms` in the report counts them from now on. Why
the tab peaks 27 to 66 MB higher in Rust in Warcraft 3 is not known either.
