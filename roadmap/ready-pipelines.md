# Pipelines ready before a draw asks for them

Status: made for a bottle's second run on (`webgpu/ready-pipelines.js`), not measured on a program
yet; the first run is a plan. 2027-01-01.

## Why

A battle of Call of Duty 4 begins with two frames of 1.7 and 1.0 s: 104 pipelines and 120 shader
modules made in one frame, about 18 ms each in the GPU's process (one run on the stand, cold; a
second run over Chrome's own warm cache is no faster). Their shaders were created by the program 46
to 54 s before.

## What

What a pipeline is made of is kept at the device, as the GPU is told it: the descriptor as JSON, its
modules by a hash of their WGSL, its layouts by what they were made of, no label. The next run of
the bottle makes them again while the program loads, and a renderer that asks for one of the same
descriptor is handed the one made. It is one wrapper of a `GPUDevice`, as `countWork` and
`divideDraws` are: Direct3D in Rust and in JavaScript and OpenGL have it alike, and none of them
knows.

- **Key**: that JSON, so what is handed over is what was asked for to the letter. A build of ours
  that translates a shader otherwise asks for another text and finds nothing: no version to keep.
- **Where**: one body of the run's cache kept for the next run (`disk: 'kept'`), as the D3DX
  compiles are, under the bottle's name and the device's features. All of it is written in the first
  pause and as the program's last device goes, and in the pauses between a part with what came since. WGSL texts are in it once each,
  and a text is compared whole before a pipeline of it is handed over, its hash being a name.
- **Limit**: 1,024 pipelines and 4 MB of text, this run's before others; one that two runs in a row
  did not ask for goes, as what is made of it is memory of the GPU's process.
- **When**: from the device's opening, one at a time by `createRenderPipelineAsync` in the order the
  last run came to them, the next a frame after the last is done. A draw that needs one not ready yet makes it as today and waits for nothing else.
- **Modules**: one of a text the last run kept is built only where a pipeline is made of it after
  all: the renderer has to name a module to ask for a pipeline that is ready, and a battle's second
  run built each of its 189 modules twice for that. A new text's is built as it is asked for.
- **Cost a frame**: nothing. The wrapper is in the way of a pipeline's making alone.
- **Failure**: one the device refuses is dropped from the file, inside an error scope: no loss said.

## What it does not do

The first run. There the variants a draw will ask for have to be guessed from what was created while
loading. The file answers how many a rule would guess: count, over a battle's, those whose vertex
shader has one declaration.

## Measured by

The battle's first frame on the stand, second run: under 200 ms (1.7 s now). And by how
long the program takes to its menu and to the battle, which must not grow. The report's
`readyPipelines`: asked for, handed over ready, and the time the others took to ask for.
