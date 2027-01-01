# Direct3D 10 and 11 in Rust

What stands: the shaders and the pipelines. A compiled program of Shader Model 4 or 5 (DXBC) is translated into WGSL and
linked with the stages it is drawn with, and a draw's states, streams and targets become every field
of its pipeline. The renderer is still `../d3d10/render.js`; it asks either
`../d3d10/wgsl.js` and `../d3d10/pipeline-description.js` or this core, which answer the same, and takes this one where `graphics.rust` is
`'direct3d10'` or `true` (`../remote/plays-d3d10-rust.js`), in programs of either width.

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

## The gate

`shaders.itest.js` makes programs of every stage and every opcode from a seed
(`random-shaders.fixture.js`), and holds every answer of the two translators equal to the character:
the modules' text, the layout entries, and what is said of what is not translated. An opcode no random
program has fails it. `pipeline.itest.js` does the same with states, input layouts and targets, over
1,500 seeds. `../remote/d3d10-played.itest.js` and `d3d11-played.itest.js` draw their seeded
frames with these shaders too, and `node tools/gates/player-gate.mjs --only once-d3d11 --rust` shows a
program drawn with them in a browser beside the same drawn without.
