# One narrow table of GPU calls, under Direct3D and OpenGL in Rust

Status: plan, no code, 2027-01-01. To be settled with who keeps OpenGL. After the first step of
[`one-ring-d3d9.md`](one-ring-d3d9.md), before Direct3D 10 in Rust and before Metal.

## Why

A core in Rust is to know neither JavaScript nor WebGPU (`CLAUDE.md`, Rust for what is hot). Neither
does yet. Beside 9,650 lines of Rust the Direct3D core has 9,300 of JavaScript, and OpenGL's 5,200
beside 25,500 (lines of the files, comments and cold code in them). What is there is no wrapper. It
decides, at each draw: when a pass begins and ends, which images it has, what a write must wait for,
which storage a buffer is given, which pipeline and bind group a state is.

Three defects of Direct3D found around the new year of 2027 were all of that JavaScript: ten passes a
frame for the five of the renderer in JavaScript, a buffer given out with a copy into it still to run, 28 MB for textures of
the system's memory. Over Metal each of these decisions would be written a second time.

What it costs on the graphics thread, and its garbage a minute, is **not measured**; a profile of Call
of Duty 4 in a fight is asked for.

## The table

Objects are numbers the core gives out. A descriptor is words at a place in the core's memory. There is
one loop on the other side and nothing in it asks a question of its own.

| Call | What it is | WebGPU | Metal |
| --- | --- | --- | --- |
| `make(kind, number, at)` | a buffer, texture, view, sampler, shader, layout, pipeline, group, query set | the `create...` of its kind | the same; a layout is nothing, a group is the list of what to set |
| `drop(number)` | it is let go of, no command names it | `destroy`, or the last reference | the last reference |
| `write(number, offset, at, bytes)` | bytes into a buffer before the commands to come | `queue.writeBuffer` | a copy into shared memory |
| `write_image(number, place, at, layout)` | texels, the same | `queue.writeTexture` | `replaceRegion`, or a blit |
| `run(at, words)` | a frame's commands: copies, passes and what is in them | an encoder, played in one loop | a command buffer, blit and render encoders |
| `read(number, offset, bytes, token)` | bytes back; `done(token, at)` is told later | `mapAsync` | the command buffer's completion, the memory as it lies |
| `compile(number, at, bytes)` | a shader's text, ready or refused by `done` | `createShaderModule`, `...PipelineAsync` | `newLibrary`, MSL from the same representation |
| `failed(kind, number)` | told to the core: refused, out of memory, the device lost | error scopes, `device.lost` | the error of the command buffer or of the library |

The words of `run`: begin a pass (its images, how each is loaded and stored), end it, pipeline, group
with offsets, vertex buffer, index buffer, viewport, scissor, blend constant, stencil reference, draw,
draw indexed, begin and end a count, copy between buffers and images. `d3d9-core/kept-commands.mjs`
holds a submit's commands so already, numbers in one array, and plays them once the uploads have gone:
it is this loop with the deciding taken out.

What the Metal column says is from Apple's documentation as remembered, not tried. Known to differ: no
24-bit depth on Apple's GPUs; a strip's 0xffff always restarts it; a pass there costs the load and the
store of its images, as on any tiled GPU.

## What moves into Rust

In this order, each by itself, each with the same calls given to the device as before it:

1. **Buffers**: storages, renames, what of a write goes where (`renamed-buffers.mjs`, `writeBuffer`,
   the gathered lanes). `buffers.rs` decides half of it today.
2. **Images**: when one has memory, its levels to upload, views, the ones drawn into and read at once
   (`image-adapter.mjs`).
3. **Passes and targets**: `bindings`, `clear`, `submit`, the copies for targets of unequal sizes.
4. **Pipelines and groups** by key, with the state's text gone: a number for each of what makes one.
5. The commands written by Rust into its own memory, and `run`.

OpenGL has each of these too (`device.mjs`: an image in the frame or not, the room for uploads). Where
the forms are the same they are **one crate, `gpu-core/`**, that both use: hazards, upload room, passes.
Where they are not, each keeps its own over the same table. Which is which is the first thing to find,
by reading both, and is not claimed here.

## Gates

- `asks.itest.js` and `gl-rust-work.itest.js`: no more calls, passes, submits or bytes than before.
- The pixels of `d3d9-compare` and of OpenGL's own; the replay and frames contracts.
- A test that the core's imports are the table and nothing else, and that the loop has no branch but on
  the command's number.
- The lines of JavaScript the graphics thread loads may only fall (`thread-loads-baseline.json`).
- The pair on the stand after each step: frames, the thread's time, garbage a minute.

## What could stop it

- A call into JavaScript for each object made is as today; a frame's commands are one call for many.
  Should a loop over words be slower than calls made directly, step 5 alone is dropped, by its number.
- Errors come later than the call, as they do in WebGPU now: the core names the object, not the line.
