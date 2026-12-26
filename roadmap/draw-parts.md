# A draw's parts, and what Direct3D needs of them

Status: plan, no code of Direct3D's; the mark itself is begun (`graphics/internal/mark.js`).
Date: 2026-12-25. Read in the code of 2b025baf5; only the table at the end is measured.

The form, one for OpenGL and Direct3D 7 to 11: a **mark** is a number on a kind of state or on an
object, raised by the writer of a value; a **part** of a draw (its pipeline, vertex slots, groups,
uniforms) keeps its answer with the marks it was made at, and makes it again where one moved.

## Three things that change the form

**A. A part's answer has to be a mark for the next part.** The pipeline depends on what the
textures are sampled as (dimension, shadow map, channels read as one), not on which they are. In
the bench's frames the textures change at 9 draws of 10 and what they are sampled as at none, all of
them being of one sort there; a game has a few sorts. If the pipeline part reads the textures' marks, it is named again at nearly every draw. So: a
small part "sampled as" reads them, and raises its own mark only where its answer differs. The same
for lights: their types shape the program, their values only the uniforms. And for which registers
a program reads.

**B. One kept answer is too few.** "Kept if the key is the last one's" misses A, B, A, B, and a
render state turned on and off between draws is 4 draws of 10 here. Today's caches hold many, by
key, and let go of what 4 frames did not draw with, or all of it at a limit. The part needs that:
marks stand -> the last answer; else the key -> a kept one; else make it.

**C. A part that stands skips work, not duties.** At each draw, whatever stands, something must
still happen: texels the program wrote since are sent (`sendOwed`), a dynamic buffer's written
range is read in and marked read (`readHeld`, `markRead`), a texture is marked used in this frame,
in 10/11 reads and writes are noted (`touch`) and twins copied both ways. These are not answers and
must not live inside a part's making.
And an answer has to be unchangeable or copied: we record a draw and replay it at the frame's end,
so a list "filled again in place" would rewrite draws already recorded.

## Rules for a mark

1. Raised where what is read differs, not what is written. The fault of e65ce84e3 was this: a
   stream with no buffer keeps its stride and is read at zero.
2. State blocks and Resets write the maps directly, past the setters; a Reset puts a new map in
   place. So raise in the map's own write (as `HashedStates.changes`), by a table from a state's
   number to its kind; a mark lives on the device, not on the map, and a Reset raises all.
3. An object's version means nothing without its identity: texture A at 5 and texture B at 5. The
   unit's mark is raised by another object; the reader compares both.
4. Constants are the exception to "only if it differs". `ConstantFile.sets` counts writes, and
   `KeptBlock` compares the bits as it lays the block. Comparing at the write too pays twice for a
   value that nearly always changes (8 draws of 10). Raise at the write, let the block decide.
5. Topology, counts, index format, base vertex and the stride of DrawPrimitiveUP are the call's, no
   mark's: the pipeline part takes some of them as words beside its marks.
6. A "made at" never made must differ from version 0.

## What there is, and its kind

- drawStateVersion (8, 9): the sum of all but the world matrix. Goes. In 8 the texture counts in it
  too.
- stateVersionBesideTextures: raster + fixed stages + samplers + arrays' shape + target + matrices
  but the world + clip planes, and in 9 without shaders and declaration. The first list lacked the
  samplers, the matrices and the clip planes.
- textureVersion -> a mark a unit. In 9 only SetTexture raises it; a block's textures come through
  the state version. That must become its writer.
- streamsVersion -> arrays' shape (streams past the first, frequencies). Arrays' place has none
  today: read at each draw.
- HashedStates.changes (2b025baf5) -> a stage's; it has two kinds in one map, the sampler's states
  and the combiner's, and TEXTURETRANSFORMFLAGS is read by both a 1.x pixel shader and the fixed
  stage. Two marks a stage.
- lightsVersion -> two, by A. materialVersion as it is. ConstantFile.sets, one a stage, by rule 4.
- seen by nothing, asked at each draw: a texture's level of detail, its colour key, the world
  matrix. Marks; the world its own, apart from view and projection.
- Direct3D 7 has only materialVersion, so its state is named anew at every draw: it gains most from
  this.
- 10/11: `gpu.changes` of a buffer; no other. State is put in words and looked up at each draw
  (`pipeline-key.js`).

## What does not fit by itself

- The fixed function: a part "program" whose answer stands where the shaders do. Bump fits: only
  whether there is one is in the key, the matrix is a uniform.
- The colour key is in the shader's text, and Direct3D 7 asks the DirectDraw surface for it at the
  draw, as it asks `uniquenessValue` for the texels: the mark belongs on the surface, outside the
  device.
- Models made over a model (`Object.create(model, { renderTarget })`: a fill, another chain's
  present) give another target with the same marks. A reader of those must not take a part's answer
  for the device's.
- Switches of diagnosis (stageLimit, skipShaders, srgbHonoured, the dumps) shape a draw: one mark
  for them all.
- A state object of 10/11 is immutable: its identity is its number, yes. A view is not enough: what
  it views gets another GPU texture or buffer behind it (DISCARD, sharing). The backing needs a
  mark.
- Direct3D 10: a binding does not own. An object released while bound is nothing at the next draw,
  and no call says so (`renew` looks at every slot at every draw). Its last release has to raise
  the slot's mark, or that walk stays.
- ClearState, SwapDeviceContextState and a command list put a whole other set of bindings in place:
  raise all.
- Deferred contexts record calls and are replayed as calls on the immediate one: nothing to do.
- One draw may be several passes (layers, viewports, tessellation, geometry shader), each with
  another shader or input: there the pipeline part is asked with other words, or left alone at
  first. I would leave it alone at first.
- "What a pass sets by itself": for us that is at the replay, where no mark is left.
  `webgpu/backend.js` compares there already (pipeline, groups with offsets, vertex buffers). I
  would keep that as it is, shared, and have four parts at the draw.

## One class or a contract

 One class for the mark; one small class for a part (its marks with the versions made at, its extra
words, the kept answers of B, its own mark of A, the switch that keeps nothing). What a key is made
of, and the duties of C, stay each API's functions handed to it. The backend's caches (groups by
contents, pipelines by text) stay under it.
Nothing is kept alive by a part: today two things break that rule. `LastSampled.list` holds the
last draw's textures, and the last pieces hold their shaders, until the next shader draw. A part
should hold numbers (`objectSerialOf`), the answer apart.
The device runs twice, on the engine's thread for the getters and on the graphics thread for
drawing: raising a mark is paid on both, so keep it to one addition. The 2 % has to be measured on
both threads.

## Which keeping goes with which part

- pipeline: programPieces, mixedPieces, preparedState and its cache, programKeyOf, stateNumberOf,
  preparationKeyOf, streamsNumber, their word tables, the 64-bit hashes; `keepStates`. In 10/11
  `keys.of(state)`.
- groups: LastSampled, StageFacts, the lists by plan (`madeBindings`); `keepSampled`.
- uniforms: `constantsStand`; in 10/11 `backing.laid`. KeptBlock stays, by rule 4, and
  `keepConstantBlocks` with it.
- vertex slots: nothing goes, they are found anew today.

## The table

 The bench's frames, not a game's: d3d9-ring-draws, 900 draws a frame, seed 1 / seed 2, share of
draws where the value differs from the draw before:
textures 92 / 90; arrays' place 88 / 89; vertex constants 80 / 78; pixel constants 80 / 78; indices
78 / 82; render states 42 / 44; base vertex 10 / 8; shaders, declaration, arrays' shape, sampler
and stage states, viewport and scissor, target: under 1 each. A draw with none changed: under 1. A
fifth of the draws are the fixed function's, all in a row, so shaders look steadier than a game's
would. Direct3D 10/11: not counted.
