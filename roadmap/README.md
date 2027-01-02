# Roadmap

- [One machine](one-machine-buffer.md) - plan: the bottle is the RAM, a page file beyond it, as Windows has; Cellar the pager.
- [The MMU](mmu.md) - plan: a page table maps 64 KiB frames of the address space to the RAM; cork, the interpreter and the host through it, in five steps.
- [One set of frames for a file](file-frames.md) - plan: every view of a file, in any process, over the same pages.
- [The cache's background writes off the program's thread](background-writes.md) - plan: idle bodies written by the unpacker's worker, so that a disk that stands does not stop the program.
- [Cellar in WebAssembly: the count before the first piece](cellar-in-wasm.md) - a count: which parts of Cellar hold records, are called, make garbage and leave for the browser; what stays in JavaScript.
- [From wasm to wasm](wasm-to-wasm.md) - the contract: how Cellar, cork, the kernel and the graphics call one another with no JavaScript between; the table, the memory, a trap, and what a call costs.
- [How the graphics thread sleeps](graphics-sleep.md) - one bell for all it waits for, when it may sleep in wasm, and what that would save: a plan with its measurement, not built.
- [File dialogs a person can answer](file-dialogs.md) - plan: open, save and pick a folder over one dialog on the bottle's volume.
- [Menus a person can use](menus.md) - plan: a window's menu bar drawn, popup menus shown and tracked, by one layout, one painter and one loop.
- [The frame is shown where it is drawn](frame-shown-where-drawn.md) - plan: the canvas and the screen on the graphics thread, one presenter in two halves, in five steps.
- **[`cork-plan.md`](cork-plan.md):** cork's speed taken back, then direct calls, function regions and tiers (a plan).
- **[`translator-tables.md`](translator-tables.md):** the translator's stages over tables of words, so that translating leaves no garbage (a plan).
- **[`cork-rust.md`](cork-rust.md):** the translator, its runtime and the interpreter in Rust: every file, where it
  goes and in which step (a plan).
- **[`rust-emitter.md`](rust-emitter.md):** the emitter as wasm built from Rust: what a trial of the integer part
  measured, and the layers left (a plan).
- **[`rust-emitter-64.md`](rust-emitter-64.md):** 64 bits in the Rust emitter: what is shared, the pieces and how each is
  judged (a plan).
- **[`vulkan-in-rust.md`](vulkan-in-rust.md):** Vulkan, which draws nothing yet: what there is, what the other cores give it,
  the pieces and their hours (a plan).
- **[`no-translation-store.md`](no-translation-store.md):** what leaves the tree with the translation store, and what rests
  on it past the start (a plan).
- **[`runtime-in-wasm.md`](runtime-in-wasm.md):** what of the translator's runtime on the engine's thread could follow the
  emitter into wasm, what must stay JavaScript, and why it was not taken.
- **[`second-executor.md`](second-executor.md):** when a program gets a second executor (a plan).
- **[`executor-loop.md`](executor-loop.md):** a slice, its end, the choice and the change of threads in Rust on every
  executor, with no JavaScript between: who calls whom, what still goes out, whose files (a plan).
- **[`calls-in-rust.md`](calls-in-rust.md):** the table of calls an executor answers by itself with no wait for the process: its
  rows, its rules, a thread's sleep where it stands, and which calls come first (agreed, no code).
- **[`d3d10-recorded-in-rust.md`](d3d10-recorded-in-rust.md):** the program's side of Direct3D 10 and 11: what the crates cost
  as they are, and the pieces it goes in.
- **[`directdraw-rust.md`](directdraw-rust.md):** DirectDraw by the crate, joined: who does what, where it parts from the
  JavaScript it took the place of, how fast it blits, and what is left.
- **[`sound-effects-in-rust.md`](sound-effects-in-rust.md):** DirectSound's 3D voices and standard effects by the crates
  that are there: who owns what, and what each has not.
- **[`files-in-rust.md`](files-in-rust.md):** how the files written in Rust are joined: who owns what, what the guest reads
  by itself, what is missing first, and the parts, the path and whether a file is there being the first (a plan).
- **[`scheduler-in-rust.md`](scheduler-in-rust.md):** the scheduler and the waits in Rust: what lies in words, what stays in
  JavaScript, and what it would and would not give (a plan).
- **[`x64.md`](x64.md):** 64-bit programs.
- **[`long-space-runs.md`](long-space-runs.md):** a 64-bit program's memory with no table look-up: what the table costs, the one run built in its place, and what is left for large reservations (a plan).
- **[`d3dx9-effect.md`](d3dx9-effect.md):** how a D3DX effect holds its values at both widths (a plan).
- **[`draw-parts.md`](draw-parts.md):** a draw makes again only its own part, by one mechanism for OpenGL and Direct3D, and what Direct3D needs of it (a plan).
- **[`direct3d-rust-default.md`](direct3d-rust-default.md):** Direct3D 7 to 9 drawn in Rust by default, decided: what was measured of it, and what was not.
- **[`opengl-rust-default.md`](opengl-rust-default.md):** what is wanted before OpenGL is drawn in Rust by default and JavaScript's leaves the package: GLSL first (a plan).
- **[`opengl-one-core.md`](opengl-one-core.md):** the core that draws OpenGL answers the program too, and what becomes of the second one, `context-rust`: who owns what, what is missing, the order (a plan).
- **[`opengl-vertex-arrays.md`](opengl-vertex-arrays.md):** a plan: vertex array objects in
  OpenGL's guest ring.
- **[`gpu-buffers.md`](gpu-buffers.md):** a buffer's bytes from the program to the GPU, and one way for the Rust OpenGL and Direct3D 9: no mirror, one upload ring (a plan).
- **[`one-transport.md`](one-transport.md):** the guest's ring read by the graphics worker, and the engine's own copy of a context let go (a plan).
- **[`ready-pipelines.md`](ready-pipelines.md):** the pipelines a run of a bottle asked for made again as its next run loads, at the device and so for every renderer (from a second run on; the first is a plan).
- **[`known-code.md`](known-code.md):** code translated before the program asks for it, from what its last run translated (from a second run on).
- **[`one-ring-d3d9.md`](one-ring-d3d9.md):** Direct3D 9's ring played once, by the side that draws: what the engine must see of a record, and the steps (a plan).
- **[`ring-read-in-place.md`](ring-read-in-place.md):** the reading side of that: how the worker reads the ring, and when what a record names may be given back (proposed).
- **[`ring-read-gl.md`](ring-read-gl.md):** the same for OpenGL's ring, and what the engine's thread still does of a run (step 1 done).
- **[`ring-read-d3d10.md`](ring-read-d3d10.md):** the same for Direct3D 10 and 11, and what the engine needs before it stops playing their ring (plan, no code).
- **[`d3d-device-in-rust.md`](d3d-device-in-rust.md):** the Direct3D device's state in Rust as the program's side of that ring: what it stands for, what it lacks, in what order (a plan).
- **[`gpu-calls.md`](gpu-calls.md):** one narrow table of GPU calls under Direct3D and OpenGL in Rust, with what JavaScript decides at each draw moved into the cores, for WebGPU now and Metal later (a plan).
- **[`one-byte-textures.md`](one-byte-textures.md):** Direct3D's L8, A8 and A8L8 in a byte or two on the GPU, where each core has four (a plan).
- **[`direct3d.md`](direct3d.md):** Direct3D 11 and 12.
- **[`opengl.md`](opengl.md):** OpenGL 2.0 to 4.6.
- **[`large-rooms.md`](large-rooms.md):** the places in OpenGL that ask for a mebibyte or more in one piece.
- **[`dotnet-layer.md`](dotnet-layer.md):** the .NET Framework as one shared layer per browser (a plan).
- **[`gamehub.md`](gamehub.md):** GameHub, the extension that keeps the stores' accounts (a plan).
- **[`decisions.md`](decisions.md):** behaviour chosen rather than derived from a specification.
- **[`negative-results.md`](negative-results.md):** what was measured and did not pay.
- **[`jsc-made.md`](jsc-made.md):** what our JavaScript makes on JavaScriptCore, place by place (a measurement).
- **[`trade-offs.md`](trade-offs.md):** what was measured and paid at a price elsewhere, until weighed.

How the engine works today is in [`docs/architecture/`](../docs/architecture/README.md).

The `00-*` files beside these are local working notes, not in git (`.gitignore` excludes
`roadmap/00-*`).
