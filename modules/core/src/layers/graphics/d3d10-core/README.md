# Direct3D 10 and 11 in Rust

All that Direct3D 10 and 11 draw, in the graphics worker or, in a run without one, on the program's own
thread (`../remote/direct3d10-here.js`). Nothing else draws them: the renderer in JavaScript
(`../d3d10/render.js`) is the gates' reference, which a test hands a device (`direct3d10Renderer`)
and a build refuses (`scripts/package-code.mjs`).

**Shaders and pipelines.** A compiled program of Shader Model 4 or 5 (DXBC) is translated into WGSL and
linked with the stages it is drawn with, and a draw's states, streams and targets become every field
of its pipeline.

```sh
node modules/core/scripts/build-d3d10-core.mjs          # the module, with rustc 1.100.1
node modules/core/scripts/build-d3d10-core.mjs --check  # that it is of the sources
# the gate, in modules/core
node --import ../cork/src/testing/workspace.preload.js --test "src/layers/graphics/d3d10-core/*test.js"
```

## The way of a shader

| File | What it does |
| --- | --- |
| `dxbc.rs` | the container: its signatures and its instruction stream |
| `sm4.rs` | the stream decoded: instructions, operands |
| `translate.rs` | the flow, the subroutines and the classes' functions; how an operand is read and written |
| `instructions.rs`, `sampling.rs`, `memory.rs`, `doubles.rs` | each instruction into the body |
| `../shader-core/ir.rs` | a body as tables of expressions and statements: nothing in it of DXBC or of WGSL |
| `../shader-core/wgsl.rs` | a body written as WGSL. Another language is another file like it |
| `shader.rs` | what a shader says beside its body: what it binds, its registers, what it asks of a link |
| `declare.rs`, `library.rs`, `helpers/` | the bindings and the functions written out beside a body |
| `link.rs` | a vertex and a pixel stage, the interface between them numbered once |
| `stages.rs` | the stages WebGPU lacks, each a compute module: hull, geometry, and what runs before them |
| `pipeline.rs` | a pipeline: the streams the vertex stage reads itself, the link, every state by Direct3D's own number |
| `wire.rs`, `shaders.mjs` | the requests and the replies |

A request is words in the module's memory, and so is its reply. `scratch.rs` lays everything a request
makes one after another and lets go of it all as the next begins: nothing is collected and nothing is
kept. So a body never leaves the module. A translation in JavaScript holds what it was made of, and a
link translates again, which costs less than a text held or read back.

A program that ends in the middle of an instruction, leaves a block open or asks for more than 4,096
registers of a kind is refused whole. `wgsl.js` writes such a one down as far as it goes, and the GPU
refuses it.

## Drawing

`drawing.rs` is a module of its own, `drawing.wasm`: a device whole. It is given a program's objects
by the program's own numbers, each as Direct3D's structure of it, and the records of the Direct3D 10
command ring, with numbers for the objects in them; it makes the calls of `../gpu-core`. It is the
one owner of the state. `drawing.mjs` puts bytes where it reads them and keeps nothing.

| File | What it does |
| --- | --- |
| `device.rs` | the objects, what is bound, the records, and a draw from the one to the other |
| `clears.rs` | a clear of what a shader writes through, by the view's format |
| `copies.rs` | bytes and texels written, copied, and brought back for the program to read |
| `setting.rs` | what is bound and set, as one value a command list sets aside and takes back |
| `geometry.rs` | the compute passes of a draw through a geometry shader, and what is streamed out |
| `tessellation.rs` | a draw of patches: the passes of its vertex and hull shaders and of the tessellator (`../shader-core/tessellator.rs`), for a domain or a geometry shader after them |
| `indirect.rs` | draws and runs by counts a buffer has: known here, or the GPU's alone |
| `passes.rs` | compute passes, each made once, and how one is run |
| `held.rs` | the bytes the core holds, by kind, for a report |
| `kin.rs` | a typeless texture seen in several formats: a texture each, and which has what was last written |
| `depths.rs` | a program's bytes into a depth texture, drawn into it, and out of one by a compute stage |
| `objects.rs` | each object read from its description |
| `textures.rs` | what a GPU keeps a format in, a texture's part that is written, and the image a view is |
| `texels.rs` | texels of a format a GPU has not, as those of the wider one it is kept in, and back |
| `making.rs` | a draw's pipeline: its key, and one made aside where there is none like it |
| `bindings.rs` | a stage's layout, and the group of what is bound, found again by what is in it |
| `frame.rs` | the frame's commands, passes and clears, its uniforms, and writes that follow a draw |
| `standins.rs` | the images a draw renders into where its depth image is of another size than its targets |
| `blits.rs` | what is worked out by drawing: levels out of the ones above, samples made one, another format |
| `shown.rs` | what a back buffer is shown as, where a canvas does not take it as it is |
| `counts.rs` | occlusion queries: a place for each draw counted, and what the answers add up to |
| `staged.rs` | staging resources: where a part of one lies in the program's memory |
| `returns.rs` | what the GPU sends back, answers and bytes alike, given out in the order asked |
| `said.rs` | what is drawn otherwise, what is lost, and the stop at what it cannot draw |

A frame goes to the GPU whole, once every pipeline it waits for is there (`finish`, then `done`);
what is called meanwhile is of the next, and frames go in their turn. A draw whose pipeline the GPU
refused is taken out of it. What a frame
makes is kept by the next: one drawn again makes nothing and takes no more memory.

**It has not yet**, and says so each time as a loss (`lacks`), the call left out:

- a vertex or a geometry shader that writes through views; a texture written in a
  format a GPU neither stores nor has here as words (B8G8R8A8); through a geometry shader a strip of
  triangles with their neighbours, `DrawAuto`, an indirect draw of patches, and a strip too long for
  the buffers between its passes, each said as lost; a predicate, which neither renderer asks: every
  draw runs, and that is said;
- a pixel shader's `SV_PrimitiveID` with no geometry or domain shader before it, on a GPU without
  `primitive-index`;
- a window of a constant buffer (`*SetConstantBuffers1`) that only the GPU has the bytes of: what a
  shader declares past the window's end is what the buffer has there, and not zero;
- a shared texture seen in a second format;
- blocks out of a texture whose GPU has none of them: it is kept as the texels they make
  (`../d3d10/blocks-rust/decode.rs`), which are never made blocks again; B5G6R5 and its like, which
  the JavaScript has not either; a copy between two textures whose texels are kept in other ways;
- a typeless texture of many samples, or kept as wider texels, seen in a second format;
- a copy between textures of other samples, or into a depth texture out of one whose texels are kept
  in another way, or of eight bytes;
- levels of a volume in a format a GPU does not filter;
- a comparison with a copy of a D16 or a D32 depth buffer, which is kept as the floats it is read as:
  it reads an empty texture. A copy of a D24S8 or D32S8 one is a depth's, and is compared with;
- on a GPU that filters no 32-bit floats, those read through a sampler, a point sampler too.

**It answers otherwise than the JavaScript, and right**, so the gates do not hold it to that:

- an append buffer with nothing bound: the JavaScript binds one buffer twice to be written, and the
  GPU refuses the frame (`writes.itest.js`);
- a texture slot a compute shader writes with nothing bound: what is written there goes nowhere, where
  the JavaScript leaves out the whole run;
- a clear through a view in another format than the texture's own: the JavaScript stores the values as
  the texture's;
- an indirect draw through a geometry shader whose count no shader wrote: it is sized by the
  program's own word, where the JavaScript makes room for 16384 primitives an instance, and by
  that word again once the program writes over a count it copied there;
- a resource a draw wrote through a view and the next reads: each has a pass of its own, where the
  JavaScript has both in one and the GPU refuses it (`writes.itest.js`);
- a clear that waits, of a texture the vertex shader reads ahead of a geometry shader: it is made
  first (`drawing-edges.itest.js`);
- a constant that is infinity or no number, read as a float: it is held by a name, where the
  JavaScript writes it in place and WGSL refuses the module (`shaders.itest.js`);
- a copy between a depth texture and one of colours: the JavaScript makes it in neither direction
  on the GPU (`drawing-edges.itest.js`).

**What a device promises it draws**: `../remote/promised.itest.js` asks of every format what
`CheckFormatSupport` says and uses it for all of that, on a desktop's GPU and on a phone's, with no
other renderer to compare with: the JavaScript lacked most of what was found so.

**A swap chain's back buffers** are textures of the core's like any other. `present` ends the frame and
hands the host the texture a canvas takes: the back buffer, or one it is copied or drawn into.

**What a program maps** lies in its own memory. An unmap in the ring has the core ask its host for
what was written there since the last look (`guest_writes`, by pages), which `watch` begins as the
place is given to the buffer. A texture's unmap (`unmapTexture`) sends the rows written in.

**A texture shared between devices** is one texture of the GPU's: a device that opens it takes the other's
by a number outside the core's own (`OBJECT.GIVEN`), and the last that lets it go destroys it
(`../internal/sharing.js`).

**What a program reads back** is kept nowhere but in its own memory: a copy into a staging resource
lands there once the frame that makes it has gone, and a map waits for that (`landed`), having the
frame sent first where it is still being made. A copy to the GPU of what has not landed yet begins
a frame, which waits for it.

## In a run

`live.mjs` stands in the device (`../d3d10/device.js`) in the place of the renderer and of what it holds
bound, on the side that plays (`../remote/plays-d3d10.js`). The objects and the rules of the API
stay in JavaScript; each object has a number the core gives (`name`) and ends in the core as it ends
there, but while a view sees it or, by Direct3D 11, while it is bound. The program's ring goes to the
core as it is, the objects in it by number; a call beside it becomes the same record. What is bound
is known to the core alone: a getter is answered by the side that records, and the other is sent the
references it takes (`../remote/replay.js`). `../remote/d3d10-played.itest.js`, `d3d11-played.itest.js`
and `../seam/d3d10-ring.itest.js` hold all of that way to the JavaScript, and `node
tools/gates/player-gate.mjs --only once-d3d11` shows it in a browser.

What it has not is a loss each time it is asked for, and the call is left out; a report's `d3d10Lacks`
has every kind with how many times, in which frames and the numbers of the first. A new word of that
needs a program in `lacks-words.itest.js`, which is red without it.

## The gate

`drawing.itest.js` plays 300 programs made from a seed - objects of every kind, state in any order,
writes between draws, clears - on the device in JavaScript and on the core, each over a recording
GPU, and holds equal what every draw reads there: its pipeline, targets, vertices, indices,
constants, textures and samplers (`drawn.fixture.js`). `drawing-edges.itest.js` has what chance does
not meet, and `npm run cdp:d3d10` the pixels of a triangle in a browser.

`shaders.itest.js` makes programs of every stage and every opcode from a seed
(`random-shaders.fixture.js`), and holds every answer of the two translators equal to the character:
the modules' text, the layout entries, and what is said of what is not translated. An opcode no random
program has fails it. `pipeline.itest.js` does the same with states, input layouts and targets, over
1,500 seeds. `../remote/d3d10-played.itest.js` and `d3d11-played.itest.js` draw their seeded
frames with these shaders too, and `node tools/gates/player-gate.mjs --only once-d3d11 --rust` shows a
program drawn with them in a browser beside the same drawn without.
