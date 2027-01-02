# Configuration
<!-- covers: modules/core/src/app.js modules/core/src/app-options.js modules/core/src/layers/cpu/module.js modules/core/src/layers/kernel/module.js modules/core/src/layers/win32/module.js modules/core/src/layers/graphics/module.js modules/core/src/layers/audio/module.js -->

What `createApp`'s nested options ([api.md](api.md)) set, layer by layer. Options that exist to
rule something out while debugging are listed apart, under [Debugging](api.md#debugging); they are
not settings to ship with.

## The module contract

- A layer is a module: `{ name, version, requires, create(config, host), diagnostics(), dispose() }`
  (`src/system/contract.js`).
- `requires` names the layers it may use. `host.requireApi(name)` answers only for those, and
  `host.provide(name, api)` only for the layer's own name (`src/system/host.js`).
- `assembleModules(config)` (`src/core.js`) takes `{ layerName: true | false | config }`, orders the
  layers by `requires` and creates them. A disabled layer that another needs is an error before
  anything is created, naming the layer and the one that requires it; one nothing needs is left out, its code not
  loaded.
  A `create` that throws disposes the layers created before it, last first, and the caller gets
  that error; a `dispose` that throws does not stop the rest, and the teardown rejects with an
  `AggregateError` of every cause.
- An unknown name or a cycle is a configuration error before anything is created
- An option of `createApp` or a setting of `cork.config` that has no such name here, or a value of
  another kind, is told once a run as a `divergence` of `createApp`, and the run goes on.
  The names are the types' (`AppOptions`, `EngineConfig`)
  (`src/system/registry.js`).
- `npm run check:boundaries` checks that a layer imports only what its `requires` names.

`createApp` builds every layer itself from its options and wires what the layers need from each
other (memory access, guest calls, COM publishing). The settings below are the ones a page gives.

## cpu

| Option | Default | What it does |
| --- | --- | --- |
| `memorySize` | 1 GiB; 512 MiB in Safari and in every browser on iOS, whose engine pays for a memory's length | The program's RAM: how much of what it is given (its images, its threads' stacks, its heap, its commits) is held in memory at once, not its address space. What it is given past that lies in the run's page file and comes back as it is touched, slower than from memory. The page file is twice the RAM, within half of what the disk has room for; there is none where the run has no disk (`pageFile: false`, or no origin file system on its thread). A gift past the RAM and the page file is refused as at Windows's commit limit (`ERROR_COMMITMENT_LIMIT`), and so is one no page can be made free for as the disk takes no more. `GlobalMemoryStatusEx` reports the RAM as physical memory, and it with the page file as the commit limit. What it reports as available is what can be had then: the run's own tables, rings and executors lie in the same memory and make it less, in a bottle of 128 MiB by a quarter and more. It is the run's one memory (Cellar's `createMemory`, rounded up to a power of two, 16 GiB at most: a bottle past it is refused before anything is built, and past 4 GiB the memory is a memory64), and every process is a space of it: its address space is Windows's whatever the RAM - 2 GiB, for a program linked large-address-aware 4 GiB under WOW64 or 3 GiB on a 32-bit Windows (taken as started with /3GB), a 64-bit one's 16 GiB, the space past 4 GiB handed out by reservation once the space below has no room or for one of 256 MiB or more, and an image linked past 4 GiB with no relocations (a game at 0x140000000) placed at its own base - laid out over frames of the memory: each 64 KiB the program is given takes 64 KiB of the RAM, which may go to the page file when cold. No process has a memory of its own; the options that chose one (`cpu.space`, `cpu.grow`, `cpu.guestCharge`) are refused. A `memorySize` past 2 GiB still makes `machine` `amd64` unless named. What the program holds is counted as the guest's in the run's account ([Memory zones](#memory-zones)). |
| `residentMemory` | `memorySize` | How much of the RAM the program is told of lies in memory at once (Cellar's `resident`), at most `memorySize`. The coldest of what the program is given past it lies in the page file and comes back as it is touched. For an engine that never gives a page of a wasm memory back, where a program keeps much it does not read. It is no wall: where the program uses more at once the memory grows, for good, 4 MiB at a time, up to `memorySize`. What the program is told and its commit limit are as without it. Not looked at where the run has no disk. |
| `machineMemory` | the RAM and the page file | The machine's memory in bytes: what the processes of the run are given together, in memory and in the page file, never passes it. Its account counts, by kind: each process's frames as it is given them (its heap, its commits, its images, its stacks) and its own range of the run's memory (its state, cork's tables, its frames' head), taken at its start, and nothing ahead of it; the run's cache's segments (`cache.budget` at most) and its keeper's own records beside them. The engine's own parts and the translator's modules take nothing of it: they are the tab's (`tabMemory`). A take past it first has the run's cache let cold bodies go for it ([Memory zones](#memory-zones)), and where that makes no room refuses the allocation that asked for it (`HeapAlloc`, `VirtualAlloc` answer nothing, a commit with `ERROR_COMMITMENT_LIMIT`; a library `LoadLibrary` would map fails with `ERROR_NOT_ENOUGH_MEMORY`); a process asked for while it has no room for the process's own range fails at once, as CreateProcess does at the commit limit, never waiting for another to end: a child fails to start with STATUS_NO_MEMORY, which its parent hears as the child's exit (a bottle smaller than its first process: the app is not made, `MACHINE_MEMORY`). It is a commit limit, and a Windows commits no more than its RAM and page file hold: a `machineMemory` past the run's memory's `limit` (the RAM with its page file, the RAM alone with no disk) is that limit, said once as a divergence (`machineMemory`), and a `memoryBudget` whose machine's account promises more is refused by `createApp`. Each process holds its part apart, and what it held comes back to the run when it is gone, however it ended. `diagnostics()` reports it under the cpu table's `machineMemory` (the account's figures: limit, used, usedPeak, refused, room asked and made, by kind and by holder). Unset, it is the commit limit, the RAM (`memorySize`) and the page file: one limit for the processes together as for the program. |
| `tabMemory` | none | The tab's memory in bytes: what the shell holds outside the guest's memory, in an account of its own. It counts, by kind, the engine's own parts (the tab itself before any program, each process, each executor's worker, a process's tables) and the translator's modules, each byte weighed for what holding it costs (its compiled code, the engine's state beside it), a module the run keeps for every process charged once, to the run; where named, the regions every process shares are sized to a thirty-second of it. Past it a translator lets its coldest modules go and translates them again when asked, and an executor it has no room for is not opened. `diagnostics()` reports it under the cpu table's `tabMemory`. Unset, it has no limit. The graphics device's memory (the GPU's process) is counted by neither. |
| `cache.hotMost` | `{ blocks: 32 MiB, volume: 8 MiB }` | The most of a space of the run's cache kept in memory, in bytes, by the space's name (`blocks`: the bundle's; `volume`: what a process in a worker keeps of the files it read; `texels`; `translations`): what was used longest ago is past it and goes to the disk, or for `volume` goes, read again as it is wanted. Another name is an error. Without a disk it bounds nothing. |
| `cpu.cores` | automatic | How many processors the program is told it has, 1 to 32, and how many executors run its threads at once: past the process's own thread each is a worker over the same memory. Unset, a browser page gets two fewer than the host's processors (`navigator.hardwareConcurrency`), which the graphics worker and the browser's own threads take, at least one and at most two: a third holds a tab's memory for no more frames in the games measured, so a program with more threads at work asks for them by name. Safari and a phone get one. Under Node it is `BOTTLIFY_CORES` from the environment, or one. Named, all open before the program starts; automatic, each opens once its threads have waited for one long enough and closes after a long rest ([`cpu.executorNeed`](api.md#debugging)). `executors`, its older name, is refused. |
| `cork.moduleUrl` | beside `core.js` | Where the translator is loaded from, for a bundler that moves it. |
| `cork.config.store` | `null` | Where translations are kept between runs. `null`: nowhere, as the translator in Rust makes them again as soon as they would be read back (decision A363); such a run also lets go of what the bundle had kept before. `'local'`: the origin's private file system, the default with the emitter in JavaScript; a store of your own, when the engine runs on the calling thread (a `TranslationStore`, [`engine.js`](../../modules/core/src/layers/cpu/engine.js); with `withRecord` its batch modules are read in place, and a process with several cores refuses one without `layRecord`). |
| `cork.config.emitRust` | `'alone'` | Which emitter makes the program's wasm: `'alone'`, the one in Rust, in translation workers, with none in JavaScript loaded; `false`, the one in JavaScript, which the package does not have: it is of a build from the sources (`npm run build -- --javascript-emitter`), for a run with no translation worker (`worker: false`) or one that names a setting the Rust does not answer to ([decision A366](../../roadmap/decisions.md)). Asked for in the package, it is an error as the run is made. |

The program is told of one processor for each executor (GetSystemInfo, the process block,
`cpuid`'s count and cores, GetLogicalProcessorInformation, `NUMBER_OF_PROCESSORS`, the registry's
CentralProcessor keys), and `cpuid` answers each executor's number as its APIC id. A thread's
affinity mask names the executors it may run on. Executors the run names all open before the
program starts; automatic ones open as its threads want them, in every run anew. The process's
own executor answers every call the others make, and keeps itself for those answers while a thread
is pinned to its processor: another executor plays that processor. On a thread that may not block
(the engine on a page's own thread), the program runs on one executor, is told
of one, and the cpu layer's diagnostics say why (`executorsRefused`). How threads are placed: [execution in Bottlify](../architecture/cork.md#execution-in-bottlify).

cork's own settings (`cork.config`, `EngineConfig` in `src/layers/cpu/engine.js`) are in
[cork settings](../cork/settings.md). The cpu layer sets `atomic` for a
process whose threads run on more than one executor.

## Memory zones

A 32 MiB bottle can start a 32-bit program that only calls `ExitProcess`. The minimum depends
on the program. The engine reserves 4 MiB of address space for its code and 1 MiB for process
startup. Only the 64 KiB frames covering allocations in those spans count against RAM.

A run holds its memory in two accounts, Cellar's (`createRunAccount`, `src/layers/cache/account.js`),
neither taking room from the other (`roadmap/decisions.md` A243): the machine's, what lies in the
guest's memory, bounded by `machineMemory`, and the tab's, what the shell holds outside it, bounded
by `tabMemory` where named. Every process of the run takes from both on one holder of its own,
given back whole as it ends, by kind:

| Account | Kind | What it holds |
| --- | --- | --- |
| machine | guest | What the program took of its RAM, counted by the frames it was given (its images, its threads' stacks, its heap, its commits), and its process's own range of the run's memory (its state, cork's tables, its frames' head). The RAM (`memorySize`) is a limit on that, not memory made: a frame the program was never given costs nothing. |
| machine | cache | The run's cache's shared segments (`cache` in [api.md](api.md)), one keeper and one budget for all of them: the bundles' blocks decoded, read in place (idle 30 s or pushed out for room, a block goes cold into the origin's store and is read back from there, or, with `bundle.store: null`, is let go of for room alone), the shaders D3DX compiled, the images D3DX's texture loaders decoded, the glyphs GDI draws, the 64 KiB chunks a disc image and a process in a worker of its own read of a drive (let go of for room), the pieces of what the program wrote (8 MiB of them being written, held there; a write it has no room to hold is a full disk; see `pageFile` in [api.md](api.md)), the host's copy of each Direct3D 10 and 11 resource's bytes, each Direct3D 8 and 9 frame's uniform arena, the RGBA an OpenGL context drawn on the processor samples, every OpenGL buffer object's store, and the scratches graphics keep between calls (held for as long as they live, never let go for room); at most `cache.budget`, 224 MiB unless said (the 64 MiB of blocks a start reads before its first frame among them); where the cache lies in the guest's memory (a process in a space, a bottle of 16 GiB at most) no budget unless said: the bottle bounds the cache and the guest together, and a guest allocation with no room has the cache let cold bodies go for it. |
| machine | keeper | The run's cache keeper's own records beside its segments: the index, the names, the segments' room lists. |
| tab | engine | The engine's own parts, measured costs (`roadmap/decisions.md` A245): the tab before any program, in a browser; each process; each executor's worker; a process's tables. |
| tab | translation | The translator's modules, by their wasm bytes weighed for what holding them costs (an estimate: a factor, not the engine's measured code). Past the tab's limit a runtime lets the modules gone longest without running go, and brings one back from the translation store when it is reached again; where none is left to let go, the module it runs is taken past the limit, said as a loss (`the translator holds ... past the tab's memory`). |

A take of the machine's that does not fit asks the run's cache for room: empty segments go, then
the bodies no one reads, the least recently read first, to the run's folder where they are the
only copy for the run and out where they can be made again, then the bundles' cold blocks. A take
on an executor's worker asks the same, across its link to the process. Only where that makes no
room is the take refused: the program's allocation answers as Windows' out of memory, said once a
time as a loss in the journal (`cpu`: `the machine's memory has no room for ...`).

Each layer says what it holds in its diagnostics as `bytesHeld`, by zone and pool; a pool nothing
measures says `not measured`. The last table of a run's diagnostics, `zones`, is both accounts
(`limit` and `account`, the machine's; `tabLimit` and `tab`, the tab's: what each holds, by kind,
its peak, the takes refused and the room asked and made) and, by name, what no account counts
(`notAccounted`: the pools of the engine's other heaps - a bundle's index of its blocks, kept
texels, the translation store's index - and a layer
that says nothing, `not measured`), with `total` the sum of all three. The guest's pools are
listed beside the machine's guest kind, the translator's beside the tab's translation kind, which
hold them (`zones`). The device's buffers and textures are apart (`outside.device`), held by the
GPU's process rather than the tab unless the device is one in JavaScript, and so are the page
file's bytes on the disk (`outside.disk`). Its status is `over` when the machine holds past its
limit, or the tab with what no account counts past its own.

That table is a report, made when asked: the engine's thread walks every layer, and the cpu asks
each executor's worker for its translator's figures across its link. What a run reads while it
goes is `log.zones()` ([API](api.md)): the same zones, read where they lie - the accounts in
place, and the heaps as the pools each layer publishes into the run's memory as they change (the
ones only a walk can estimate - the translator's state, the store's index, another executor's -
say `not measured` there).

Storage has a budget too. When a run mounts a bundle on the origin's file system, the origin is
kept to 80% of the quota the browser gives it (`navigator.storage.estimate()`, which each browser
sets by its system and disk): past that, other bundles' translations and the block caches of the
layouts before the origin's store go, the least recently written first. The blocks in the
origin's store (`bottlify-cache.v1`, the run cache's disk) are its keeper's to make room among:
the least recently used of its packs go when the origin refuses a write (Cellar). A session (the files a program wrote) is never touched, nor the
caches of the run asking (its bottle's and those of the layers under it, `bundle.layers`) or of
a bundle another tab runs. The `storage-budget` event says what
went. While a run plays, a write to the store the browser refuses for lack of room says
`storage-full` once and keeps the origin under the same budget again, other bottles' translations
and older caches let go, the oldest first; the store's keeper lets its least recently used packs
go for what comes next, and a block it could not keep stays in memory while there is room and is
fetched again after. `bundle.evictOthers: false` keeps other bottles' translations and older
caches, both then and before the run. A bundle's translations are bodies of the run's cache kept
in the origin's store (`cpu` diagnostics, `store`: records, bytes, hits, misses, puts, refused,
unreadable, `brokenBy`).

## kernel

Each turn of a thread is 100 000 guest instructions, or, among ready threads with no deadline
within a millisecond, as many as that thread retires in a quarter of a millisecond when that is
more. One that calls the host ends after a quarter of a millisecond whatever it retired, where a
ready thread of its priority or above waits. Among its equals a thread keeps its place until it has
used 5 ms of the processor, waits, or gives its turn away (`Sleep(0)`, `SwitchToThread`); one back
from a wait goes first. A thread with no other ready beside it and no timed wait due within 16 ms
takes 1 000 000 instructions at a time. `quantum` (Debugging) fixes every turn at the number given,
and each then puts the thread behind its equals.

## win32

| Option | Default | What it does |
| --- | --- | --- |
| `windows` | `'auto'` | The Windows version the program sees; `'auto'` is the one it was made for ([api.md](api.md)). |
| `machine` | the first program's width | A 32- or 64-bit Windows ([api.md](api.md)). |
| `layout` | `machine` | The machine the volume was laid out for: a 32-bit machine over a 64-bit layout ([api.md](api.md)). |
| `win32.trustedRoots` | the roots a Windows 7 machine whose roots are kept up to date carries for code signing: Microsoft's (Root Authority, Root Certificate Authority, its 2010 and 2011), Thawte Timestamping CA, DigiCert Assured ID Root CA and VeriSign Universal Root (`wintrust/roots.js`) | The machine's trusted roots, as DER bytes or base64: what `WinVerifyTrust` accepts and what crypt32's ROOT store holds, which `CertGetCertificateChain` ends a chain at. An empty list trusts nothing. |
| `win32.steam` | none | A signed-in Steam account (its Steam ID, name and the app ids its licences grant, as the page established with the person's own sign-in): the run then has a Steam client running, which a game's Steamworks calls reach, answering an app as owned only when it is listed. |
| `win32.network` | loopback | The transport under Winsock, when the engine runs on the calling thread; from a page, `network` ([api.md](api.md#network)). |

## graphics

| Option | Default | What it does |
| --- | --- | --- |
| `graphicsApi` | every API | Which system libraries exist and which DirectX the machine reports ([api.md](api.md)). |
| `gpuProfile` | by `graphicsApi` | The card the video adapter is shown as. `'sm1'` to `'sm5'`: a known card of that shader model (GeForce4 Ti 4600, Radeon 9800 Pro, GeForce 7800 GTX, GeForce 8800 GTX, GeForce GTX 480), by its PCI ids, its driver's version, its memory and its shader versions, the same to every API that is asked, for a program that picks its render path from the cards it knows and takes its weakest on one it does not. `'host'`: the browser's vendor and shader model 3. Absent: `'sm1'` for DirectX 7 and 8, `'sm4'` for 10, `'sm5'` for 11, `'host'` for DirectX 9, OpenGL and no choice. The adapter's name stays Bottlify's either way. |
| `graphics.compressedTextures` | `true` | Upload DXT textures as BC where the GPU has `texture-compression-bc`. Where it has `texture-compression-astc` and not BC, as a phone's GPU, OpenGL and Direct3D 7 to 11 keep DXT1 to DXT5 (BC1 to BC3) as ASTC 4x4 blocks, a byte a texel instead of four, with some loss of alpha ([decisions.md](../../roadmap/decisions.md) A362); Direct3D 10 and 11's later BC formats are decoded. Otherwise they are decoded on the CPU. Texels an OpenGL program asks its driver to compress to DXT are made blocks by the GPU, on BC alone. The device that draws decides: with a graphics worker, the worker's, whatever the program's thread has; Direct3D 7 to 11 and OpenGL alike. The graphics layer's `blockCompression` in a report says what it took. `false` decodes them all, for a GPU that takes blocks badly. |
| `graphics.maxFrameLatency` | 3 | Frames the GPU may still be drawing when `Present` returns; 0 for no bound. A device in the graphics worker counts a frame drawn when the browser's GPU process says so, later than the GPU finishes it. |
<<<<<<< HEAD
| `graphics.rust` | unset | What the renderers in Rust (WebAssembly) draw in the graphics worker. Unset: Direct3D 7, 8 and 9 and OpenGL, but for a program that looks for a function GLSL is given by (`glCreateShader`, `glShaderSource` or an ARB form of them) before it draws: JavaScript draws that one, and the report says so. `'direct3d'`: Direct3D 7, 8 and 9 alone. `true`: OpenGL whatever the program asks for. `'glsl'`: as unset, but OpenGL is drawn in JavaScript only where a GLSL program linked before the first draw (or the first answer or present) has what Rust does not draw yet, a tessellation shader say; it is settled once for the process, and the report says by which and why. `'opengl'` or `'direct3d9'`: that one alone. `true` also has the shaders of Direct3D 10 and 11 translated in Rust, and JavaScript draws with them. `'direct3d10'`: Direct3D 10 and 11 are drawn in Rust whole, in programs of either width; this is being brought up, and a program that asks for what it has not yet (tessellation, views a pixel shader writes through, indirect draws, predicates, a texture shared between devices) stops drawing with an error that names it. `'direct3d10-census'` is for finding those: JavaScript draws, and what the core would stop at is counted beside it, in the journal and in the report's `d3d10Lacks`. `false`: nothing, JavaScript draws all; it is there to look for a defect, and will go with that renderer. Where Direct3D 7 is drawn so, a program that opens Direct3D 7 also has its vertices processed (`ProcessVertices`, `Execute`) by a small module in the game's own thread. A renderer is loaded when a program first brings its library, in place of the JavaScript one; one that does not load leaves the JavaScript drawing, and the journal says so. A run without a graphics worker and every other API draw in JavaScript. A call a renderer cannot do after it began to draw is a loss in the journal: it does not go back to JavaScript then. |
=======
| `graphics.rust` | unset | What the renderers in Rust (WebAssembly) draw in the graphics worker. Unset: Direct3D 7, 8 and 9 and OpenGL. JavaScript draws the OpenGL of a program only where a GLSL program it linked before the first draw (or the first answer or present) has what Rust does not draw yet, a tessellation shader say; it is settled once for the process, and the report says by which and why. `'direct3d'`: Direct3D 7, 8 and 9 alone. `true`: OpenGL whatever the program links. `'opengl'` or `'direct3d9'`: that one alone. `true` also has the shaders of Direct3D 10 and 11 translated in Rust, and JavaScript draws with them. `'direct3d10'`: Direct3D 10 and 11 are drawn in Rust whole, in programs of either width; this is being brought up, and a program that asks for what it has not yet (compute shaders, tessellation, views a shader writes through, indirect draws, predicates, a texture shared between devices) stops drawing with an error that names it. `'direct3d10-census'` is for finding those: JavaScript draws, and what the core would stop at is counted beside it, in the journal and in the report's `d3d10Lacks`. `false`: nothing, JavaScript draws all; it is there to look for a defect, and will go with that renderer. Where Direct3D 7 is drawn so, a program that opens Direct3D 7 also has its vertices processed (`ProcessVertices`, `Execute`) by a small module in the game's own thread. A renderer is loaded when a program first brings its library, in place of the JavaScript one; one that does not load leaves the JavaScript drawing, and the journal says so. A run without a graphics worker and every other API draw in JavaScript. A call a renderer cannot do after it began to draw is a loss in the journal: it does not go back to JavaScript then. |
>>>>>>> origin/cloud/next-set
| `graphics.videoMemory` | a quarter of `memorySize` | Megabytes of video memory every API reports (DirectDraw's caps and `GetAvailableVidMem`, Direct3D 8/9's `GetAvailableTextureMem`, DXGI's adapter description and budget, WMI's `AdapterRAM`, DxDiag), whichever card is shown. A game picks its textures and its first quality by it, and what it picks lies in the tab. |
| `graphics.driverRules` | `'legacy'` | Where Direct3D left a behaviour to the driver and drivers changed it, which generation Direct3D 9, 8, 7 and earlier follow: `'legacy'`, the drivers of the shader-model-1 and 2 era that programs of that time were written against; `'current'`, later drivers, which Wine's conformance tests record. Four behaviours ([decisions.md](../../roadmap/decisions.md)): A43, table fog through a vertex shader runs over the oFog it wrote, or, when it wrote none, over z or w as the projection says (`'legacy'`), or over z (`'current'`); A44, under a vertex shader a 1.0-1.3 pixel shader's projective read divides by w (`'legacy'`) or by the last coordinate its transform flags count (`'current'`); A45, a pre-transformed vertex with a negative RHW is clipped behind the eye only in a draw from a vertex buffer ProcessVertices clipped (`'legacy'`), or in every draw (`'current'`); A46, under Direct3D 8 a draw through a vertex format is drawn by the texture stages whatever pixel shader is bound (`'legacy'`), or by the bound shader (`'current'`). |
| `maxFps` | 60 | The display's refresh rate the program is told, which its vertical sync keeps to; 0 for none. |

## audio

| Option | Default | What it does |
| --- | --- | --- |
| `audio.drained` | `false` | Something really reads the output, so play cursors follow the sound rather than a clock. |
| `audio.sampleRate` | none | The output's rate. |

`openSpeaker().audioOptions()` gives both ([api.md](api.md#the-speaker)). The output's table is
placed in the run's memory with the first steps of its arenas (1.5 MiB) at the program's first sound
device, not at the start; with no room for it the program is told there is no sound device, and the
run goes on.
