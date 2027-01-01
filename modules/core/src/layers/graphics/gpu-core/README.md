# One narrow table of GPU calls

What a drawing core in Rust asks of a GPU, in words, and the one loop that plays them. The plan and
the reasons are in [`roadmap/gpu-calls.md`](../../../../../../roadmap/gpu-calls.md).

| File | What it is |
| --- | --- |
| `table.rs` | the core's side: what can be made, the commands, the names. A core mounts it with `#[path]`, as it does `../shader-core` |
| `player.mjs` | WebGPU's side: it does what it is told, in the order it is told. Over Metal this file is another, `table.rs` the same |
| `heap.rs` | the memory of a core that keeps what it makes |
| `names.mjs` | the names of `table.rs`, by their places |
| `probe.rs`, `probe.wasm`, `probe.fixture.js` | the table by itself, for the tests |

```sh
node modules/core/scripts/build-d3d10-core.mjs   # the probe too
node --test modules/core/src/layers/graphics/gpu-core/player.test.js
node tools/gates/gpu-table-gate.mjs --chrome-flag --use-webgpu-adapter=swiftshader
```

## The calls

A core imports them as `gpu`. Every place is in the core's own memory, which `player.connect` is given.

| Call | What it does |
| --- | --- |
| `make(kind, number, at)` | an object of the description at `at` (`Words::pipeline` and the like), known by `number` from here on |
| `drop(kind, number)` | it is let go of; a buffer, a texture and a set of counts are destroyed |
| `write(buffer, offset, at, bytes)` | bytes, before every command of the next `run`, whenever it is asked |
| `write_image(at, texels, bytes)` | texels, the same |
| `run(at, words)` | commands, encoded and submitted |
| `compile(kind, number, at)` | as `make`, of a pipeline, aside: it can be named once `done` has said so |
| `show(image)` | an image put where it is seen, by who owns the screen |
| `read(buffer, offset, at, bytes)` | a mapped buffer's bytes back into the core's memory, whenever they come; then `done` |

A core exports `done(kind, number, whether)`, which the player calls of what was asked aside: a
pipeline that is there, bytes that lie where they were asked for, or either refused. The host is
handed the GPU's own words for why.

**Numbers.** An object has its maker's. What the core makes it numbers itself, from 1. What is made
outside - resources, while `d3d10/resources.js` keeps them - keeps its maker's number: `adopt(number,
object)` answers the same with the top bit set, and that is what a command names. Zero is none.

**A command** is a method of `Commands`, and its words are written nowhere else but there and in the
loop. A new one is a method, a case of the loop and a case of the test, which fails without it.

## Not here yet

`failed`: an object made at once that the GPU refuses, and the device lost, are told to nobody.
