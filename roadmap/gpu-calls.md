# One narrow table of GPU calls, under Direct3D and OpenGL in Rust

Status: begun, 2027-01-01: `graphics/gpu-core` has the table, its player over WebGPU and a triangle
drawn by it in a browser; Direct3D 10 and 11 take it first, and no program is drawn by it yet. The rest
is a plan. To be settled with who keeps OpenGL. After the first step of
[`one-ring-d3d9.md`](one-ring-d3d9.md), before Direct3D 10 in Rust and before Metal.

## Why

A core in Rust is to know neither JavaScript nor WebGPU (`CLAUDE.md`, Rust for what is hot). Neither
does yet. About the Direct3D core are 7,492 lines of JavaScript with code on them, about OpenGL's
4,040, held by `tools/checks/check-core-glue.mjs` to a number that only falls. It is no wrapper. It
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
| `show(number, at)` | a picture to where it is seen: its size, its place, the ramp; `done(token)` as it was taken | a copy onto the canvas's texture, or a picture handed to the page | the layer's next drawable, and `present` |
| `read(number, offset, bytes, token)` | bytes back; `done(token, at)` is told later | `mapAsync` | the command buffer's completion, the memory as it lies |
| `compile(number, at, bytes)` | a shader's text, ready or refused by `done` | `createShaderModule`, `...PipelineAsync` | `newLibrary`, MSL from the same representation |
| `failed(kind, number)` | told to the core: refused, out of memory, the device lost | error scopes, `device.lost` | the error of the command buffer or of the library |

The words of `run`: begin a pass (its images, how each is loaded and stored), end it, pipeline, group
with offsets, vertex buffer, index buffer, viewport, scissor, blend constant, stencil reference, draw,
draw indexed, begin and end a count, copy between buffers and images. `d3d9-core/kept-commands.mjs`
holds a submit's commands so already, numbers in one array, and plays them once the uploads have gone:
it is this loop with the deciding taken out.

**A write in the middle of a frame is not a `write`.** `write` and `write_image` come before every
command of the next `run`, whatever was given between: that is how `queue.writeBuffer` stands to a
submit, and reading it otherwise cost two defects (indices written after their draw was encoded, which
Safari loses; a copy that ran over the next owner's bytes). Bytes that are to follow a draw lie in the
upload buffer, which one `write` fills, and a copy inside `run` takes them from there between the
passes, or into another storage. Which of the three it is, the core decides, as it alone knows what the
commands it gave read. The other side never moves a write.

**`show` is a call of its own and no command of `run`**: the canvas's texture, as Metal's drawable, is
there only from its asking till it is given back, and the page may take a picture on another thread.
What is shown, at which size, and how many frames may be on their way the core decides, by the `done`
of those before; what puts it there (`run-screen.js`, the page) stays with who keeps the showing.

What the Metal column says is from Apple's documentation as remembered, not tried, and is checked
against it before the code of step 5. Known to differ: a
copy into shared memory is seen at once by a `run` sent before it and still under way, where WebGPU puts
a write after all that was submitted, so there a `write` goes through memory no run under way reads; no
24-bit depth on Apple's GPUs; a strip's 0xffff always restarts it; a pass there costs the load and the
store of its images, as on any tiled GPU.

**As it was built** (`graphics/gpu-core/README.md` has the forms), and other than above:

- An object made outside the core keeps its maker's number with the top bit set (`adopt`), so that a
  core can draw from resources JavaScript still keeps, and they need no new number once Rust has them.
- `drop` says the kind too: the other side keeps no record of what a number was.
- `compile` is of a pipeline, and a shader is made by `make`: WebGPU compiles the two together. `done`
  names what it is of by its kind and number, where a token was planned, and so does `read`'s.
- `show` is given an image and nothing else: its size, its place and the ramp stay with who owns the
  screen. `failed` is not there.
- A group has its offsets in the command, sixteen at the most. An upload is a buffer like another.

## What moves into Rust

In this order, each by itself, each with the same calls given to the device as before it:

1. **Buffers**: storages, renames, what of a write goes where (`renamed-buffers.mjs`, `writeBuffer`,
   the gathered lanes). `buffers.rs` decides half of it today.
   **Owed by this step**: on 2027-01-01 the JavaScript about the core went up, from 7,476 lines to
   7,554, for what Safari could not wait for (a frame of many megabytes in one submit, queries in the
   pass of their draws). The first parcel of this step takes it below 7,476, and it goes up no more.
   Which arena a write goes to, and when the next is taken, is the core's to decide here.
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
