# Graphics

| Where | What it does |
| --- | --- |
| Page | Hands the `<canvas>` to the engine once (`transferControlToOffscreen`) and fits it into the window, keeping its proportions (`ui/src/components/PlayScreen.jsx`) |
| Engine thread | Every graphics API the program uses. The Direct3D 7, 8, 9, 10 and 11 devices and the OpenGL contexts keep the state and answer the program, but draw nothing themselves. Vulkan still draws right here through the WebGPU backend. DirectDraw and GDI draw into software surfaces in the program's memory, whose pictures the presenter converts and hands on |
| Graphics thread | The twins of the Direct3D 7, 8, 9, 10 and 11 devices and the OpenGL contexts play the same calls on the thread's own WebGPU device. The run's screen is here too: it puts the finished frame into the `OffscreenCanvas` |
| OPFS | What the bottle's last run asked its render pipelines to be, through the run's cache: made again while the next one loads and handed over as a draw asks ([`ready-pipelines.js`](../../modules/core/src/layers/graphics/webgpu/ready-pipelines.js)) |

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 50, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TB
  subgraph E1["Engine thread"]
    D89["Direct3D 7, 8, 9, 10, 11, OpenGL<br/>state and answers, no renderer"]
    D7["Vulkan<br/>still drawn here, through WebGPU"]
    SW["DirectDraw, GDI<br/>surfaces in program memory"]
  end
  TW["<b>Graphics thread</b><br/>the devices' twins:<br/>WebGPU backend, its own device"]
  PR["<b>Engine thread</b><br/>presenter"]
  SC["<b>Graphics thread</b><br/>the run's screen"]
  CV["the page's canvas"]
  D89 -->|"batch of calls"| TW
  TW -->|"the frame, on the same device"| SC
  D7 --> PR
  SW -->|"surface upload"| PR
  PR -->|"pictures in the run's memory,<br/>Vulkan's as ImageBitmap"| SC
  SC -->|"OffscreenCanvas"| CV
```

- **What a process loads.** Of the drawing APIs' code nothing at its start. It is in four parts
  ([`api-code.js`](../../modules/core/src/layers/graphics/api-code.js): DirectDraw and Direct3D
  to 9, Direct3D 10 and 11, OpenGL with GLU, Vulkan), what records its devices for the graphics
  thread included, and bringing a drawing library brings its part, as any library's code is
  brought (`docs/architecture/win32.md`). gdi32's pixel-format calls and SwapBuffers wait for
  OpenGL's, which a program may ask for before it loads OPENGL32.
- **What the worker loads.** It starts with none of the APIs' code. Bringing a drawing library -
  at the start for one the program imports, in its `LoadLibrary` for another - has the worker load
  what plays that API's devices (`remote/apis.js`: Direct3D 7 to 9, Direct3D 10 and 11, OpenGL;
  Direct3D 7 to 9's, Direct3D 10 and 11's and OpenGL's are in Rust) and
  waits for it, so it is there before the program can wait on the worker for an answer. A device
  made some other way loads it as its root arrives.
- **How calls travel.** Each call is written into a binary batch as it is made (`remote/wire.js`),
  in place in the root's ring of calls, placed in the run's memory, where the graphics thread
  reads it (`remote/ring.js`); answers come back through a second ring there, and the graphics
  thread gives both back to the run when the root ends. A process that ends first waits, two
  seconds at most, until the graphics thread has played everything it recorded, its last frame
  too; past that the frames are reported as lost. A batch is published at most once
  a millisecond while no call waits on it (a timer sends what the turns left behind, and a long
  turn sends its own), and at once when a call waits for an answer, which parks the program's
  thread, never the engine's. A batch is one record held in the ring (Cellar's `hold`): nothing of
  it is published before its end, one longer than a record (half the 2 MiB ring) goes in parts
  that the graphics thread gathers whole in a place of the run's memory (Cellar's `gatherInto`,
  placed anew larger when a batch outgrows it), and a reservation that finds no room holds the
  engine's thread, reading what comes back meanwhile (Cellar's `whileWaiting`), until the
  graphics thread frees some: the ring of calls rings one doorbell as room is freed and the ring
  back rings it as a record is written. Both rings reopen from their offsets alone. While
  blocked, Cellar checks the peer identity every 100 ms so a lost worker ends the wait.
  A reader holds a batch until its last user releases it. A waited call can fill its arguments
  later, so it gets independent views even when the batch came in parts. A graphics thread that stops, or says something the engine cannot read, fails every
  call waiting for it, said in the journal, rather than leaving the program's thread parked. Resource bytes ride in the same batch; first
  bytes and updates of Direct3D 10 and 11 of 64 KB and more go as their place and are lent for the
  call (the wire's `PLACE`), since a record is gathered in one piece. For a Direct3D buffer that is what the program
  wrote between `Lock` and `Unlock`; for a texture, everything written up to the next call that
  may read it - not a state set, a lock, a level handed out or a reference given back
  (`remote/replay.js` `readsNothing`), whose lend would wait for a read that may never come. Where the program's RAM lies in the run's memory (a process in a
  space) and the memory layer holds pages, no root copies any of it (Direct3D 7 to 11, OpenGL);
  a RAM that is a memory of the process's own is never lent, and its roots are refused, said once:
  the lending is made in the recording (`holdPages`), everything a call
  hands the graphics thread - an unlock's bytes, a dynamic buffer's pages a draw reads, a draw's
  vertices out of the program's memory, what the recorded device wrote - is lent where it lies
  (`remote/lending.js`, `remote/fence.js` `lendWhole`; one lend a run of 64 KiB frames that
  lie together in the run's memory, and one for the pieces of a buffer a run's draws read one
  after another, up to 64 KiB, `remote/replay.js` `joinLast`), the batch carrying its address, length
  and slot, and the pages it lies on held from the program's stores until the graphics thread has
  read it. The twin reads the RAM itself (`remote/in-place.js`), through Cellar's borrower, and
  a read takes each byte from the newest lend over it, else the RAM. Every lend is read
  by its number, where the borrower says its bytes lie (`begin`: in place, or in the stash a
  claim copied them into), never by where its range lies now: once a claim stashed one, its
  frame may go to the disk, or the range be given another frame and the frame another range,
  before it is read. An unlock's lend, made ahead of the call that reads it, waits in the same
  table (`in-place.js`), by its guest address. The call played, what it began
  is done, and a lend of its own no read reached given back
  unread (`release`). A lend made ahead waits unbegun until a read reaches it, so a store
  before that stashes it; one wholly under newer lends is read by nothing more, and is
  given back then. A block a device lets go of goes back to the program's heap once every lend
  made of it is read (`whenRead`): one made ahead waits by its address, and given to another
  block meanwhile it would be read for that one. No more than 16 MiB
  waits so (`LEAVING_BYTES`): a call past that waits for the worker, as the blocks' pages are pinned; and a
  heap about to refuse the program asks for them first (`takeBack`). A call's lend takes a slot
  and no room of the stash; a claim of one not begun
  copies it into one room, read where it lies, and a copy that finds no room sends the batch first (`beforeWait`) and
  waits for the read. A lend made ahead may never be read, so it takes its copy's room at the
  lend (Cellar's `room`), in pieces where there is no one room (read by `readBegun`), and its
  claim never waits for that read; where the stash has less free it is refused
  (`aheadRoomless`), but for one longer than the stash, which nothing copies. A claim inside a record still open cannot send the batch, so what is not
  sent has to have room for its copy whatever fills the stash: an eighth of it is kept for that alone, a record
  opens with no more unsent than that holds (`mustSend`, else the batch goes first), and a claim that finds no
  room gives it up for the unsent. What the record itself lent past that and then writes over is copied to a
  place of its own in the run and lent from there (`putApart`). A write that comes only once the call has returned - a lock's, a
  storage a `DISCARD` left - is claimed at the record's end where it finds no room (`claimAtEnd`). A Direct3D 9 texture of video memory
  nobody can lock has no storage in the program's memory (`takesSources`): what updates it is lent
  and taken up from there, whichever core draws. A texture is taken up from what was lent alone
  (`handed`, `in-place.js`): in a full bottle a page nothing holds goes to the disk, where the worker cannot
  bring it back from, and one still there may be written since. Rows nobody lent stay as the GPU has them,
  so the recording side lends whatever a level going up is to have of the program: the rows a lock wrote, whole;
  all of a block for a volume, a copy taken up whole and a dirty region the program added; and, until one of
  those, what a lock with no dirty update wrote (`loose`, `replay.js`). A range that still cannot be
  lent (no slot, pages or frames that cannot be held) is copied nowhere: the call that
  reads it is fenced - its batch sent, and the program's thread waits until the worker has played
  it (`fence`, a `FENCE` record answered `fenced`; counted in the sender's `fences` and
  `fenceMs`), the frames it reads there kept from going (`keepFrames`). Every wait of the
  program's thread for the worker - a fence, a claim, a full ring, a block still read - is made
  outside the thread's section of the space's frames (`outsideFrames`): the worker may itself
  wait for room, which only a frame that goes out gives. The lending is Cellar's (`openLender`, `openBorrower`), placed in the run's
  memory beside the RAM (`run.place`) and given back when the root ends; a claim stashes a lend
  the worker has not begun, waits out one it is reading, and does nothing for one it has read.
  OpenGL reads the program's memory at
  the call itself, so whatever a call read goes ahead of it - lent the same way where the RAM
  lies in the run's memory: texels, buffer data and the client arrays a draw reaches, each range
  as it is, the call's record carrying its address, length and lend slot (the wire's `LENT`
  section), read by the worker in place for the call and then marked done. A draw's client
  indices and vertex ranges are kept by the renderer in buffers of its own, by their range
  (`opengl/kept-ranges.js`): the recording lends one again only where the engine's write watch
  finds it written since its last lend, and the worker binds its copy otherwise; both sides keep
  the same ranges, walking one list in the order the draws read them, and let go of what no draw
  read for 60 frames at the same swap (`KEPT_FRAMES`), or past 32 MB. What the engine counts
  as kept the worker has taken before anything may leave the draw: a ring's record at its turn,
  any other draw before what its programs are is asked. Should one be missing all the same (a room
  refused), the worker says so (`unkept`, `rangesLacked` in the report) and every range is handed
  again. A range that could not be
  lent goes in the record as read in place (`READ_IN_PLACE`), the call fenced. Held pages
  (`holdPages`, `memory/internal/page-holds.js`) keep no lend: which lends read a page in place
  is the lender's own index to answer (`outOver`, through `Lender.reader`), so a lend the worker
  never reads keeps only its own pages closed, and a store's look costs its pages, not the lends
  outstanding. A thread's stack is not held while its stores through `esp` go untested (cork's
  `looseStacks`), as no closed page would stop them: a range there - a stack array handed to
  `glBufferData` - is lent and stashed at once, its copy's room taken at the lend (`untested`,
  `lending.js` `stashed`), the copy a store's claim would have made. So is a range of 16 KB or less (`SHORT`, `fence.js`),
  which costs less to copy than to hold, held only where the stash has no room - of OpenGL's and
  Direct3D 10 and 11's, whose played sides read nothing beside what they are lent; Direct3D 7 to 9's
  reads a page written again whole. So is a longer one the
  program wrote while a lend of it was still to be read (`raced`), for some 640 KB of its copies
  (`rewritten`), about what such a store's fault costs; it is then held again, and copied for
  twice as long if raced for at once. A store that finds the read ended is no race, and mostly
  finds the page open: a batch sent and a frame played open the ranges read by then
  (`PageReader.look`). The memory layer keeps the ranges it closed, a few looked at as each hold or
  trapped store comes - first whether the range's own lend still reads in place (one load,
  Cellar's `readsInPlace`: a lend stashed reads the stash), the lender's index asked only once
  it does not - and opens those nothing reads in place any more; a trapped store
  also opens whole each range over its page that its claim left read in place by nothing, rather
  than a trap at each of its pages. A store of the program's
  into a held page - its own data beside the range included - on any executor, or a host write
  over one, claims what reads it first, and a claim that waits more than 10 s on a read is a loss. Such a wait answers what its
  thread is asked meanwhile, as every blocking Cellar wait does: on the thread that holds the run
  cache's keeper, `process/run-cache.js` gives Cellar's `whileWaiting` the keeper requests of the
  worker it waits for, which would otherwise wait on it. The diagnostics count what was lent as
  `lentReads`. The DirectDraw surfaces Direct3D 7 draws into
  cross by number and are described again when they change. A renderer on the engine thread reads
  the bytes at those same moments, so the picture comes out the same wherever Direct3D draws.
- **What the graphics thread keeps of the program's memory.** Nothing: every played root reads
  the program's RAM in place (`remote/in-place.js`, made by `playedInPlace`), addressed whole as
  the wire sends an address (a 64-bit process's memory past 4 GiB is its own, not the low
  dword's) and read through the guest memory port at the process's width. It keeps only which
  pages it was handed - lent, or read in place where a call was fenced - for its write watch
  (`remote/write-stamps.js`). What it writes during a
  call goes nowhere, as the recorded device wrote it and answered the program; what it writes
  outside one (pixels read back) is written in place by the root's `writeBack`. A call that
  waits for a surface's pixels gives their place with it, its pages held till the answer
  (`remote/read-back.js` `offer`), so that the program is woken once; a place that could not be
  given, or that the program wrote to meanwhile, is asked for when the bytes are there. A program
  that locks a target every frame is given the lock before its pixels, which are asked for at the
  first touch of them (`remote/given-locks.js`, decision A375). A root made
  without the run's memory to read from - no shared RAM, no frame table, no `holdPages` - is
  refused, said, on both sides: a recording needs a transport that lends, and the worker a
  lending. On the program's side the recorded device reads and writes the program's memory
  through the same port, observed (`system/port.js` `observed`): the recording is told each
  address and length, and lends it.
- **What the GPU holds.** Every buffer and texture is made on a WebGPU device through its ledger
  (`webgpu/ledger.js`), one a device, whichever thread it is on: it wraps the device's own
  `createBuffer` and `createTexture`, and the report (`gpuMemory`, the graphics thread's under
  `worker`) says the bytes alive now, by what holds them - guest texture, render target, swap
  chain, buffer, staging, uniform ring, stand-in -, the most they came to, what the run made, the
  heaviest labels, and what was let go of without `destroy()`, whose memory waits for the
  collector. Bytes are the format's, over every level, layer and sample; a driver's padding is not
  seen. What an owner made goes back at its end (`webgpu/internal/scope.js`): a Direct3D device
  has a scope of the backend, and so has each root on the graphics thread, so a process that ends
  with its devices held leaves nothing. Frames are counted for each scope alone: what an owner lets
  go of waits for the recording it has open, whatever another process presents. A Direct3D 10 or 11 resource's GPU objects live while the
  resource, a view, another device's object of its share or its swap chain does, and are destroyed
  once the frames that read them are submitted. What two roots share, of Direct3D 9Ex and of 10 or
  11, is one texture of the thread's own backend, gone with the last renderer over it
  (`internal/sharing.js`); each root has rings of its own, so from the first share on a mark is put
  in them wherever the program goes from one root to another, and the second is read on only once
  the first was played as far (`remote/order.js`). The bytes of the worker's
  buffers and textures also come with every frame it presents (`worker.deviceBytes`), so the memory
  zones have them in play, when nobody asks the worker.
- **Pipelines, layouts and bind groups** are kept by what they were made from, in one kind of
  cache with one rule and one limit (`webgpu/internal/object-cache.js`): two generations, an entry
  asked for again moving to the newer, the older gone when the newer comes to 20 MB of the GPU
  process by what one of its kind was measured to cost - 320 pipelines, 4096 bind groups. What
  the last whole frame asked for stays however much it is (a turn waits for two frames shown). A shader module is not kept: alive it costs several
  times the pipeline built from it, so it is held while something builds from it and weakly after
  (`webgpu/internal/shaders.js`), its memory going when the collector takes it. A stand-in texture
  goes with the depth buffer it is the size of.
- **Texels a device keeps.** Every device keeps the texels it holds past the call that made them
  in one texel store (`internal/texel-store.js`): a body handed over is readable at once, in
  place, and moves into the run's cache (Cellar) under the root's own names once the cache grants
  its room, asked for without waiting; idle there, it goes to the disk. A root drawn in the
  graphics worker is given its names there; one drawn on the process's own thread takes them from
  the cache layer (`owner('texels')`, numbered by the run's keeper, its room taken through that
  thread's reader as a body is put), let go of with the graphics layer. A process in a worker
  of its own is served names the same way, numbered by the keeper across its link, its roots in
  the graphics worker by a channel it sends the keeper's thread (`process/run-cache.js`
  `remoteCacheOwners`). Every body goes to the cache on its own and takes its length in the cache's
  grains (512 bytes), a body under a grain one grain. A body the cache refused room for (none left), one with no
  names under its store, or one the cache cannot give back is a `loss` and reads as zeros: no
  copy is kept outside the cache. An OpenGL level's texels are the
  device's once a draw uploads them. Until then the graphics thread offers them, and the blocks of
  a level kept as S3TC, about once a second to the store (`opengl/gpu.js` `spill`, `store.offer`);
  nothing on the graphics thread holds them once they moved. An offer is taken only while the
  bodies waiting for their room stay under the store's in-flight limit (32 MB, the cache link's
  `inFlightLimit`): a level load cannot stage more than that outside the cache's budget, the rest
  stay the levels' own and are offered at the next pass; an offer the cache refuses room for goes
  back to its level, not lost (the level has another use for it, unlike a `put`'s body). A draw's upload of a level reads them where
  they wait (an S3TC level's blocks too, uploaded as blocks or decoded on their way up), and they
  wait on until the level is let go of; any other reader of the level (a write in place, a
  read-back) takes them back as they were, copied once out of the cache. An upload or a depth
  write that waits in its frame's order (a level written while the frame being recorded already
  samples it) hands its bytes to the store as they stood, and the replay reads them there: an
  OpenGL frame lets them go once it is replayed (`opengl/gpu.js` `keptForReplay`), a Direct3D 8
  or 9 frame with its arena (`d3d8/render.js` `releaseFrame`). An upload that goes to the queue
  at once keeps nothing of its own: a Direct3D 8 or 9 level is taken out tight from its rows,
  widened to the format the backend samples, or decoded from S3TC on a device without block
  compression in the renderer's rooms (`d3d8/render.js` `rooms`), scratches held in the run's
  cache and reused by the next level, so a texture written every frame grows them once; on a
  root drawn in the graphics worker they are held under the root's names there, a root that
  lends guest memory too (the program's thread waits on the worker only for a lend being read,
  which asks the keeper nothing). A room the cache has none for is refused (`NoRoom`): the
  call fails, and where the graphics worker plays it, it alone - or the one record of a ring - is
  not made and is a loss (`internal/lost-rooms.js`), as the program has gone on. Before that the
  worker gives up a reserve of 1 MiB it holds for it (`cache/scratch.js` `createReserve`), and
  holds it again at the next frame shown: no room a frame of Direct3D 8 or 9 asks for is larger -
  a level goes up in bands, a buffer that is not dynamic straight from guest memory, and a dynamic
  one the cache has no room for as that one does. Direct3D 10's
  converted formats, each volume slice in its place, are bytes of the call, gone when it
  returns. A
  DirectDraw blit goes over the program's memory in place, each surface where its rows lie, by the
  crate that keeps every surface of the process
  (`d3d-device-rust`, `ddraw/table.js`); a surface whose pages are apart or away goes
  by a copy of its rows and back, and a copy over itself or into DXTn blocks has a room to work in:
  three scratches held in the run's cache. The WebGPU backend's copy of its
  uniform ring on this side (`webgpu/internal/bindings.js` `createUniformPool`), in
  pages of 1 MiB, as many as a frame needs and a recorded frame still holds
  (an OpenGL draw's parameters are written straight into the slot it reserves there), each dynamic buffer's copy of its bytes from its
  first lock (`webgpu/internal/buffers.js`, `room`) - but a Direct3D 8 or 9
  buffer that is not dynamic, whose bytes are guest memory's alone and go up from there (decision A302) - and the picture the presenter converts a surface
  in guest memory into on its way up (`webgpu/internal/presenter.js`) are scratches the same
  way, where the graphics layer made them; the run's presenter, which the run makes outside
  the layer, holds them under names of the run's own (`RunCache.scratch`), and the backend in
  the graphics worker under names the run hands it when the run starts (`remote/connect.js`
  `lendBackend`), refused until then. A picture sent to another thread as bytes - a
  process in a worker of its own (`host/process.worker.js` `sendFrames`), or the graphics
  worker's frames where the page cannot take a picture from it - is written into memory held in
  the run's cache. The sender tells the engine the range and frame dimensions over its Cellar
  link. The engine uploads those bytes in place, acknowledges the serial in run memory and rings
  a Cellar doorbell (`remote/shown.js`), which lets the hold go, and the cache takes the room
  back. One with no room there is not sent, and is a loss (`unsent` in the presenter's report). A Direct3D 8 or 9 frame's uniform arena, which its
  draws take their blocks from and its replay reads, is memory held in the run's cache
  (`d3d8/render.js` `createUniformArena`, `cache/scratch.js` `hold`), one hold a generation:
  outgrown mid-frame, it holds a larger one and lets the old go only at its next reset, after
  the frame that read it replayed, and all of them when the device goes. What a level's load
  needed goes back as the game is played, by one rule (`cache/scratch.js` `Use`): once in 120
  frames shown, an upload's room, an arena or a page of the uniform ring that is over twice the
  most asked of it in them is let go of, and an arena no frame took in them. A draw takes a block
  there only where its constants hold other bits than the last draw's of the frame
  (`webgpu/internal/kept-block.js`): each forms its block whole, a shader stage's float
  registers up to the last its shader reads and the few the renderer adds, or the fixed
  function's, and one that holds the same is read again, laid in the uniform ring once. Direct3D 10 and 11 lay
  a constant buffer there too, once after each write of it, and bind it at an offset: up to
  16 KiB, as many a stage as half of what the GPU allows a pipeline, and none the GPU wrote;
  the others are bound as themselves.
  A stage's integer and boolean registers are blocks of their own, bound only where its
  shader reads one. The glyphs GDI draws
  text with (`gdi/fonts.js`) are pages of the run's cache under `glyphs/`, each a face's request
  and a run of 32 codes: a record a code (its advance, its box, where its coverage starts) and
  the coverage of the glyphs drawn so far, a glyph drawn for the first time putting its page
  again with it added. Named by what they hold (a family a program added a face to is named by
  that face's bytes), they are shared by the run's processes; one the cache lets go of is drawn
  again as it is asked for, and one it has no room for is read where it was built for that
  read and drawn again at the next, counted (`pagesRefused`). A font asked for
  unsmoothed, any font on a surface of eight bits a pixel and fewer, and GetGlyphOutline's one-bit
  bitmap have glyphs of their own: laid where the strokes fill whole pixels (`gdi/whole-pixels.js`)
  and then cut at half a coverage. A glyph is read in place (`glyph(code, font, read, arg)`): TextOut,
  GetGlyphOutline, DirectWrite's system faces and D3DX's font read its coverage inside the
  read, and D3DX's font reads it again when it writes its page of the device. An OpenGL sized level's RGBA, which a read-back or a copy makes from its
  bytes on a device, is made again at each read and not kept; the processor's rasteriser keeps
  it, and an S3TC level's texels decoded from its blocks, while the level is unchanged, in memory
  held in the run's cache (`opengl/objects.js` `rgbaCache`, the context's `holds`) that
  it samples in place, let go of when the level is written or leaves its texture. A display list keeps an
  S3TC rectangle's blocks, not its texels, and its own copy of every byte array a call hands it.
  An S3TC or sized compressed level's kept blocks are memory held there too
  (`opengl/context-textures.js` `keptBlocks`), and so are a level's bytes taken back from the
  texel store (`opengl/level-spill.js`), each let go of with its bytes, at once: uploaded and let
  go by the device, or handed to the texel store and moved into the cache, the hold goes too
  (`internal/held-bytes.js`), never left for the collector; so does a level that leaves its
  texture - given again, removed, its texture deleted (`opengl/objects.js` `TextureLevels`):
  a load that replaces its textures finds no cache full of levels no one has. No room for blocks
  is `GL_OUT_OF_MEMORY` and a loss. Once a device that takes S3TC as BC holds a level's blocks,
  they are let go here too (`gpu.js` `blocksGo`): `glGetCompressedTexImage` and `glGetTexImage`
  read them back from the device (`readBlocks`, the caller waiting as for `glReadPixels`), and a
  `glCompressedTexSubImage2D` rectangle goes up as blocks of its own (`blockWrites`). On a
  device with ASTC and no BC the blocks go up as ASTC's, made a row at a time in the staging
  buffer (`webgpu/internal/astc.js`, Direct3D 7 to 11's too), and are kept here: they would not
  read back as the program's.
  A level asked for in an S3TC format and given whole as texels (`glTexImage2D`) is compressed on
  the way up, as a driver does it: a compute pass (`webgpu/internal/block-encoder.js`) reads the
  texels where the upload staged them and writes BC blocks into one small buffer, copied from
  there into the texture; from then on it is a level whose blocks the device alone holds. Its
  blocks are the ones `media/internal/s3tc.js` makes, byte for byte
  (`tools/gates/block-encoder-gate.mjs`). A texture stays texels where the device takes no BC, its
  base is no whole number of blocks or it makes its own levels, and goes back to texels, for good,
  once one of its levels is written in part or drawn into (decision A348).
  An S3TC level a device takes decoded (a base level of no whole blocks, levels a draw makes,
  texels written into it) or a read decodes goes into one room the context holds there and
  reuses (`decodeInRoom`), not into memory made for each level; a level made with no data
  (`glTexStorage2D`, `glCompressedTexImage2D` with none) holds zero blocks there, so blocks
  written into it later keep the texture BC.
  An OpenGL buffer object's store is memory held in the run's cache (`opengl/context-arrays.js`
  `storeFor`, the context's `holds`), made by `glBufferData` and `glBufferStorage`, let go of when
  the store is made again, the buffer deleted or the last context of its share group; where the cache has
  no room the call is `GL_OUT_OF_MEMORY`, said as a loss, and the buffer keeps the store it had.
  With a graphics worker the store is the worker's alone: the engine keeps none until a call there
  reads a buffer's bytes (`storesAsked`: a read, a map that shows them, the bounds of indices over
  client arrays, an unpack buffer), which waits for the worker's answer once and keeps them from
  then on; `openglStoresAsked` counts those by call. There `GL_OUT_OF_MEMORY` is not raised
  (decision A332). A linked program's uniform values are memory held there as well
  (`opengl/context-glsl.js` `executableOf`), written with the link's defaults where they lie and
  let go of with the executable; no room is `GL_OUT_OF_MEMORY`, said as a loss, and the program
  keeps what linked last. An OpenGL context's matrix stacks, one a mode and one a texture unit, of
  the depths it answers for them, lie in one place of the run's memory with the cells its
  arithmetic writes into (`opengl/matrix.js` `placeMatrices`): placed at the context's first
  matrix call, changed where they lie, and given back when the context is deleted or its root
  ends (`root.js` `close`, which the graphics worker calls as the root goes). A draw's caches of
  them compare the context's version, which moves only where a value changed.
  On the processor a level's own bytes - its RGBA texels, a sized level's data, its kept S3TC
  blocks - go to the texel store once no draw has sampled the level since the look before
  (about a second of swaps), through the same accessors as the device path's
  (`opengl/level-spill.js`, `opengl/processor-levels.js`), its held RGBA let go of with them;
  its first reader or writer takes them back. A game loads
  every texture of a level and draws a part of them: in the Doom 3 demo's first level, 1323 of
  2132 textures held 88.5 MB this way. Once uploaded, they are let go; a read of the level's
  image (`glGetTexImage`) by the context that draws copies it back from the device, once what
  the context recorded before it has run (`opengl/gpu.js` `readLevel`). A level the device
  holds alone lies in the copy it went up, was drawn or copied into (`gpu.js` `homes`). A draw
  samples only the current copy, and every level of its chain is in it (`placeLevel`): carried
  from its home - copied in the same format, drawn across into an RGBA copy where texels
  written into a level of blocks changed the copy's form - or uploaded from its own bytes; a
  carry that cannot happen is a loss, and the level goes up from its bytes. A home is a source
  for a carry, never a reason to skip a write: a write into a level whose home is elsewhere
  moves the level (carry, then apply), blocks written into a level drawn across from its home of
  blocks go to that home and the level is drawn across again. Which levels a copy holds is one
  test, the copy's own (`holds`: the level's place in the chain, its size, a sized level's
  format and layers), asked where a level is placed, uploaded and drawn into. A level not of
  the chain that is drawn into gets a surface of its own, its home from then on; each draw into
  it first takes the level as it is - carried from its home where the chain took it meanwhile -
  and the writes since. A box written into a sized level goes up slice by slice, so the rest of
  a layer the device drew stays the device's. A read of a level the device holds alone first
  sends the writes this side has not sent where the level lies (`applyWrites`: through the copy
  where its chain holds the level, else into its home, or moved to a surface of its own where
  the home cannot take them), then reads every layer there, decoded where it lies as blocks; a
  sized level's bytes are read back where the device keeps them unconverted (`readData`). `opengl/level-homes.itest.js` is the gate: seeded
  programs of uploads, texel and block writes, base and max level changes, draws into parts of
  levels and layers in and out of the chain, every sampled level compared with a model of the
  texture, a level read back after every step, and the run's cache holding nothing of a
  texture once it is gone. Texels written into a level are its own, held in
  the run's cache and let go of with it (`opengl/objects.js` `ownRgba`).
  A list of OpenGL in Rust keeps a call that is no record by its own words (`listed.rs`), and a
  draw with a shader's arrays, or of instances, by the rows it reads, as they were.
- **A load's uploads go by the piece** (`webgpu/internal/uploads.js`). A browser keeps an upload's bytes until
  the GPU has done the submit they go with, and a program that loads shows no frame to submit. So
  uploads between frames are submitted 8 MB at a time, and the graphics thread plays no further
  batch while more than 24 MB is submitted and not done; one texture larger than that still goes
  whole. Block-compressed levels share staging buffers of up to 1 MB and one encoder, submitted ahead
  of the next frame, of a texture's destruction, and of a direct write that would overtake
  them. `game.mjs` prints the most that was under way. A submit with uploads in it goes under an
  error scope, and its buffers and copies are kept until the device answers
  (`webgpu/internal/upload-batch.js`): refused, it would leave all its textures empty for the run,
  so each copy is made again in a submit of its own. A bad one is lost alone, said with its
  texture, place and rows; none goes over what was written since. `uploadFigures` counts the
  submits refused, the copies made again and those lost.
- **The Direct3D 8 and 9 command ring.** A program sets states, transforms and textures hundreds
  of times a frame and locks a buffer around every draw. Those setters and draws, a buffer's
  `Lock` and `Unlock`, and the getters of render states, transforms, texture stage states and
  the viewport (and Direct3D 9's sampler states) run in the guest: a setter or a draw writes a
  record into a ring in the device's block in guest memory, a getter reads the value its setter
  wrote there. A texture's `GetSurfaceLevel` and `GetLevelDesc` and a surface's `GetDesc` read
  the pointer and the description the host published once in the texture's and the surface's
  own blocks. A texture's `GetLevelCount`, a buffer's `GetDesc` and every resource's `GetType`
  never change and are answered there too; `GetLevelDesc` of a cube or volume texture and a
  volume's `GetDesc` are the host's. What is bound - textures, streams, indices, and Direct3D 9's shaders, declaration
  and vertex format - is kept there as the pointers the program gave, and handed out with a
  reference taken (`seam/routines/bound.js`); a cube map's `LockRect` finds its face's level as a
  texture's does. A method the ring has nothing to do with is answered with the ring left as it is
  (`seam/apart.js`), and `getters-contract.itest.js` holds every other one without a routine to a
  reason. The host makes the ring's calls, in order, through the device's own methods on
  its way into any method of its own (`graphics/seam/shadow.js`, `d3d8/commands.js`), and
  between the engine's turns once the ring holds 16 KiB of records (`drainRings`), so a frame
  reaches the graphics thread in parts while the program builds it - only where no routine
  holds the device's lock then: one may be stopped on a held page that the engine's thread
  would answer only after the wait gave up.
  With a graphics worker the engine's own device makes no call of the ring that only sets a render,
  stage or sampler state, a matrix or shader constants: it lays the values down in the ring's order
  and makes one call a state when something there may read them, a getter that reaches the host, a
  state block, a reset (`d3d8/owed-states.js`). The states a draw reads there, the fill and shade
  modes and the scissor's switch, are set at once; textures, which no draw reads there, are bound
  once at the end of a run of the ring, as no Release of the program's comes within one.
  A routine that finds the device's lock held by another routine looks at it again for up to some
  two microseconds and then goes to the host; held by the host, which may be playing the ring, it
  goes there at once. The report counts the three apart (`left.held`, `left.host`, `left.waited`).
  Direct3D 10's and 11's routines do the same.
  With several executors the routine and the host may run on different cores, and a host that
  reorders stores (arm64) may show one core's stores to another out of order. So a routine
  lets the device's lock go with a locked instruction and publishes a record's length, its last
  word, with `xchg`: the engine makes both atomic there. The host reads each length with an
  atomic load before the record, and lets the lock go with an atomic swap. What the routine
  wrote before, the vertices the program wrote before the call included, is then there too.
  A routine reads a byte of each page it is to copy before it takes the lock or room in the ring:
  a pointer that faults is the program's fault there, with nothing left half done. Every version's
  does so.
- **A draw the engine's device need not make.** A ring is played twice: on the engine's thread, by a
  device that only records, and by the graphics worker, which draws. The first has to hear of a draw
  for what it brings - bytes of a buffer not sent yet, a target drawn into. A walk in Rust in the run's
  memory (`remote/walk-rust/`, `remote/ring-walk.js`) goes over the records first: it lays the states
  and the bindings, passes over a draw whose buffers are known to have nothing waiting and whose target
  was drawn into since it was set, and hands the device the first record it must play. What is known of
  a buffer ends with the run, or as it is locked, given another storage or bound by a call the walk does
  not read. A buffer nobody can write without a lock is known from one draw on. What was sent of one the
  program writes costs a look at its pages: after eight draws with none of such a buffer passed over it
  is asked for after one in sixteen, as where a program appends. The report's `ringWalk` says how many
  were passed over and why the others were not. The objects a run's records name are found before, by one
  pass in Rust over a table of pointers in the run's memory (`seam/ring-names.js`, the report's
  `ringNames`): a pointer leaves it as its object does.
- **Where a ring is read.** A device's ring and its block are read where they lie in the RAM, never
  word by word through the guest's addresses (`createCommandReader`): their frames are pinned while
  the device lives (`memory.pinnedRun`), so they neither move nor go to the page file. That is 64 KiB
  for Direct3D 10 and 11 and, for the others, some 1.1 MB a device or context, 2.1 where the graphics
  thread plays the ring where it lies (`remote/ring-reads.js`; `graphics.ringReads`), let go of with it,
  before its memory goes back to the heap; a process that ends lets go of all. A ring whose frames
  lie apart, or for which a full bottle has no room, is read by address, slower, and looked for again
  each time it starts over. The memory layer's report counts them (`pinnedRuns`: held by whom, their bytes,
  apart, refused).
- **Direct3D 10's command ring.** This version's setters and draws are `void`, so the guest's
  routines (`graphics/seam/d3d10-inguest.js`, written as `@guestCode`) carry every call they
  can with no state to check: the shaders, layouts, buffers, views, samplers and states bound,
  the viewports, scissors and targets, the four draws and the two clears go into the device's
  ring, and the host makes them on its way into any method of its own (`d3d10-ring.js`,
  `d3d10/commands.js`) and, as of Direct3D 8 and 9, between the engine's turns once it holds
  16 KiB. It is 256 KB long. The two copies and a query's begin and end are in it too, but not in the run: the
  host makes each as a call of its own between the runs on either side (`apart`). A timestamp's end is
  the host's at once, as the moment of the call is what it asks. What a routine binds it keeps in the device's block as well (`BOUND10`), and the getters
  hand it out from there, a reference taken on each object, with no crossing and no play of the ring. A
  call of the host's that may bind anything moves the block's turn on, which puts every entry out of date;
  the host's own getter says it again. A view of a resource that can also be drawn into is the
  host's to hand out, as the runtime unbinds it by itself. What a resource maps lives in the program's memory: a map is the
  address, and an unmap reads the pages written since (`d3d10/kept.js`, `GuestStorage`). What was
  written under WRITE_DISCARD or WRITE_NO_OVERWRITE is lent to the graphics worker with no page
  held and no copy made (`remote/promised.js`), its frames alone kept in the memory until the worker
  has read it (`keep` in the memory layer's `page-holds.js`): a DISCARD is given no storage of the
  buffer before
  the worker has read what was left there, and where none is left and no more may be had it waits
  for one. A program that writes under NO_OVERWRITE over what is not read yet has the draw take
  the new bytes, as a real driver's does; with the draw check on (`checkDraws`) that is found and
  said, and such a buffer is lent held from then on.
  The host's copy of every resource's bytes, which a copy, an update and a read-back work in,
  is held in the run's cache (`backingOf`, `cache/scratch.js` `hold`): from the start for one the
  program may map, for another from the first call that writes or reads them. A texture or buffer the
  program cannot map holds none (`unkept`), nor does the backend a copy of the buffer: its bytes go
  to the GPU out of the program's memory, a texture's through room held for the passing, and what is
  asked of them later is copied or read back there; a buffer's bytes that are no whole words are
  merged with the words they lie in at the frame's end (`mergeBehind`). What the program maps lies
  in its memory: a dynamic texture goes up from there, a dynamic buffer through the backend's copy,
  the one kept of it, so that a ring's many maps go up as one write. Kept are constant buffers and an
  indirect draw's arguments (`keptBuffer`), staging resources the program reads where they are
  drawn - one it only writes stays where it writes it (`lent`): a copy out of it lends its box, and
  a map waits, or answers DXGI_ERROR_WAS_STILL_DRAWING, until the copies made of it are read -, the textures the GPU holds in another
  format than the program's, those of a depth buffer's typeless families, and multisampled ones. A
  device recorded for the graphics worker holds of all these the constant buffers and arguments the
  program does not map; a staging resource copied into out of the GPU's is mapped through the
  device that draws (`playedHolds`). It is zero when made, of its length rounded to a page (the cache places it in a block of a power of
  two, or past a quarter of a segment in a segment of its own), under the process's `scratch/<n>/`
  names on the program's thread (in a worker of its own too) and under the root's `resources/<n>/` names in the graphics
  worker; refused (`NoRoom`: the maker fails, a later call is a loss) where the cache has no room. It is let go of with the
  resource's GPU objects, once its last holder went (a view or a share's other device outlives the
  program's last reference) and the frames it lies in are done, read-backs with them; the root or
  the process going takes back what is still held. A
  dynamic buffer's map and unmap run in the guest too: NO_OVERWRITE hands out the storage the
  buffer is on, DISCARD moves it onto another storage the host has let go of (a buffer is given
  more, up to 32, when a DISCARD finds none), and the unmap is a record in the ring naming the
  storage, whose written pages the host takes in its turn (decision A74). Every other buffer
  has a block too, with no storage, for its whole updates: an `UpdateSubresource` of a buffer
  with no box, up to 4 KiB, is a record carrying the bytes, copied as the call is made.
- **OpenGL's command ring.** A context's state calls, buffer data up to 72 KiB and its draws
  go into a ring of a megabyte, two where the graphics thread plays it, in the context's block, found through the calling thread's TEB
  (`graphics/opengl/commands.js`, `seam/routines/command.js`), and the host plays it on its
  way into any other GL call and between the engine's turns, as Direct3D 9's (`drainRings`),
  after those of the contexts that share its objects. A draw (`glDrawArrays`, `glDrawElements`,
  `glDrawRangeElementsEXT`) is the guest's while every array enabled is a buffer object's: one
  of the program's memory would be read when the ring is played, after the program may have
  written it again. `glDrawArrays`, and `glDrawElements` with its
  indices, copies such arrays into its record (`seam/gl-inguest.js`):
  the run of memory that holds them all, up to a page; more is the host's. The indices, up to 72 KiB, are copied when no element buffer is bound. The
  routines that bind buffers, set pointers and enable arrays keep what the draw's routine
  checks in the block (`GL_BLOCK`), and the host writes the context's own after each of its
  entries (`drawSources`); a draw played under another state is said. The routines also say
  whether an error is possible at all: each keeps the arguments it has seen, with the words of
  the block an error of the call hangs on, and marks the block doubtful at any it has not
  (`opengl/proofs.js`). A run that raised no error proves what it kept; an error, or a call of
  the host's that may change what an error hangs on, empties the table. For the buffers written
  it keeps how much each store holds at the least, so that a part within it is in no doubt. An
  error is taken off the context as it is found and kept for the program to ask for, so that
  the runs after it are judged by themselves; `glGetError` is answered with the ring left as it
  is where nothing in it is in doubt. Beside that the block
  keeps what is bound and selected (`GL_BOUND`: the units' textures, the assembly programs, the
  matrix mode and its stacks' depths) and each array's last pointer call (`GL_POINTERS`). A name
  bound for the first time is a doubt, so its object is made before any `glGen*` looks for a
  free one, which plays the group's rings first. With a graphics worker the engine's own context plays a run
  its routines had no doubt of without the calls whose effect it has otherwise (the command
  table's `knownFrom`; `opengl/left-out.itest.js` holds all its state against every call made):
  draws and clears, binds, pointers and array enables, which it takes from the block once the
  run is played (`takeBound`), and program parameters and uniforms, whose getters the worker
  answers. The binds are played where the run also writes into what is bound, or is played
  between turns unless its thread is known to stand between two calls (`threadStands`): it runs
  nowhere and stands inside no routine, where one waits that met a page not there. A doubtful
  run is played whole, so an error, a new name and its object are found as they always were. A
  draw whose copied indices the engine's write watch finds unwritten since before the ring was
  last read names them by their address instead (`playRing`, `kept-ranges.js` `stillAt`): the
  renderer keeps that range, so a graphics worker is sent the copy once and the address after,
  until the program writes the indices again.
  A program parameter given the four words it holds makes no record: the routine keeps in the
  block what its records gave each, the environment's and the bound program's own
  (`seam/routines/repeat.js`), and a write by any other road makes all of it unknown
  (`GL_REPEATS`); `openglRepeats` in the report counts both.
  A function that answers nothing and is still the host's says why in
  `opengl/host-calls.test.js`, which fails for one that does not.
  A run of the ring goes to the worker as one `commands`
  call: its records in pieces, each draw by address a piece of its own, marked kept (its
  header and arguments only) or handed (the whole record). The pieces travel as one run of
  bytes with the cuts between them and their marks (`BytePieces`), which the worker reads
  where the batch holds them, with no view made a piece. Where the context's state then
  forbids reading the indices in place, the worker plays the copy instead, a kept draw's
  record coming as the answer the engine's own play of it gave (`playPieces`). A record's own bytes (a draw's
  indices, `glBufferSubData`'s data) reach the context as a part of the records, the source
  with where they begin (`ByteWindow`), carried that way to the scan, the kept copy and the
  device's ring rather than cut into a view.
- **Direct3D 11 over the same device.** Direct3D 10 put the pipeline on the device; 11 moved it
  to a context. Here one device serves both (`d3d10/device.js`): Direct3D 11's immediate context
  is the device's own pipeline under another interface (`d3d11/context.js`), so a call through
  either version is one call to the device, and every object answers both versions' interfaces.
  A deferred context keeps a pipeline of its own and records its calls; the command list it
  finishes is played on the device from a cleared pipeline. The seam's Direct3D 11 half
  (`seam/d3d11.js`) adds its descriptors to the Direct3D 10 seam's lists for the same objects.
  The immediate context's per-draw calls go into the device's command ring as 10's do: a call
  that means what 10's does is 10's routine and record, and where 11's arguments differ (class
  instances, viewports of floats, a map through the context) a routine of the context's writes
  the record. Compute shaders run as WebGPU compute passes among the draws; a buffer a shader
  may write takes the program's bytes, copies and read backs in their turn among them.
- **A device's GPU memory.** The backend is the module's and serves every device; a Direct3D 8
  or 9 device's renderer makes its surfaces and buffers through a view of it of its own
  (`webgpu/internal/scope.js`). A texture or buffer the program releases goes at the first
  present that finds it bound nowhere; when the program lets go of the device itself, no present
  comes, so whatever its renderer still holds (back buffers, depth, the last frame's releases,
  its rings) goes back then, once what it queued is submitted. A program that makes a device for
  each scene and drops it holds one device's memory, not one per scene. An OpenGL texture the
  program deletes, once nothing refers to it (a framebuffer, a view, another context of its share
  group), gives its GPU copy back once the frames that drew with it are submitted (`deleted-objects.js`
  `collectDeleted`), and so does a renderbuffer, deleted or given other storage. A window's
  surfaces of a size it has no more go once no context draws into them (`letGoOfUnused`), and
  a destroyed window's or pbuffer's when the program next lets go of a context or gives a window
  its pixel format (`wgl.js` `forgetDestroyed`). Contexts current on several threads record side by side: each
  recording has its number from when it opens (`Cuts.open` in `scope.js`), so whatever is let
  go of or written over waits for all those open, whichever is shown first. A context that never
  swaps is sent once others have recorded eight more, and any recording once it holds 32 MB of
  commands, uniforms and texels and of what was let go of meanwhile (`recordingInto`): the call
  that filled it waits for its replay, and on the graphics worker the calls after it wait in
  the ring (`remote/opengl.js` `spent`).
  `gpu-allocation.test.js` counts each API's textures on the device, by format
  and size, on both threads that draw.
- **Dynamic buffers.** A program may write a dynamic buffer through the pointer a lock gave it,
  after the `Unlock`, and draw from it with no lock between, so a draw sends what changed in the
  range it reads since the buffer was last sent. Only the part of the range on pages written
  since the last comparison is compared. A store into a watched page marks it by the same
  page-flag test that finds translated code: the first store after the page is armed makes one
  compare-and-swap. The host's writes and a worker's
  writes in place mark it too. The cpu layer's write watch (`cpu/internal/write-clock.js`) gives
  each buffer its own view of the marks, since one look arms a page again for everyone, and takes
  a page armed while another executor was running guest code as written until that run has ended:
  a store tested before the arming may land after it unmarked. Any buffer an unlock has sent
  whole, dynamic or not, is watched the same way from then on, and its next unlock sends only the
  pages written since. A loop that streams stores into watched pages marks the pages its next
  turns may reach once, before them, and runs its stores untested.
  The graphics thread takes in the bytes a call was lent of a buffer as it plays the call
  (`remote/in-place.js` `brought`), and reads no others of it: the program may already have
  written those for a later one.
- **A DISCARD in the guest.** A `DISCARD` of a dynamic buffer while the ring still holds draws
  the host has not made would write over what those draws read. Rather than leave it to the host,
  which would make the draws first, the first such `DISCARD` of a buffer gives it another storage
  of its length (`d3d8/device-buffer.js`, two at most). From then on the guest's `Lock` moves the buffer onto
  a free one, writes the move into the ring (`Buffer.Rename`) and goes on writing there; the host
  makes the move in order with the draws, so each draw reads the storage it was made with, and
  frees the storage left. What the buffer held outside the range locked comes along, copied by
  the guest from the storage left: the host's DISCARD keeps the storage, and a program may draw
  what it wrote before a DISCARD past the range it locked (decision A52). Each storage is sent
  whole once, then by the pages written since. A draw
  from a dynamic buffer reads its indices, as its vertices, out of guest memory at the draw. No
  move while a lock taken in place (with no draw in the ring) waits for the host to replay it
  before the ring's next run, nor for a lock the host would refuse. A dynamic buffer held locked
  under NOOVERWRITE is not replayed at the host's entries: its draws read it. The buffer's one
  copy on the GPU holds the storage left after a move, so the pages of the storage moved onto
  count stale: a draw uploads what it reaches of them, an unlock only what was written.
- **A draw from a buffer still locked.** Direct3D does not allow it and drivers draw from the
  memory the lock handed out, so a draw reads what the program has stored there by then, in any
  pool: a recorded one is lent those bytes with the call, and a draw before it, not submitted
  yet, that read others there keeps them (the buffer's copy on the GPU is renamed under it).
- **Who waits for whom.** `Present` waits for the graphics thread only when it is more than two frames
  behind. It does wait for the display, as a driver does: under every presentation interval but
  `IMMEDIATE` (windowed Direct3D 8 only under `COPY_VSYNC`) the calling thread stops until the next
  blank of the guest's raster, or as many blanks on as the interval says, at the rate of the mode
  the device asked for when the display lists it and 60 Hz otherwise; how often the page shows a
  frame does not pace the program. Of several frames between two refreshes of the page's display
  the newest goes onto the canvas, at the refresh (decision A30). OpenGL's `SwapBuffers` waits the
  same way, as many blanks on as `wglSwapIntervalEXT` set (one unless set, none for zero), once
  three frames wait to be shown.
  A frame the graphics thread holds is counted for its blank as any other, and its call answers
  at the later of the two. Only the calls whose result only the renderer knows wait for
  an answer. For Direct3D 8/9 those are `GetData` on a query other than an event or occlusion
  query, `GetRenderTargetData`, `GetFrontBuffer(Data)`, plus `LockRect`, `GetDC` and `CopyRects`
  out of a render target something has drawn into since it was last read back
  (`graphics/internal/target-pictures.js`). And
  what waits is the program's thread, not the engine's: the bridge parks it in the scheduler,
  and the program's other threads keep running. An event query answers on the program's side.
  An occlusion query's count is asked of the renderer once its end is issued, and the program's
  polls are answered `S_FALSE`, as a driver answers them, until the count comes back; each answer
  brings every other count the renderer already holds, each marked with the `Issue(END)` it
  belongs to, and the renderer sends each count unasked once it has it. Direct3D 10 and 11's
  occlusion queries and OpenGL's queries go the same way (`graphics/remote/counted.js`): "is it
  there" is answered on the program's side, and only `GL_QUERY_RESULT` waits. A query polled a
  second time in vain has the recording it ended in drawn, if a swap did not send that already,
  so a program that polls with no swap is answered. An answer into OpenGL's query buffer is such
  a poll too, and a result asked for there is in the buffer once the call is over. "Is it there"
  each side puts in its own copy of that buffer as it knows it, so for a moment the program may
  read 0 where a draw reads 1: both are answers GL allows.
- **Shaders.** Direct3D 8/9 shader bytecode is parsed and translated to WGSL
  (`graphics/d3d9/shader.js`, `wgsl.js`), as is Direct3D 10 and 11's shader model 4 and 5
  (`graphics/d3d10/wgsl.js`), whose doubles WGSL lacks: they are IEEE binary64 worked out in
  integers (`wgsl-doubles.js`). For the fixed-function pipeline, WGSL is generated
  (`webgpu/internal/fixedfunction.js`). OpenGL's GLSL 1.10 to 4.60 is compiled on the engine thread
  (`graphics/opengl/glsl-*.js`: preprocessor, parser, checker, linker) and written as WGSL where it
  is drawn (`glsl-wgsl.js`), with GL's built-in state packed into the program's uniform block; ARB
  assembly programs go through `arb-wgsl.js`. The renderer in Rust has a compiler of its own for
  the same versions ([`opengl-core/shader-language`](../../modules/core/src/layers/graphics/opengl-core/shader-language/README.md)),
  which answers and writes the same text.
- **Textures** of up to eight bits a channel go to the GPU as `bgra8unorm`, those of sixteen and
  thirty-two bits a channel as half floats (`rgba16float`, `rg16float`, `r16float`), the formats
  every WebGPU device filters and blends; DXT-compressed ones stay compressed
  (`graphics.compressedTextures` in [`core/configuration.md`](../core/configuration.md#graphics)),
  or are decoded on the CPU where the GPU takes no such blocks, through the one S3TC codec D3DX
  reads and writes them with too (media's `internal/s3tc.js`). The device that draws grants it
  (`webgpu/features.js` `blockTexturesOn`):
  a root played in the graphics worker carries the ask there and that worker's device decides,
  as the program's own thread has no device or not the one that draws. In Direct3D 10 and 11 a DXT volume stays compressed only where the GPU has
  `texture-compression-bc-sliced-3d`, and a 16-bit normalised texture is kept in 32-bit floats
  where those filter: a browser samples its 16-bit normalised formats unfiltered alone. A
  format of three 32-bit channels (`R32G32B32_FLOAT`, `_UINT`, `_SINT`), which WebGPU has no
  texture of, is kept in four, the fourth what sampling one answers. A stage that reads more
  textures than the GPU binds to one (16 at least, Direct3D 128) is not drawn, and says so.
- **Windows on surfaces of their own.** Inside a process the screen is composed as Windows 7's
  desktop window manager composes it (`graphics/gdi/screen.js`): each top-level window draws on a
  surface of its own, unclipped by the other top-level windows, and the screen is the desktop's
  background with the shown windows copied over it, bottom to top. A window moved, raised, hidden
  or closed paints nothing; the screen is composed again. A full-screen picture a GPU drew (an
  OpenGL context, a Direct3D device) has no bytes for the desktop to be composed onto, so the
  windows over it - the message box a program ends with - are laid over each of its frames by the
  presenter from the desktop the process composed (`overlay`), until they go. A windowed device's
  window - a DXGI swap chain's, or the window a Direct3D 8 or 9 present was last shown in - shows
  the device's last frame, not its own surface, which GDI never drew it into: with nothing over
  it, the frame as it is; while it has the screen (full screen, or a window as large as it), the
  frame with the windows over it laid over it (`swapChainShows`); one smaller than the screen with
  a window over it shows the desktop, its own surface under that window. A full-screen
  device whose window is hidden holds nothing: the desktop is the screen, and a box shown before
  that window first appears is seen. Whether a
  Direct3D 8 or 9 present is shown depends on the window it goes into, decided at each present
  (`graphics/seam/present-window.js`): Present's override, else the swap chain's own window
  (the device's for its own chain). A shown window shows the picture and a hidden one shows
  nothing, as under the desktop window manager, so a device made on a hidden helper window
  shows its frames through a chain into the program's visible window. A full-screen device
  owns the screen.
- **What GDI draws on lies where the program reads it.** A surface is a view of the bitmap's own
  memory where that lies in one piece (`contiguous`). Frames of a 64-bit space may lie apart, and
  what `window` gives of those is a copy: there the surface keeps no view, and a draw brings the rows
  its clip reaches to a place of the run's, draws and takes them back
  ([`rows.js`](../../modules/core/src/layers/graphics/gdi/rows.js)).
- **GDI draws in Rust.** gdi32 keeps the handles, the mapping, the regions and the paths; a context with
  pixels hands each call to one command of the run's memory
  ([`drawing.js`](../../modules/core/src/layers/graphics/gdi/drawing.js)), which the crate
  ([`raster-rust`](../../modules/core/src/layers/graphics/gdi/raster-rust/README.md)) draws on the
  surface in place. A context over a window is drawn on the whole screen's surface where the window
  hangs past its edge. What the crate refuses is a loss, never drawn another way.
- **Several processes, one screen.** Each process's user32 tells the run's window manager
  (`win32/user32/manager.js`, on the engine thread beside the window directory) what every window
  of its is (class, title, style, rectangle, visibility), and the manager holds the z-order of
  the run's top-level windows, the one keyboard focus (a window taking it brings its top-level
  window up and takes it from every other, whichever process each is) and the window that
  captured the mouse, for every process alike. Every frame says which process drew it; the presenter keeps each process's
  newest picture and, while windows of more than one process show, composes the screen from them
  by the manager's order, bottom to top (`webgpu/internal/compose.js`). It reads the windows
  showing from a table in the run's memory that the manager's thread writes as they change
  (`system/placed-windows.js`, room for 128), so it can do so on any thread. The page's input goes
  where the manager says: a pointer to the process of the window holding the mouse or under it,
  the keyboard to the process of the window with the focus (`inputTarget`); with no such window,
  to no program. One process or four, on one thread or
  in workers, it is the same manager.
- **Where the frame is shown.** The presenter is two halves: `webgpu/internal/presenter.js` beside
  the processes reads their surfaces, and the run's screen, `webgpu/internal/run-screen.js`, keeps
  each process's newest picture, lays windows over it, applies the gamma ramp and draws on the
  canvas. The screen is on the graphics thread, which is given the canvas once it has answered with
  a device (`remote/screen-there.js` on the engine's thread, `remote/screen-here.js` there), and on
  the engine's thread where there is no graphics thread, on SwiftShader and with `'pixels'`. A
  played frame is copied to the canvas as the worker's task ends, the newest of each process. A
  process's frames come by its ring and its own surfaces by the link, so each picture says when
  its program presented it, on that program's thread, and one older than the newest is not shown;
  of two presents of one device that wait for their pipelines at once, a later one done first
  counts as the earlier. Direct3D 7 to 9 and OpenGL in Rust go on past a pipeline the GPU has not made yet
  (`webgpu/late-pipelines.js`): it is asked for with all the others the next draws need, as a driver
  compiles several side by side, and from the first submit that needs one everything for the GPU's
  queue is kept in its order until it comes - submits, writes with their bytes, what is destroyed,
  read back or shown. No draw is left out; the program is held as by a GPU that is behind, three
  frames on, and where 64 MB of writes are kept its calls are read no further. What has not come in
  ten seconds is made there and then (`latePipelines` in the report). OpenGL ends the commands it
  has open before the first that is late, as they were begun for the GPU itself. The core of Direct3D 10 and 11 keeps its own frames so. A program is told nothing of this: its waits are on the GPU and the raster. A picture the graphics worker drew is
  not copied to be kept: the surface it was drawn into is that picture until the backend says it is
  about to be written, submitted over without a next present, or destroyed (`onScreen`), and only then
  is a copy made (`kept` in the report's `screen`).
  In Safari the canvas stays the page's and each frame is sent to it as an `ImageBitmap`
  (`webgpu/internal/shown-bitmaps.js`). A trial picture is taken before a run's first frame; where
  none can be, the page gives the canvas itself and the report says why. A frame that does not
  reach the canvas is a loss, each reason said once.
- **When something breaks.** If the graphics thread does not open, Direct3D and OpenGL draw on the
  engine thread and a warning goes to the console. OpenGL is played there by the graphics thread's
  own player, each call as it is made
  ([`remote/here.js`](../../modules/core/src/layers/graphics/remote/here.js)); a 64-bit program whose
  image lies past 4 GiB keeps to the JavaScript renderer. What the device still
  owes when it is lost (a pipeline, a shader's messages, a buffer mapped) is refused there and then,
  so nothing waits for it for ever, and an answer owed for over five seconds is said once
  (`webgpu/internal/device-answers.js`). A lost WebGPU device is not recovered for the
  program's devices ([`core/limits.md`](../core/limits/graphics.md)); the screen takes another
  device on the same canvas, so what its windows draw themselves is still seen. The canvas goes
  black, the frames nobody can show are counted (`lost` in the presenter's figures), and the first
  of them is said as a `loss`. An OpenGL entry point that is declared and
  not implemented answers 0, and each call is a loss in the report (`opengl/exports.js`).

Where to look in the code: [`core/src/layers/graphics/`](../../modules/core/src/layers/graphics/) (`d3d7`, `d3d8`, `d3d9`, `d3d10`, `ddraw`,
`gdi`, `opengl`, `glu`, `vulkan`, `webgpu`, and `seam`: the interfaces and exports the program
calls, the routines that run in the guest, the command ring and the raster); the graphics thread
is `graphics/remote/` and [`core/src/host/graphics.worker.js`](../../modules/core/src/host/graphics.worker.js).
