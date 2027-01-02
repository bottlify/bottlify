# Pipelines ready before a draw asks for them

Status: made (`webgpu/ready-pipelines.js`) for a bottle's second run on, for the first run of another
build of ours, and for a first run that is given another's recipes (`graphics.pipelines`). Not measured
on a program yet. 2027-01-02.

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

- **Key**: that JSON, so what is handed over is what was asked for to the letter. A module is in it by
  a hash of its text, or by its **source** where the renderer says one (`createShaderModule({ code,
  source, by })`): for Direct3D 7 to 9 the hash of the program's bytecode, of its vertex declaration,
  and how the two were translated - fog, clip planes, kinds of its reads. A build that writes the text
  otherwise finds the same recipe. A text of the fixed stages is named by the entry of ours and the
  states it is written by (`fixed_source`), which are all it is made from: it waits for no shader.
- **Texts from sources**: a renderer registers what makes them (`device.sources(by, textOf)`) and says
  when a shader or a declaration came. A kept text is taken where its translator (`by`) is the one that
  runs; otherwise the recipe waits for its shader and has the text of this build.
- **Recipes alone**: `app.debug.pipelines()` answers those of sources only, with no text, deflated:
  hashes, declarations, states and formats. 113 of them are 146 KB and 4 KB deflated (a made scene, not
  a program's). `graphics.pipelines` takes them, after the bottle's own.
- **Where**: one body of the run's cache kept for the next run (`disk: 'kept'`), as the D3DX
  compiles are, under the bottle's name and the device's features. All of it is written in the first
  pause and as the program's last device goes, and in the pauses between a part with what came
  since. WGSL texts are in it once each, and a text is compared whole before a pipeline of it is handed over, its hash being a name.
- **Room**: 350 are made ahead that nobody asked for yet, and each asked for makes room for the next;
  200 more of them took 17 to 28 MB of Chrome's processes together (159, SwiftShader, three rounds, texts
  of 3 to 6 KB). None is made while a frame waits for its own (`late-pipelines.js`).
- **Limit**: 1,024 pipelines and 4 MB of text, this run's before others; one that two runs in a row
  did not ask for goes, as what is made of it is memory of the GPU's process.
- **When**: from the device's opening by `createRenderPipelineAsync`, in the order the last run came to
  them, four at a time. 160 of them on SwiftShader, four cores, Chrome 159, three rounds: one and a frame
  between 7.3 to 7.8 s, one at a time 4.2 to 4.4, two 2.9 to 3.3, four 2.4 to 2.6, all at once 2.3 to 2.5;
  the longest a frame of another pipeline waited for the GPU meanwhile was 20 ms at four, 42 at eight and
  629 with all. A draw that needs one not ready yet makes it as today and waits for nothing else.
- **A shader is known as it is created**: the worker makes one of Direct3D 9 when it is first bound, in
  the frame that draws. Its bytecode is handed to the renderer at its creation (`knowShader`), which
  translates it then only where a recipe asks.
- **Modules**: one of a text the last run kept is built only where a pipeline is made of it after
  all: the renderer has to name a module to ask for a pipeline that is ready, and a battle's second
  run built each of its 189 modules twice for that. A new text's is built as it is asked for.
- **Cost a frame**: nothing. The wrapper is in the way of a pipeline's making alone.
- **Failure**: one the device refuses is dropped from the file, inside an error scope: no loss said.

## What it does not do

A first run nobody gave recipes to. Guessing them from the shaders created while loading was counted
and is not taken ([negative-results.md](negative-results.md), 2027-01-02). OpenGL names no
sources yet: its texts are found by themselves, so by the same build alone.

## Measured by

The battle's first frame on the stand, second run: under 200 ms (1.7 s now). And by how
long the program takes to its menu and to the battle, which must not grow. The report's
`readyPipelines`: asked for, handed over ready, and the time the others took to ask for.
