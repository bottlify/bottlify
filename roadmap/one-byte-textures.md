# One-byte textures of Direct3D in one byte on the GPU

Status: plan, no code, 2026-12-31; next in turn from 2027-01-01.

An L8 or A8 texture has a byte a texel in the program's memory and four on the GPU, in the renderer
in JavaScript (`d3d8/render.js`, the expansions) and in the core in Rust (`textures.rs`, the formats'
table) alike. A movie's frame of 1280x720 is 3.5 MB for 0.9, on the GPU and in what is written for
each of its frames.

## What to do

`r8unorm`, and the shader puts the channels in their places after the sample: L8 is (r, r, r, 1), A8
is (0, 0, 0, r). WebGPU has no swizzle of a view, so it is a part of the pipeline's key, a stage at a
time. In Rust the key and the translated shaders are one place's.

- A8L8 is `rg8unorm` by the same rule, (r, r, r, g): two bytes for four.
- Filtering does not change: a sample of four equal channels is the sample of one.
- A render target of such a format keeps what it has now: what is drawn into it is another question.
- A texture bound with another format where the last had this one is another pipeline. How many more a
  game makes is to be counted.

## To know first

Call of Duty 4 on the stand (3847f1208, one run, 180 s past a movie, one device's list): an L8 of
2048x2048 that is managed holds 16 MB, where a byte a texel is 4; the movies' own, seven textures of
L8, hold 14, where it is 3.5. About 22 MB of 30. The movies' other fourteen were of the system's memory
and have none of the GPU's since 6f80e6685. A8 and A8L8, and what is written a second, are not
measured.

## The gate

The seeded texture coverage against JavaScript, with these formats through every way a texture is
written, sampled by fixed stages and by shaders of each version, and the pixels of `d3d9-compare`.
