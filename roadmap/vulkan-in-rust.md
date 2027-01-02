# Vulkan, drawn in Rust

Status: plan, no code, 2027-01-02. By reading the tree; the hours are a guess, nothing here is measured.

## What there is

`graphics/vulkan` and `seam/vulkan.js`: 4,100 lines of JavaScript without their tests. **It draws nothing.**
Of the 149 commands `vulkan-1.dll` exports 67 do something: the instance, the one device and queue, a swap
chain, images it can only clear, render passes of one subpass and one colour, fences that are always
signalled. The other 82 are refused by name, and among them are all a draw needs: buffers and mapped
memory, samplers, descriptors, pipelines, `vkCmdDraw`, copies, queries. A SPIR-V module is decoded for its
list of capabilities and translated to nothing. A program that runs on it shows its clear colour.

So nothing is to be moved and there is no reference to hold a core to: this is Vulkan written for the
first time, and in Rust from the start.

It is also the only API drawn on the engine's thread, on a GPU device of its own, its frame handed on as a
picture; a process in a worker of its own has none.

## What can be taken

| from | what it gives | what it lacks for this |
| --- | --- | --- |
| `gpu-core` | the calls of a GPU in words, buffers, textures, pipelines made aside, bytes read back | nothing known |
| `d3d10-core` | the frame: passes joined, writes in their turn, copies, clears, blits, read-backs, samples counted | it is one device with Direct3D's bindings; what is shared comes out into a crate of both |
| `opengl-core/shader-language` | SPIR-V to GLSL 4.60 to WGSL (`spirv_lift.rs`), every stage | push constants, sets, a sampler apart from its image (refused there by name), input attachments |
| the guest-code compiler | calls answered by the program's own executor, both widths | nothing: a `vkCmd*` answers nothing and may go unchecked, so each is a record in its command buffer |
| the write watch, the worker, the ring | what of mapped memory was written, drawing off the engine's thread | memory mapped for good and never unmapped: looked at as each submit |

## In what order

| | piece | hours |
| --- | --- | --- |
| 1 | memory, buffers, images, samplers, sets and layouts, at both widths; what a mapped range holds | 3-4 |
| 2 | shaders: sets, push constants, samplers apart | 2-3 |
| 3 | pipelines, passes of several colours and a depth, draws, copies: a textured cube | 3-4 |
| 4 | commands recorded by the program's executor | 2 |
| 5 | the worker, and the frame shown where it is drawn | 2 |
| 6 | fences that wait for the GPU, read-back, queries, events, second command buffers, several subpasses | 2-3 |
| 7 | the gate | 2-3 |

Some 16 to 21 hours of one agent, and after the third something is drawn. The JavaScript goes with the
third: until then a program is told what it lacks, as now.

**The gate has no second path to compare with.** Each scene is drawn beside the same one of Direct3D 11,
whose core has gates of its own, and compared as what the GPU is given; the rules of the calls are tests
from the specification.

## Not in it

Geometry and tessellation stages, sparse memory, several queues: the device says it has none, which
Vulkan allows. 1.0 and the surface's extensions alone; a program that asks for 1.1 or later is answered 1.0.

## Open

- **Which program needs it.** Not known here: no run was looked through for who loads `vulkan-1.dll`. Without
  one, what matters of 82 commands is a guess, and the first real program will say otherwise.
- Whether d3d10-core's frame can be shared without slowing it: to be tried before piece 3.
