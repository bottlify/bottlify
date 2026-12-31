# One-byte textures of Direct3D in one byte on the GPU

Status: plan, no code, 2026-12-31. After the two tails of the Rust core in Call of Duty 4 (its extra
textures, its fences on a level's load).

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

How much of Call of Duty 4's textures are L8, A8 and A8L8, in bytes held and in bytes written a
second, in a movie and in a fight: not measured. Below a few MB in the fight it is worth its key only
for movies.

## The gate

The seeded texture coverage against JavaScript, with these formats through every way a texture is
written, sampled by fixed stages and by shaders of each version, and the pixels of `d3d9-compare`.
