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
  anything is created, naming the layer and the one that requires it; one nothing needs is left out.
  A `create` that throws disposes the layers created before it, last first, and the caller gets
  that error; a `dispose` that throws does not stop the rest, and the teardown rejects with an
  `AggregateError` of every cause.
- An unknown name or a cycle is a configuration error before anything is created
  (`src/system/registry.js`).
- `npm run check:boundaries` checks that a layer imports only what its `requires` names.

`createApp` builds every layer itself from its options and wires what the layers need from each
other (memory access, guest calls, COM publishing). The settings below are the ones a page gives.

## cpu

| Option | Default | What it does |
| --- | --- | --- |
| `memorySize` | 1 GiB | The program's RAM: a limit on what a process is given in all (its images, its threads' stacks, its heap up to the highest address it handed out), not its address space. A gift past it is refused as at Windows's commit limit (`ERROR_COMMITMENT_LIMIT`), and `GlobalMemoryStatusEx` reports it as physical memory, and it with the run's page file (the run's memory's `limit` past its `hot`: twice the RAM, within what the disk has room for) as the commit limit. The address space is Windows's whatever the RAM: 2 GiB, and for a program linked large-address-aware 4 GiB under WOW64 or 3 GiB on a 32-bit Windows (taken as started with /3GB). A process's memory starts small and grows, in powers of two, as the program is given more, so a process holds what its program took; the RAM bounds what the program is given in bytes, not where: its `maximum` is the window the RAM needs where the program is given it (the heap's start, the RAM past it and the engine's ranges, in a power of two, so a 512 MiB bottle reserves 1 GiB), no larger, since the browser grants a reservation out of what every other buffer of the page needs too, and halved where it grants less; a wide window is its own layout and keeps its memory64 RAM; with `cpu.grow` false the memory is made whole, as large as the RAM, and the address space is cut to it. A 64-bit program given more than 4 GiB, or linked past 4 GiB with no relocations, runs over a window of 8 GiB (its RAM a memory64 memory of the window less its last 64 KiB; a browser collects without end past 4 GiB of memory a thread in Chrome 157, so which layout runs a program better is its launcher's to find) and is given addresses below 4 GiB first, then its window's RAM past 4 GiB as much as `memorySize` says (its own code apart from the image, and the system's, is interpreted there: [limits](limits/README.md)). A `memorySize` past 2 GiB still makes `machine` `amd64` unless named. What the program holds is counted as the guest's in the run's account ([Memory zones](#memory-zones)). |
| `machineMemory` | `memorySize` | The machine's memory in bytes: what lies in the guest's memory, every process of the run together, never passes it. Its account counts, by kind: each process's guest memory, at its whole length where growing a memory makes its pages the tab's at once (JavaScriptCore), elsewhere by what the guest was given (its heap's reach, its commits, its images, its stacks; `cpu.guestCharge` names one; a window past 4 GiB always so); the memories kept for the next process at what their process left in them; the run's cache's segments (`cache.budget` at most) and its keeper's own records beside them. The engine's own parts and the translator's modules take nothing of it: they are the tab's (`tabMemory`); a process in a space (`cpu.space`) has its state and tables in the guest's memory, and they are the machine's. A grow past it first has the run's cache let cold bodies go for it ([Memory zones](#memory-zones)), and where that makes no room refuses the allocation that asked for it (`HeapAlloc`, `VirtualAlloc` answer nothing, a commit with `ERROR_COMMITMENT_LIMIT`; a library `LoadLibrary` would map fails with `ERROR_NOT_ENOUGH_MEMORY`); a process asked for while it is full first lets go the memories kept for the next process (the one it was to reuse last, and is then built in one of its own), then waits for others to end (`machineWaitMs`, ten minutes) and fails to start with STATUS_NO_MEMORY past that, which its parent hears as the child's exit. Each process holds its part apart and gives it back whole when it is gone, however it ended. `diagnostics()` reports it under the cpu table's `machineMemory` (the account's figures: limit, used, usedPeak, refused, room asked and made, by kind and by holder). Unset, its limit is `memorySize` (the bottle is the machine): one limit for the processes together as for the program. |
| `tabMemory` | none | The tab's memory in bytes: what the shell holds outside the guest's memory, in an account of its own. It counts, by kind, the engine's own parts (the tab itself before any program, each process, each executor's worker, a process's tables) and the translator's modules, each byte weighed for what holding it costs (its compiled code, the engine's state beside it), a module the run keeps for every process charged once, to the run; where named, the regions every process shares are sized to a thirty-second of it. Past it a translator lets its coldest modules go and translates them again when asked, and an executor it has no room for is not opened. `diagnostics()` reports it under the cpu table's `tabMemory`. Unset, it has no limit. The graphics device's memory (the GPU's process) is counted by neither. |
| `cpu.grow` | `true` | `false` gives each process the whole of `memorySize` from the start. |
| `cpu.far` | `false` | A 64-bit program may reserve past its window - past 4 GiB in its 4 GiB layout, past 8 GiB over a wide one - up to 64 GiB: a reservation of 256 MiB or more, or one the layout has no room left for, is placed there, and each 64 KiB of it the program commits is given 64 KiB of the layout's memory, so the memory stays as long as what the program holds (a browser collects without end past ~4 GiB of memory a thread, a 64-bit Unity player reserves 512 MiB at a time). Off by default: every read then tests whether it lies past 4 GiB, which costs read-heavy code about a fifth of its speed (call-heavy code a few per cent), and an access past 4 GiB takes a lookup. Code is not run from past 4 GiB. |
| `cpu.space` | `true` for a 32-bit program whose RAM is 2 GiB or less and that is not large-address-aware, unless `cpu.grow` is `false` | A 32-bit program's memory is its RAM (`memorySize`), made whole at the start and never grown, and its 2 GiB address space is laid out as usual: each 64 KiB of it the program is given takes 64 KiB of the RAM. A region the engine lays out (an image, a thread's stack, the system's pages) takes its RAM whole when it is placed; a heap's or a reservation's, as each block is committed. A frame the program no longer holds - a block freed, a decommit, a gone thread's stack - goes back to the RAM once no other executor is inside the slice it was in. `false` gives the older layout: the memory grows to the highest address given (a program given a few MiB holds 256 MiB once its heap begins at 0x0C000000). A 64-bit program keeps its own layout. |
| `cpu.cores` | automatic | How many processors the program is told it has, 1 to 32, and how many executors run its threads at once: past the process's own thread each is a worker over the same memory. Unset, a browser page gets one fewer than the host's processors (`navigator.hardwareConcurrency`), at most eight; Safari and a phone get one. Under Node it is `BOTTLIFY_CORES` from the environment, or one. `executors`, its older name, is refused. |
| `cpu.hostMemory` | unknown | The host machine's memory in bytes. A 64-bit program linked past 4 GiB with no relocations (a game at 0x140000000) runs there, over a window of 8 GiB its RAM is a memory64 memory of; one that needs 16 GiB gets it only where this is 32 GB or more, and is refused otherwise. |
| `cork.moduleUrl` | beside `core.js` | Where the translator is loaded from, for a bundler that moves it. |
| `cork.config.store` | `'local'` | Where translations are kept between runs: `'local'`, the origin's private file system; a store of your own, when the engine runs on the calling thread (a `TranslationStore`, [`engine.js`](../../modules/core/src/layers/cpu/engine.js); with `withRecord` its batch modules are read in place, and a process with several cores refuses one without `layRecord`); `null`, none. |

The program is told of one processor for each executor (GetSystemInfo, the process block,
`cpuid`'s count and cores, GetLogicalProcessorInformation, `NUMBER_OF_PROCESSORS`, the registry's
CentralProcessor keys), and `cpuid` answers each executor's number as its APIC id. A thread's
affinity mask names the executors it may run on. Executors the run names all open before the
program starts; automatic ones open as its threads want them, and the count a bundle's threads
opened is kept in the translation store so the next run opens as many at its start. The process's
own executor answers every call the others make, and keeps itself for those answers while a thread
is pinned to its processor: another executor plays that processor. On a thread that may not block
(the engine on a page's own thread), or with its pages past 4 GiB (a 64-bit program over the wide window), the program runs on one executor, is told
of one, and the cpu layer's diagnostics say why (`executorsRefused`). How threads are placed: [execution in Bottlify](../architecture/cork.md#execution-in-bottlify).

cork's own settings (`cork.config`, `EngineConfig` in `src/layers/cpu/engine.js`) are in
[cork settings](../cork/settings.md). The cpu layer sets `atomic` for a
process whose threads run on more than one executor.

## Memory zones

A run holds its memory in two accounts, Cellar's (`createRunAccount`, `src/layers/cache/account.js`),
neither taking room from the other (`roadmap/decisions.md` A243): the machine's, what lies in the
guest's memory, bounded by `machineMemory`, and the tab's, what the shell holds outside it, bounded
by `tabMemory` where named. Every process of the run takes from both on one holder of its own,
given back whole as it ends, by kind:

| Account | Kind | What it holds |
| --- | --- | --- |
| machine | guest | What the program took of its RAM: its images, its threads' stacks and its heap up to the highest address the heap ever handed out (a page touched once is the tab's for good: a browser cannot give it back, and zeroing it frees nothing), counted by what it was given (V8) or by its memory's length (JavaScriptCore, `cpu.guestCharge`). The RAM (`memorySize`) is a limit on that, not memory made: a page the program never touched costs the tab nothing. |
| machine | cache | The run's cache's shared segments (`cache` in [api.md](api.md)), one keeper and one budget for all of them: the bundles' blocks decoded, read in place (idle 30 s or pushed out for room, a block goes cold into the origin's store and is read back from there, or, with `bundle.store: null`, is let go of for room alone), the shaders D3DX compiled, the images D3DX's texture loaders decoded, the glyphs GDI draws, the 64 KiB chunks a disc image and a process in a worker of its own read of a drive (let go of for room), the pieces of what the program wrote (8 MiB of them being written, held there; a write it has no room to hold is a full disk; see `pageFile` in [api.md](api.md)), the host's copy of each Direct3D 10 and 11 resource's bytes, each Direct3D 8 and 9 frame's uniform arena, the RGBA an OpenGL context drawn on the processor samples, every OpenGL buffer object's store, the scratches graphics keep between calls (held for as long as they live, never let go for room), and the sound output's table (20 MiB: its rings, 4 MiB, and the copy arena, 16 MiB); at most `cache.budget`, 224 MiB unless said (the 64 MiB of blocks a start reads before its first frame among them); where the cache lies in the guest's memory (a 32-bit process in a space, a bottle of 2 GiB at most) no budget unless said: the bottle bounds the cache and the guest together, and a guest allocation with no room has the cache let cold bodies go for it. |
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
(`notAccounted`: the pools of the engine's other heaps - a bundle's index of its blocks, mirrors
of guest memory behind a played device, kept texels, the translation store's index - and a layer
that says nothing, `not measured`), with `total` the sum of all three. The guest's pools are
listed beside the machine's guest kind, the translator's beside the tab's translation kind, which
hold them (`zones`). The device's buffers and textures are apart (`outside.device`), held by the
GPU's process rather than the tab unless the device is one in JavaScript, and so are the page
file's bytes on the disk (`outside.disk`). Its status is `over` when the machine holds past its
limit, or the tab with what no account counts past its own.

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
within a millisecond, as many as the executor retires in a quarter of a millisecond when that is
more; a thread with no other ready beside it and no timed wait due within 16 ms takes ten quanta
at a time. `quantum` (Debugging) fixes every turn at the number given.

## win32

| Option | Default | What it does |
| --- | --- | --- |
| `windows` | `'winxp'` | The Windows version the program sees, or `'auto'` for the one it was made for ([api.md](api.md)). |
| `machine` | the first program's width | A 32- or 64-bit Windows ([api.md](api.md)). |
| `layout` | `machine` | The machine the volume was laid out for: a 32-bit machine over a 64-bit layout ([api.md](api.md)). |
| `win32.trustedRoots` | the roots a Windows 7 machine whose roots are kept up to date carries for code signing: Microsoft's (Root Authority, Root Certificate Authority, its 2010 and 2011), Thawte Timestamping CA, DigiCert Assured ID Root CA and VeriSign Universal Root (`wintrust/roots.js`) | The machine's trusted roots, as DER bytes or base64: what `WinVerifyTrust` accepts and what crypt32's ROOT store holds, which `CertGetCertificateChain` ends a chain at. An empty list trusts nothing. |
| `win32.steam` | none | A signed-in Steam account (its Steam ID, name and the app ids its licences grant, as the page established with the person's own sign-in): the run then has a Steam client running, which a game's Steamworks calls reach, answering an app as owned only when it is listed. |
| `win32.network` | loopback | The transport under Winsock, when the engine runs on the calling thread; from a page, `network` ([api.md](api.md#network)). |

## graphics

| Option | Default | What it does |
| --- | --- | --- |
| `graphicsApi` | every API | Which system libraries exist and which DirectX the machine reports ([api.md](api.md)). |
| `gpuProfile` | `'host'` | The card the video adapter is shown as. `'sm1'` to `'sm4'`: a known card of that shader model, by its PCI ids and its shader versions, for a program that picks its render path from the cards it knows and takes its weakest on one it does not. `'host'`: the browser's vendor and shader model 3. The adapter's name stays Bottlify's either way. |
| `graphics.compressedTextures` | `false` | Upload DXT textures as BC where the GPU has `texture-compression-bc`. Where it has `texture-compression-astc` and not BC, as a phone's GPU, OpenGL's DXT1 textures go as ASTC 4x4 blocks, a byte a texel instead of four. Otherwise they are decoded on the CPU. Off by default: on some hardware BC uploads jammed the GPU process. |
| `graphics.maxFrameLatency` | 3 | Frames the GPU may still be drawing when `Present` returns; 0 for no bound. A device in the graphics worker counts a frame drawn when the browser's GPU process says so, later than the GPU finishes it. |
| `graphics.videoMemory` | the `graphicsApi` preset's | Megabytes of video memory every API reports (DirectDraw's caps and `GetAvailableVidMem`, Direct3D 8/9's `GetAvailableTextureMem`, DXGI's adapter description): 64 for DirectX 7, 128 for 8, 256 for 9, 1024 for 10, 256 for OpenGL and for no choice. |
| `graphics.driverRules` | `'legacy'` | Where Direct3D left a behaviour to the driver and drivers changed it, which generation Direct3D 9, 8, 7 and earlier follow: `'legacy'`, the drivers of the shader-model-1 and 2 era that programs of that time were written against; `'current'`, later drivers, which Wine's conformance tests record. Four behaviours ([decisions.md](../../roadmap/decisions.md)): A43, table fog through a vertex shader runs over the oFog it wrote, or, when it wrote none, over z or w as the projection says (`'legacy'`), or over z (`'current'`); A44, under a vertex shader a 1.0-1.3 pixel shader's projective read divides by w (`'legacy'`) or by the last coordinate its transform flags count (`'current'`); A45, a pre-transformed vertex with a negative RHW is clipped behind the eye only in a draw from a vertex buffer ProcessVertices clipped (`'legacy'`), or in every draw (`'current'`); A46, under Direct3D 8 a draw through a vertex format is drawn by the texture stages whatever pixel shader is bound (`'legacy'`), or by the bound shader (`'current'`). |
| `maxFps` | 60 | The display's refresh rate the program is told, which its vertical sync keeps to; 0 for none. |

## audio

| Option | Default | What it does |
| --- | --- | --- |
| `audio.drained` | `false` | Something really reads the output, so play cursors follow the sound rather than a clock. |
| `audio.sampleRate` | none | The output's rate. |

`openSpeaker().audioOptions()` gives both ([api.md](api.md#the-speaker)).
