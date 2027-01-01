# OpenGL in Rust as the default, and JavaScript's out of the package

Status: plan; of its steps the default has moved for programs without GLSL (decisions.md A376). 2026-12-31, of the tree at 952473da66. Sizes and counts are measured (source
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
- **Shaders are.** Of 134 GLSL sources in our tests that JavaScript compiles, Rust compiles 60; those
  sources test features, so a game's share may be another. Asked one by one, Rust refuses `else`, an
  `if` of more than a `bool` uniform, `for`, `while`, any function but `main`, `struct`, an array of
  the shader's own, an index that is not constant, `#define` and `#ifdef`; `sqrt`, `abs`, `min`,
  `length`, `cross`, `pow`, `sin`, `floor`, `fract`, `step`, `smoothstep`, `reflect` and `dFdx`;
  `texture2DProj`, `textureLod`, a bias, `shadow2D` and `texture3D`; `gl_FragCoord`,
  `gl_FrontFacing`, `gl_FragDepth`, `gl_LightSource` and `gl_Fog`. It makes no geometry or
  tessellation shader, and compiled none of the five compute ones. Fixed-function and ARB programs
  do not go this way.

The engine's thread answers the program by JavaScript, so both went by in silence. Since
`gl-rust-refused.itest.js` what Rust alone refuses is a loss that names the call and the GLSL, and the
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
   browser's gate. Until it is whole, a shader Rust refuses and JavaScript took is a loss.
   1a. **What calls take**: what the runs name.
2. **No worker, the same renderer.** The direct way of `bridge.mjs` as the product's. *Gate:* the
   player gate on `'pixels'` and without a worker.
3. **The engine's thread asks Rust.** One core twice: with a device where it draws, without where
   it answers. *Gate:* `gl-ring-contract.itest.js` over it, both widths.
4. **The default moves**, after step 2, when on each of the owner's OpenGL games and the stands'
   Doom 3 and Warcraft 3 Rust is no worse in frames, the 99th percentile, passes, the tab's memory
   and garbage a frame, three runs each. JavaScript stays one release behind an option.
5. **JavaScript leaves the package**, and stays in the tree for the tests to compare with.

## What leaves

- With step 4, from the graphics thread: 86 modules, 3.1 MB of source. What plays in
  Rust loads 77, 1.5 MB, for the 187, 5.1 MB, of JavaScript, and the module of 0.75 MB.
- With step 5 and no step 3, from the package: 15 modules, 0.86 MB (`gpu.js`, the WGSL writers).
  The other 71 are the engine's context's as well and go with step 3 alone.

## Not known

Which programs of the owner's have GLSL: `glslPrograms` in the report counts them from now on. Why
the tab peaks 27 to 66 MB higher in Rust in Warcraft 3 is not known either.
