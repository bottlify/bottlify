# Live OpenGL worker for the Doom 3 demo

Run from the checkout with a local game bundle and a Chrome WebGPU adapter.
The repository includes the compiled wasm32 module. No game files are included.

```sh
node tools/run/game.mjs 3f84befac918afe335547b36 --headed --adapter hardware \
    --worker --graphics-worker --coi --memory 512 --rust-gl \
    --graphics-config '{"compressedTextures":true}' \
    --args '+set com_skipIntroVideos 1 +set r_fullscreen 0 +map game/demo_mc_underground' \
    --run-seconds 1800
```

Set `BOTTLIFY_BUNDLES` to the directory holding the bundle if it lives outside this checkout.
Click the canvas to focus it and lock the pointer. Esc releases the pointer. The driver
stops on the configured time limit and saves reports locally under `tools/run/reports`.
Remove `--rust-gl` for the standard renderer. For an automated walk add
`--key KeyW,2650,90 --key KeyD,2850,30 --shots-every 14`. Compare the same camera pose.
The engine clock and animated scene can differ between launches.

## Execution

The flag changes only the test server's responses. It replaces the OpenGL factory of the
graphics worker and disables the usual JS GPU renderer. The original guest, ring producer,
game-thread query model, remote transport and presentation service stay in place.

* `bridge.mjs` forwards ring records and normalises direct calls, including calls made
  when the guest ring fills. A rejected record stops this path.
* `renderer.rs` owns the GL draw state, program registers, matrices, masks, texture
  selectors, sampler state, exact pipeline and binding keys, vertex and index selection,
  colour conversion, BC decompression and uniform packing. The worker shares Cellar memory
  with the engine. Each context has a 1 MiB state block plus stack, input scratch and
  two 8 MiB staging areas. An indexed draw is 48 words. Up to 512 draws share one list.
  Resource operations, clears, copies, reads and presentation drain pending draws in order.
* `device.mjs` maps numeric commands to native WebGPU resources, draws and copies.
  `shaders.mjs` links the fixed stages and the existing ARB to WGSL compiler.
  `status.mjs` samples the worker's device counters through the test harness and forwards input.

## Scope and checks

This experimental path implements the calls and formats exercised by the demo.
It expects 32-bit addresses, a fixed drawable size, triangle lists with unsigned 32-bit
client indices and vertex buffers, up to 8192 texture names including zero, and 512 pipeline
layouts per context. It does not implement the complete OpenGL specification. It has no
performance or allocation guarantee. The game's own query and error handling remains on
the engine thread. Do not compare benchmark numbers while collecting screenshots.

```sh
node --test modules/core/scripts/build-opengl-live.test.js
node modules/core/scripts/build-opengl-live.mjs --check
```

To rebuild, use rustc 1.100.1 with the wasm32-unknown-unknown target and run the second
command without `--check`. The build derives the opcode table from the current ring and
records the source, compiler and module fingerprints in `renderer.json`.
