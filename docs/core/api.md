# API
<!-- covers: modules/core/src/app.js modules/core/src/core.js -->

```js
import { createApp } from '@bottlify/core';
const app = await createApp(options);
```

`createApp` starts the engine, mounts the volume, loads the program and its libraries, and resolves
with a controller once the program is ready to run. On failure it rejects with an `Error` whose
`reason` names the cause (`gpu`: the canvas gives no WebGPU context).

The package also exports `assembleModules` (the layers without a program, see
[configuration.md](configuration.md)), `createLogReader` (reads the log from shared memory) and
`openSpeaker` (the page's audio output, below), and the page's screen while a run plays
(`requestFullscreen`, `exitFullscreen`, `fullscreenElement`, `watchFullscreen`, `canFullscreen`,
`keepScreenAwake`, below), and `programIcon(bytes)`: a program's own icon from its executable, for a
page to show the game by: the first icon group's largest image, `{ width, height, rgba }` for one
stored as a bitmap or `{ width, height, png }` for one stored as a PNG, null for none.

## The speaker

`openSpeaker({ worklet?, latencyHint? })`, called inside the click or touch that starts a run and
before any await, opens the audio context, sets `navigator.audioSession.type` to `playback` where
the browser has it, and starts the worklet loading (`worklet`: its URL, the package's `worklet.js`
beside `core.js` by default). It answers a speaker:

| Member | What it does |
| --- | --- |
| `ready(timeoutMs = 1000)` | `{ running: true }` once the worklet is loaded and the context runs, or `{ running: false, reason }`. The deadline covers loading and startup. Closing settles pending calls. A context still stopped is kept open and started at the person's next gesture. |
| `audioOptions()` | The `audio` option for `createApp`: `{ drained: true, sampleRate }`. |
| `connect(app)` | Plays the built app: the worklet node reads all active tables through the run's shared list. One connected speaker per run. Pass `audioOptions()` when creating a remote app. |
| `volume(level)` | What is heard, 0 silent; the program's cursors move as they would. |
| `suspend()`, `resume()` | Holds it with a paused run; nothing else starts it again. A stop the browser made on its own (`interrupted` on a phone, a device change) is resumed when the context says so and at the next gesture. |
| `close()` | Stops the worklet and closes the context. |
| `context`, `state()` | The `AudioContext` and its state. |

## Options

The options reach the engine's worker by `postMessage`, so every value must be data. Nested
options are described in [configuration.md](configuration.md). An option the engine does not know
is ignored; `executors`, the older name of `cpu.cores`, is refused.

### What runs

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `executable` | `Uint8Array` | required | The program's PE image: 32-bit x86 (PE32), or x86-64 (PE32+) as far as [limits](limits/README.md) says. The run keeps no file of it once its process is built: the image lies in the machine's memory and is read there (decision A13). |
| `imagePath` | string | `'C:\app.exe'` | Where the program believes it was loaded from. |
| `commandLine` | string | the quoted `imagePath` | What `GetCommandLine` answers. If you compose it, quote argv[0] yourself. |
| `startDirectory` | string | the image's directory | The current directory the program starts in, for a system program whose paths are its starter's to mean (a setup's helper). |
| `concurrency` | `1` \| `2` \| `4` | `1` | How many processes run at once. `1`: the program runs on the engine's thread, and a child runs beside its parent from `CreateProcess` on, the two taking turns on that thread. `2` or `4`: every process, the page's program included, runs in its own worker, and a child runs beside its parent from `CreateProcess` on; a child beyond that count runs beside its parent, taking turns with it in the parent's worker. The engine's thread then runs no program and keeps the run's system (registry, volume, bundle, session, windows, ids, named events, semaphores and mutexes, journal, sound output, presenter), which each process reaches over a link; what a process in a worker shares and draws through the run, and what it cannot have yet, is in [the process limits](limits/processes.md). With more than one, an idle engine sleeps on the bell of the link the page's input, visibility and requests come on, instead of handing its thread back to the browser to look for input. At any concurrency the page's input goes to the process whose window should have it: the pointer to the window holding the mouse or under it, the keyboard to the window with the run's single focus. Where no window has it, it goes to no program, except in a run with no window showing, where the page is the console: the last-started process still running gets it. The `app` layer's diagnostics carry `concurrency` and the pacing counts (`pacing`). |
| `windows` | `'win2000'` \| `'winxp'` \| `'win7'` \| `'win10'` \| `'auto'` | `'winxp'` | The Windows the program sees; `GetVersionEx`, `RtlGetVersion`, the registry, system file versions and profile folders agree. Windows 10 reports 6.2 to a program whose manifest does not declare it. `'auto'`: the Windows the program was made for, chosen once from its image for the whole run - the newest its manifest names, else its PE header's version; 10 for a program importing a library only 8 and later have (the Windows Runtime, Direct3D 12); at least 7 for a 64-bit one. A `windows` event says which and why. |
| `machine` | `'x86'` \| `'amd64'` | the first program's width; `amd64` for a `memorySize` past 2 GiB | Whether the machine is a 32- or a 64-bit Windows. On a 64-bit one a 32-bit process runs under WOW64: `IsWow64Process`, `GetNativeSystemInfo`, `GetSystemWow64Directory` and the environment's `PROCESSOR_ARCHITEW6432` say so. A 64-bit program always runs on a 64-bit machine. |
| `layout` | `'x86'` \| `'amd64'` | `machine` | The machine the volume's Windows was laid out for. `machine: 'x86'` over `layout: 'amd64'` is a 32-bit Windows running the 32-bit side of a 64-bit one's volume: files and registry through WOW64's view (SysWOW64, Wow6432Node), while `IsWow64Process`, `GetNativeSystemInfo` and the environment say 32-bit - a launcher that picks its build by the system's width picks the 32-bit one. |
| `graphicsApi` | `'directx7'` \| `'directx8'` \| `'directx9'` \| `'directx10'` \| `'directx11'` \| `'opengl'` | every API | The graphics the program gets. `directxN` keeps every DirectX up to N (DirectDraw, Direct3D 8, 9, then Direct3D 10 with DXGI, then Direct3D 11); `opengl` keeps OpenGL alone. Only those system DLLs exist and only their code is built. The registry, `DirectXSetupGetVersion`, DxDiag and the DLLs' file versions report DirectX 7.0, 8.1 or 9.0c (9.0c for 9, 10 and 11). Absent: every API, DirectX 9.0c. |
| `gpuProfile` | `'sm1'` \| `'sm2'` \| `'sm3'` \| `'sm4'` \| `'sm5'` \| `'host'` | by `graphicsApi` | The card the video adapter is shown as ([configuration.md](configuration.md#graphics)). |
| `memorySize` | number | 1 GiB; 512 MiB in Safari and on iOS | The program's RAM in bytes, up to 16 GiB (past 4 GiB a 64-bit process's; a 32-bit one's at most 2 GiB in its space, 4 GiB outside it): a limit on what each process is given, not its address space; a process in a space has its RAM given to the program 64 KiB at a time, and another's memory grows to what the program takes ([configuration.md](configuration.md#cpu)). |
| `machineMemory` | number | `memorySize` | The machine's memory in bytes, the limit of the machine's account (the bottle's RAM, `memorySize`, where unset): the guest's memories and the run's cache never hold more together; past the RAM and page file, it is that commit limit, said as a divergence ([configuration.md](configuration.md#cpu)). |
| `tabMemory` | number | none | The tab's memory in bytes, the limit of the tab's account: the engine's own parts and the translator's modules, whose coldest go past it ([configuration.md](configuration.md#cpu)). |
| `cache` | `{ budget }` | `{ budget: 224 MiB }` | The run's cache (Cellar), one keeper and one budget: bodies every process of the run reads in place from shared memory: the bundle's blocks decoded, once a run, kept for later runs in the origin's store (`pageFile`), the shaders D3DX compiled (`D3DXCompileShader` and its kin: a compile asked again with the same source, entry, profile, flags and macros, its includes found the same, is answered from there by any process of the run), and the images D3DX's texture loaders decoded (`D3DXCreateTextureFromFile` and its kin: a texture made again of the same file bytes asked the same size, levels, format and colour key reads its levels decoded there, in place). `budget` is the bytes of shared memory it holds them in at most; past it the least recently read go, and a body unread for 30 s goes. Its segments are a kind of the machine's account, `budget` that kind's ceiling ([configuration.md](configuration.md#memory-zones)): a take of the guest's that does not fit has its cold bodies go first. |
| `cpu` | `{ cores?, grow? }` | automatic | The program's processors ([configuration.md](configuration.md#cpu)). |
| `win32` | `{ trustedRoots?, steam? }` | none | The machine's trusted roots and a Steam account ([configuration.md](configuration.md#win32)). |
| `unattended` | boolean | `false` | Nobody is at the screen: every modal dialog and message box gets its default button, a file dialog is cancelled, and each answer is reported as a `divergence` event. |
| `cork` | `{ moduleUrl?, config? }` | the package's | Where cork is loaded from, and where its translations are kept ([configuration.md](configuration.md#cpu)). |
| `media` | `{ wasmBytes }` | none | The video decoder (FFmpeg in wasm). Without it the program is told no clip can be played. |
| `sidecarHooks` | `{ spec, source }` | none | A bundle's sidecar (`hooks.json` parsed as `spec`, the text of `hooks.mjs` as `source`), next to its `manifest.json` and never inside the bundle: replaces guest functions, or a loop inside one, with the sidecar's own code, through a data pointer it rewrites (`slot`) or a patch at a point inside a function (`site`). `source` runs as an ES module in the engine's worker, with a bounds-checked view of guest memory and nothing else of the engine. |
| `exitNotice` | boolean | `true` | A program that exits with code 0 raises a `message-box` event saying it finished. |

### Display, input and sound

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `canvas` | `HTMLCanvasElement` | none | The viewport. Its control is transferred once; a second program in the same canvas reuses the workers, and needs the graphics worker if the first had it. |
| `container` | `Element` | none | Instead of `canvas`: a canvas is made inside it. With neither, the run has no display. |
| `host` | `'worker'` \| `'thread'` | `'worker'` where `Worker` exists | Where the engine runs. `thread` runs it on the calling thread over the same protocol. |
| `workerUrl` | string \| `URL` | beside the module | Where `engine.worker.js` is loaded from, for a bundler that moves it; its `core-*.js` chunks go with it. |
| `transfer` | `Transferable[]` | none | Buffers in the options to hand over instead of copying (the wasm binaries). |
| `on` | `{ [event]: handler }` | none | Events subscribed before the start, for what the engine tells while it starts (`bundle-preload`, `layer-needed`), before the app it answers with can be subscribed on. |
| `screen` | `{ width, height, bitsPerPixel }` | 640 × 480, 32 | The display the program is told it has. |
| `desktop` | `{ picture? }` | none | What the desktop shows where no window is: `picture` is `{ width, height, bits }`, 32 bits a pixel (B, G, R, unused), top row first, scaled to the screen. Absent: the desktop colour. |
| `maxFps` | number | 60 | The display's refresh rate the program is told, which its vertical sync keeps to; 0 for none. |
| `graphics` | `{ compressedTextures?, maxFrameLatency?, videoMemory?, driverRules? }` | `true`, 3, the card's, `'legacy'` | The device's settings ([configuration.md](configuration.md#graphics)). |
| `device.graphicsWorker` | `true` \| `'pixels'` \| `false` | `true` | Draw Direct3D 7–11 and OpenGL in a graphics worker that shows each frame on the canvas itself; on SwiftShader, and with `'pixels'`, it sends the frame's bytes back to the engine thread, which shows them; `false` draws on the engine thread. |
| `audio` | `{ drained?, sampleRate?, port? }` | `false`, none, none | The sound output, as `openSpeaker().audioOptions()` gives it ([configuration.md](configuration.md#audio)). |

### Storage, bundles and discs

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `bundle` | `{ url \| file, id?, prefix?, store?, evictOthers?, prefetch?, preload?, revision?, indexSha256?, retry?, layers? }` | none | A `.btl` mounted read-only on `C:`, under `prefix` (`App`: `C:\App`). It is read a block at a time, by HTTP `Range` from `url`, or as slices of `file` (a `Blob`, such as a bundle kept in OPFS on this device); a miss brings the blocks around it too, and a read waits for its own alone; for a program that reads a file forward the next ones are asked for while it works, 4 to 16 MiB ahead by what the line carries; fetched blocks are kept decoded as bodies of the run's cache (`blocks/<id>-<fingerprint>/<index>`), cold in the origin's store for later runs (see `pageFile`; a directory of your own is `pageFile: { root }`, and a `store` naming one is refused with a `TypeError`); `store: null` keeps none for a later run, as a bundle already on the device needs: a block idle 10 s or pushed out for room goes to the run's own disk, and is fetched again only where the run has none. `evictOthers` (on) lets other bottles' translations and older block caches go when the device runs out of room ([configuration](configuration.md)); `prefetch` (on) fills the cache while the program does not load (it reads under 4 MiB a second, or half of what the line brings, and waits for nothing), first with what the last run asked for, then on from where it read last; `preload` brings every block not kept yet in before the program starts, so nothing it reads waits on the network; `revision`, raised each time the bottle is packed again, lays the bottle's registry over a session saved under an earlier one, as a reinstall would; `indexSha256` (from the manifest) is checked against the bundle's index; `retry` is `{ attempts: 6, baseDelayMs: 250, maxDelayMs: 10000, stallMs: 20000 }`: a request none of whose bytes arrived for `stallMs` is aborted and counts as a failed attempt; one that goes on arriving is never cut off, however long it takes. `layers` are bundles the bottle stands on (a runtime built once and shared by bottles), each `{ url \| file, id, store?, evictOthers?, prefetch?, preload?, indexSha256?, retry? }`, under the bottle on `C:`, the first over the next: a path the bottle's bundle has is read from it, a folder both have shows the files of both. A layer is a bottle's system files alone - its `.bottlify\drive_c` mounted at `C:\`, `.bottlify\system32` in `C:\WINDOWS\system32`, its `.bottlify\registry.json` laid under the bottle's registry (a key the bottle's installation or the session set keeps their value) - and anything else in it is not mounted (`layer-files-unmounted`). `id` is required and is the layer's own: its blocks are kept under it, once for every bottle on it. |
| `layers` | the same as `bundle.layers` | none | The layers a run with no bundle of its own stands on: an installer writing its whole volume whose wizard needs the runtime a layer carries while it installs (a WiX setup's managed wizard, the .NET Framework). Ignored beside a `bundle`, which names its own. |
| `storage` | `'opfs'` \| `'local'` \| `{ files }` \| `null` | `null` | Where the session (the files the program wrote, and its registry) lives: `opfs` in the origin's file system, its files read when the program reads them, never laid on the volume whole before it starts; `local` in `localStorage`; a file of the bundle's written in part, the rest of which cannot be fetched, stays there as it was saved last, is said by its name (a `loss`) and goes with the next save, everything else stored; `{ files }` seeds it for this run only; `null` keeps nothing. A run saves its session once, from the thread that holds its volume, whatever writes it: a process in a worker saves nothing of its own, and when the process saving it ends, another standing on that thread takes the saving over. A provider of your own (`{ load, save }`) may read the files' `bytes` after its save settles, and they are kept for it while it holds them; a file of the bundle's written in part it takes by `read(offset?, length?)`, as `session.export()` gives it; a `save` that rejects with that `read`'s error is taken to have stored the rest, and the file is handed on again with the next save; one that has read them all by then says `readsWithinSave: true`, and the volume stops keeping them apart at once. `app.dispose()` waits for the last save, which reads what the run holds, so a provider's `save` must settle; what is still to be fetched for it is waited for 20 s in all. |
| `pageFile` | `'local'` \| `false` \| `{ root }` | `'local'` | Where the run cache's disk is: the origin's store (`bottlify-cache.v1`), one for every run and kept by Cellar (its packs, its index, their compaction), where a body kept for later runs goes cold and is named in the index saved for the next run, and where the run cache's bodies that are the only copy for the run - what the program wrote (the cache's `pages/` space) and the texels the GPU was given - go idle 30 s or pushed out for room, let go of by the next run's open. One run holds the store at a time: another holding it (a second tab), the disk is a folder of the run's own, taken away when the run ends (or by the next run, after a tab was killed), nothing of the run is kept for the next, and it is said (a `loss`). `local`, both in the origin's file system, where the engine's thread has a synchronous handle (a worker); `false` keeps it all in memory (past the cache's budget, a write the cache has no room to hold is a full disk to the program: ERROR_DISK_FULL, said as a `loss`); `{ root }` a directory handle of your own. The `filesystem` diagnostics say what it holds (`pageFile`, `bytesHeld`). |
| `id` | string | none | Names the session, and the bundle cache when `bundle.id` is absent. |
| `files` | `{ path, bytes }[]` | none | Edits laid over the session at every start; they win over what the program last saved. The bundle never changes. |
| `discs` | `{ image, letter? }[]` | none | Disc images mounted as CD-ROM drives, `D:` or the next free letter. `image` is a `Blob` (read a range at a time) or bytes. |
| `collectOnExit` | boolean | `false` | The run's exit carries the files the program wrote, for `session.export()`. |

What a browser keeps of each bottle is listed and removed from `@bottlify/core/storage`:
`bottleStorage()` answers the origin's `usage`, `quota`, `persisted` and, per bottle (by
`storageName(id)`), the bytes of its `blocks`, `translations` and `saves` and whether a run holds
it (`busy`), and `storeUnread`, why the blocks in the origin's store are not counted (its index
could not be read), else null; `clearBottleStorage(id, kinds)` removes those kinds and refuses a
bottle a run holds. Blocks in the origin's store are named for the next run's keeper to let go of
as it opens the store (the bytes are the store's again then), and an index that could not be read
refuses the clearing of `blocks` with an error rather than clearing nothing.

### Network

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `network` | `{ module, url, room, token? }` | none | The relay Winsock goes through: the URL of a module exporting `connectRelay` (`@bottlify/networking`'s client), the relay's `ws(s)://` address, and the room to join. Without it Winsock has only the loopback adapter. |

The Win32 layer's optional `config.http` transport takes a request with
`method`, `url`, `headers` and `body`, and returns a promise for the response.
A non-empty upload is a read-only loan of a `Uint8Array` in the run's shared
memory. Use it only until the promise settles. A transport targeting an API
that requires an ordinary `ArrayBuffer` (such as browser `fetch`) must convert
the body at that boundary. The response can return a view into the upload.
WinInet retains the backing range until that response is replaced or closed.

### Debugging

Switches for finding where a fault or a cost is: each turns a path off, keeps the second path a
test compares against, or records what a run did. None is a setting to ship with; the defaults are
what every run uses.

| Option | Default | What it does |
| --- | --- | --- |
| `log` | none | `{ categories?, capacity?, bytes?, shaders? }`: call areas recorded from the first instruction, each at its level (`off`, `error`, `warn`, `info`, `debug`, `trace`): `call.cpu`, `call.gpu`, `call.audio`, `call.video`, `call.input`, `call.net`, `call.com`, `call.hook`, `input.press`, `input.message`; and the journal's size, `capacity` records and `bytes` of ring (1 MiB), placed in the run's memory with its dictionary of words. A thread's calls that repeat in a loop of up to 8 are written until the loop has gone round twice, then counted. `shaders` (off) writes a line for each shader a program compiles, with its defines; a shader that fails to compile is written with its source either way. |
| `traceStrings` | `false` | Keep the text an argument points at in the journal. |
| `profileCalls` | `false` | Time every host call as a phase of its own. |
| `sampleJs` | `false` | Run the browser's JavaScript sampler on the engine's thread in 2 s windows; its top functions are the `js` diagnostics table. Needs `Document-Policy: js-profiling` ([README.md](README.md)) and the engine on a window's thread: Chrome offers the sampler to no worker, so with the engine in one the table says it is not measured. |
| `watchBuffers` | `false` | List every `ArrayBuffer`, `SharedArrayBuffer` and wasm memory of 1 MiB or more (given a number, of that many bytes or more) each thread of the run makes - the engine's, each process worker's, the graphics worker's - with its owner (layer, purpose, the account kind its bytes count under) and size: the `buffers` table of each process's diagnostics, and `report().buffers` for the whole run. Each thread is a realm of its own: `thread of process <id>` (the engine's), `process worker of process <id>`, `graphics worker`. The run cache's segments name the caches whose bodies they hold (`run cache segment (blocks, texels, translations)`) - one keeper's, the bundles' blocks among them, and the program's file is listed (`loader`, `program file`, decision A13) only while it is held, which is until its process is built: the engine's thread hands it to the worker that builds the process, and neither keeps it after. A buffer a site made without naming itself is listed as unnamed with the frame that made it. What the platform makes for a thread - a body read whole (`arrayBuffer`, `bytes`), a stream's chunk - is counted beside it whatever its size, in `platform` by realm: how many (`made`), their `bytes`, those the collector has not taken yet (`held`) and the most of them at once (`peak`). For a run under observation: it watches the buffer constructors of every thread; off, nothing is recorded. |
| `watchFileReads` | `false` | Count the arrays each process's volume answers where its caller could read the bytes in place: `readArrays` in the `filesystem` table of a process's diagnostics, `{ reads, bytes, callers }`, each caller its nearest three frames with its reads, bytes and largest read, the most bytes first. `'not measured'` where it is off, and then nothing stands in front of a read. Each counted read takes a stack trace: for a run under observation. The callers' names need a build that keeps them (`npm run build -- --readable`). |
| `record` | 0 | How many events at the bridge to keep for a replay. |
| `hooks` | none | `HookSpec[]`: watches placed in front of routines inside the program's own modules as they load. |
| `watch` | none | `{ libraries, strings }`: calls from one guest module into another watched, by library and ordinal. |
| `quantum` | see [configuration.md](configuration.md#kernel) | Every scheduler turn exactly this many guest instructions, for a profile fine enough to say something. |
| `heapSize` | the rest of RAM | How much the program's heaps may allocate, to find out what runs out first. |
| `driveGuestCalls` | `true` | `false` runs the host calls written as steps through promises, each guest call they make a turn of its own, rather than in the slice they came in. |
| `cpu.eager` | `true` with `cpu.cores` named, else `false` | `true` opens every executor before the program starts, `false` as threads want them. A process the program starts opens its executors as its threads want them either way. One that does not open leaves its threads on the others, and says why in the cpu diagnostics (`executorsUnopened`). |
| `cpu.executorIdleMs` | `10000` | How long an executor past the process's own may run no thread before its worker is closed; one a thread wants again opens again. The processors the program is told of stay `cpu.cores`. The cpu diagnostics count those closed (`executorsClosed`). |
| `cpu.executorsAfterMs` | `0` | No executor past the process's own opens sooner than this after the process's start, `cpu.eager` or not: a run that measures what opening one in the middle of it costs, or, with a time past its end, what being allowed one costs. When each was asked for and was open is in the cpu diagnostics (`executorsOpened`). |
| `cpu.placement` | `'spread'` | `'concentrate'`: every thread takes turns on the process's own executor, as on one processor. |
| `cpu.executorWorker` | the file beside the engine | The script each executor past the process's own runs in its worker, for a host that serves the engine's files elsewhere. An executor whose worker goes while the program runs is a loss of the run's (`executorsLost` in the cpu diagnostics): its threads run on the others, the one it ran from its last state. |
| `cork.config` | | cork's own diagnostics and paths left out ([cork settings](../cork/settings.md)). |
| `cork.poolPerProcess` | the host's cores less the program's and two, at least 1 | The most translation workers of the run's pool one process gets. |
| `cork.poolCapacity` | the host's cores less two, at least 1 | The translation workers the run's pool holds for every process together before it lets one more join a process whose translation lags. A process (and each of its other executors) is lent its first past it: one left waiting would interpret. A process whose workers sat idle 5 s gives back its first and translates on its own thread until it is lent one again. |
| `win32.handleWords` | `true` | `false` leaves every WaitForSingleObject, ReleaseMutex, ReleaseSemaphore, SetEvent and ResetEvent to the host, with no answers in the guest. |
| `win32.userWords` | `false` | `true` has GetCursorPos, ShowCursor, GetForegroundWindow and PeekMessage answered in the guest where a word of theirs says enough; a list of those names, only the ones in it. Off because one game measured drew fewer frames with it. |
| `graphics.guestCode` | `true` | `false` traps every Direct3D 8 and 9 call to the host: a fault that goes away with it is in the guest code that keeps the program's state, its calls in order and its reference counts in guest memory. |
| `graphics.guestTraps` | `[]` | With `guestCode` on, the parts of that guest code kept as traps anyway: methods by name, or the groups `getters`, `ring`, `locks`, `levels`, `counts`, and `moves` (a DISCARD under draws comes to the host instead of moving the buffer onto a spare storage in the guest). |
| `graphics.draw` | `true` | `false` draws nothing: no API reaches the GPU or the graphics worker, OpenGL is not rasterised, and every API keeps the state a program sets and answers what it asks. A Direct3D 9 occlusion query then counts every pixel of the target, so a program culls nothing it would draw. For measuring a program's own work. |
| `graphics.raster` | `true` | `false` leaves OpenGL primitives drawn without a GPU unrasterised. |
| `graphics.verifyDynamic` | `false` | With a graphics worker: every Direct3D draw from a dynamic buffer compares the bytes its indices reach in the worker's copy of guest memory with the buffer's copy as the draw is recorded, and with the GPU buffer it binds once its frame is submitted (4 MB a frame read back); the report's `verifyDynamic` counts the ranges that differ (`copyStale`, `gpuStale`) and the vertices indices reach past a draw's declared range (`beyond`). |
| `device.*` | | `dumpDraws`, `dumpEvery`, `maxDraws`, `skipTexture`, `probeTexture`, `keepImages`, `verifyBlock` (what guest code keeps of an OpenGL context held against the context at each call into the host, a difference a loss in the report), `digestTexels` (every OpenGL upload's bytes digested for the diagnostics; a production bundle has none), `fog`, `mips`: per-draw dumps and one-variable-off runs of a device on the engine's thread. |
| `audio.soundRows` | `true` | `false` leaves every GetCurrentPosition, Lock and Unlock of a DirectSound buffer to the host, with no answers in the guest. |
| `audio.mp3` | `true` | `false`: the program decodes MP3 with the library it ships rather than the engine's provider for Miles. |

While a program runs, `app.debug` switches more of these from that moment on: `checkDraws(on)`
(every Direct3D draw from a buffer compared with what the graphics worker was sent),
`handleWords(on)`, frame dumps, draw and texture cuts, and the rest
[`tools/README.md`](../../tools/README.md) lists.

### What the diagnostics say

`diagnostics()` answers what the layers count as they work. What a table finds by walking something
that grows with a run - the bridge's calls by function (`hot`, `byFunction`), the events, each
translated region and stored translation, the frames of the memory, the textures, the shadows and
the buffers of a device - it has only in `report()` and in `debug.tables()`.

The `log` table's phases show where the engine thread's time goes (`topPhases`; `phasesSelfMs`
for all of them together). A host call is the phase `trap`, timed one call in about 32 and weighted
as all of them. The work a Direct3D 8 or 9 call does before its method is the phase `ring-sync`
inside it, timed and weighted with the call. It is made of `ring-unlocked` (buffers the program let
go of), `ring-take` (calls the program left in the command ring) and, inside that, `ring-held`
(buffers still locked that those calls may read). The graphics worker's thread has no phase
table: `graphics.worker.phases` holds its totals since it started, `batch-read` (each batch of
calls read and played; its `selfMs` excludes the sweep) and `batch-sweep` (the once-a-frame look
at objects whose count reached zero). The worker sends them with every frame it presents; they are
`null` before its first present, and in a build that times nothing. `graphics.worker.latency` is the bound on the frames
the worker's GPU may still be drawing (`graphics.maxFrameLatency`), summed over the devices drawn
there: `held` and `heldMs` count the presents that waited for the GPU to finish a frame, and
`peak` is the most frames it was behind. A wait on a present in `graphics.worker.waits` that
`heldMs` does not account for was the worker's thread, not the GPU. `graphics.worker.handoff`
times the frames the worker sends to be shown, one at a time: how long each waited there for the
one before (`waitedMs`), its way to the thread that shows it (`thereMs`), showing it (`showMs`),
and the answer's way back (`back`), each a sum with its worst. Together they bound the frames shown
a second, whatever the worker draws; `graphics.worker.dropped` counts those a newer one replaced.
`graphics.worker.sent.bytes` counts the batches of calls sent to the worker; they carry no
guest memory, which is lent where it lies. `graphics.worker.lentReads` counts the guest bytes lent,
by what for: an unlock's (`unlocked`), a draw's dynamic pages (`dynamic`), what the recorded
device wrote (`writes`), and for OpenGL what the call read them for: `texels` (images given to
textures, glDrawPixels, glBitmap), `buffers` (glBufferData and glBufferSubData), `mapped` (a
mapped buffer's bytes at its flush or unmap), `arrays` (the client arrays and indices a draw
reaches), `programs` (shader and program text), `other`, and `outside` (read between calls).
Where the two threads share memory, the thread that shows the frames also writes the number of each
one it shows into a word the worker reads at every present: a frame then goes as soon as the one
before it was shown, not once the answer has come through the worker's queue, and `back.early`
counts the frames that went so.

## The screen

| Export | What it does |
| --- | --- |
| `requestFullscreen(element)` | Inside a click's or a key's handler: puts the element into fullscreen by the standard name or by Safari's `webkit` one, and settles with `{ entered: true }`, or `{ entered: false, reason }`: `unsupported` where the browser has no fullscreen for an element (Safari on an iPhone, which has it only for a video; a web app added to the home screen is the way to play there without the browser around it), `refused` with the browser's `message`. |
| `canFullscreen(element)` | Whether either name exists, so a page can offer the home screen instead of a button that does nothing. |
| `fullscreenElement()`, `exitFullscreen()` | The element in fullscreen or null, and leaving it, by either name. |
| `watchFullscreen(handler)` | Calls `handler(element or null)` on every change, by either event name; answers the function that stops. |
| `keepScreenAwake()` | Holds a screen wake lock while a program runs, so a game watched rather than played (an intro, a cutscene) does not dim and lock the screen. Asked for again whenever the page is shown (the browser lets it go when the page is hidden) and at the next gesture after a refusal. Answers `{ held(), pause(), resume(), release(), refusal() }`: `pause` with a paused run, `release` when it ends; `refusal()` is why the browser would not hold it, `unsupported` with no wake lock. |

## The controller

| Member | What it does |
| --- | --- |
| `run({ maxTurns?, timeoutMs? })` | Runs the program until it ends or is stopped; resolves with its exit code. There is no limit unless one is named: `maxTurns`, scheduler turns in which the program ran something, or `timeoutMs`, milliseconds by the wall clock whatever it did, both for ending a program that would not end. A program that exits or falls leaves what it started running, and the run goes on until the last of it ends; `timeoutMs` is the run's, and stops that too. Rejects with an error whose `reason` is `stopped` when `stop()` ended it, `disposed` when the run is disposed under it, `runaway` at `maxTurns` or `timeoutMs`, `guest-fault` at a fault nothing in the program handles - whatever `concurrency` is. A program that fell is told at once by the `error` event, though what it left may run on. A child ended so ends alone, with the code -1. |
| `pause()`, `resume()` | Hold the run, and go on from the same place. |
| `stop()` | Ends the run - the program, paused or not, and every process it started: `run()` rejects once they are gone. No `error` event is told, and the engine still answers (its report, its files) until `dispose()`. Nothing when no run is under way. |
| `dispose()` | Ends the run - the program and every process it started - and frees the engine; the worker stays with the canvas. What needs the engine is then refused, the error's `reason` `disposed`; a controller still held keeps none of the run's memory. |
| `on(name, handler)` | Subscribes to an event (below); returns the function that unsubscribes. |
| `answerMessageBox(id, button)` | Answers a `message-box` event with the id of the button pressed. |
| `input.attach(canvas, { pointerLock? })`, `input.detach()` | Capture keyboard, mouse and gamepads from the canvas, or stop. |
| `input.send(event)`, `input.poll()` | Send an input event yourself; poll the gamepads (call once a frame). An event is `{ kind, ... }`: `key` (`code` a `KeyboardEvent.code`, `down`), `text` (`text`, the character the `key` press sent just before it typed: it rides on that press and reaches no one alone), `type` (`text`, characters with no key behind them, delivered as Windows delivers `SendInput`'s Unicode input: a `VK_PACKET` press and release each, and `WM_CHAR` from `TranslateMessage`), `paste` (`text`, for the clipboard), `pointerMove` (`x`, `y` in the picture's pixels, and/or `dx`, `dy`), `pointerButton` (`button` `left`/`right`/`middle`/`x1`/`x2`, `down`), `wheel` (`delta` in multiples of 120), `focus` (`gained`), `padAxis` (`axis`, `value` -1..1), `padButton` (`index`, `down`). |
| `input.showKeyboard()`, `input.hideKeyboard()`, `input.keyboardShown()` | A phone's on-screen keyboard, typing into the game. `showKeyboard` must be called inside a touch's own handler (`click`, `touchend`), the only moment a phone shows its keyboard; it focuses a field the engine keeps beside the attached canvas and answers whether the field took the focus. What is typed reaches the program as a keyboard with keys would send it: each character on the US layout's key that types it, with Shift held where needed (so `WM_KEYDOWN`, `GetAsyncKeyState` and DirectInput see it), a character no key there types as `type`, a line break as Enter and a deletion as Backspace; a paired keyboard's keys go through as keys. Put away by the phone's own button, the keyboard leaves the game the focus. `false` with no canvas attached. |
| `input.route()` | Clicks and key taps driven from outside, one step at a time. `click(x, y, { button? })` and `key(code, frames?)` queue steps; `tick()` sends the next and returns how many are left (call it once a frame, or on a timer for a program that does not present). A click first pushes the pointer far up and left, on the next step moves it from the corner to the point and presses, and releases on the step after. A program that moves its own cursor by relative motion (DirectInput) thus clicks where the window's pointer is, wherever it had put its cursor. |
| `soundOutput()` | Shared directory used by `openSpeaker`. The engine publishes tables when devices open. The worklet reads the current list at block boundaries. |
| `audio.memory()`, `audio.format()` | The output's shared table and `{ sampleRate, channels }`, for the `AudioWorkletNode`; the table is null until the program opens its first sound device, and comes then as `sound-table` with `id: 'run'`. `readSoundTable(table)` from `@bottlify/core/sound-meter` reads the speaker off it without asking the engine: `{ rate, blocks, starvedBlocks, starvedFrames }`, the device's rate and, since the table was made, the output blocks asked for, those found short and the frames they lacked - the gaps heard as a crackle. A sound meter's source. |
| `adapter` | `{ vendor, architecture, description }` of the GPU the engine opened. |
| `canvas`, `host` | The viewport and where the engine runs. |
| `frames()`, `presented()` | Frames shown so far; the history of presents: `{ count, history }`, with `history` null and `notRecorded` saying why where the graphics worker shows the frames. |
| `frameClock()` | A promise of the run's frame clock: a `Uint8Array` over its range of the run's memory, which the engine writes each frame's time into as it reaches the canvas, every API and path alike; `null` before a program starts, and a new one each run. Open it once with `openFrameClock(memory)` from `@bottlify/core/frame-clock` and `read(since, times)` it on the page's own animation frames, without asking the engine again: it answers the frames shown so far and fills the caller's `times` with the newest 1023 times after the `since`-th frame, milliseconds of the engine's clock - only their gaps mean anything. An fps meter's source. |
| `files.list(path)`, `files.read(path)` | The volume as the program sees it; `read` is a promise of the whole file (a lazily read bundle's blocks fetched first), null for no file. |
| `session.export()`, `registry().toJSON()` | After the exit: the files the program wrote (with `collectOnExit`) and its registry. A file with more than one name (a hard link) is in the list under each of its names, with the same bytes. A file of an `opfs` session the program did not write is `{ path, size, read(offset?, length?) }`, its bytes read when asked. On the engine's own thread, one of the bundle's it wrote only a part of has `size` and `read` beside its `bytes`, which throw while some of the bundle's part is not here. Where the bundle cannot be fetched that `read` rejects with an error naming the file; an exit that carries the files (`collectOnExit`) fails whole then, as an installation short of a file is none. |
| `attachLog(sink)`, `detachLog(sink)` | What the program writes to its standard handles, as `(handle, text)`. |
| `diagnostics(layer?)` | What every layer counts, or one layer: a request to the engine's thread, a millisecond of it or less for a layer in a game. Nothing is walked for it that grows with a run - the translated regions, the handles, the textures; what takes that is in `report()`, and for a tool in `debug.tables(layer?)`, which costs tens of milliseconds. What a page follows while a program plays it reads without asking (`log.counters`, `log.zones`). Besides the layers' tables, a `windows` table lists the run's windows as every process reports them: every process's top-level windows, topmost first, each with its process, title, class, visibility and rectangle, and the run's foreground and captured windows. |
| `report()` | Everything the engine can say about the run in one answer: every layer's diagnostics, the phase profile and recent frames, `trace()`, the threads, guest time by module, and the guest code around its most-sampled addresses (`hotCode`, 4 KiB pages as base64). The app layer's table lists the divergences reported so far (`divergences`, the first 128) and every loss with its count (`losses`), so an error the journal has let go of is still there. Devices drawing in the graphics worker are asked for their counters and awaited for up to a second, so the graphics table includes them. With `watchBuffers`, `buffers` is every thread's buffers of 1 MiB or more (or the size it names) by owner (`listed`, the largest first), their sum (`bytes`) and how much of it no site named (`unnamedBytes`). A request, not for polling. |
| `translationPool()` | The run's pool of translation workers as it stands: how many workers it holds and how many are idle, how many work for each process, how many it opened and lent, the joins and leaves its driver decided, and a journal of the last decisions (`start`, `join`, `leave`, `exit`, each with the process, the time and the workers it had after). `null` where the run has none. |
| `runCache()` | The run's cache as its keeper stands, the run's and not a process's: its records, hot and cold bodies and their bytes, segments and the bytes placed in them, what went to the run's folder and came back, the bodies let go of, how often room was asked of it for the account's other kinds (`roomAsked`) and the pages it gave to the run's memory's demand (`gaveForDemand`), its `budget` and the most it held at once (`segmentBytesPeak`, `placedBytesPeak`), the owners given names of their own (`owners`: a graphics root, a process's scratches, the run's own) and what those left behind them (`ownerTails`: owners, bodies and bytes; each also a `loss`), what each owner whose names are out holds now, but one a worker writes through by a channel (`ownersOut`, by its prefix: bodies, bytes, those in memory, blocks), and by space, the part of a name before its first `/` (`spaces`: each one's bodies and bytes, those in memory, and the blocks they take there, whose difference is what rounding to blocks costs that space), and the same as the cache stood when it had the most placed (`spacesPeak`, weighed with `spacesPeakAt` bytes placed, an eighth more placed since at most; `roundingBytesPeak` is the peak's own): a run's bodies go cold as it goes on, so its end holds few. What came back from the disk, by space (`spacesBack`, the whole cache's in `broughtBack`): how often (`times`, `bytes`), of it the first time since the body was made (`first`, `firstBytes`), bodies an earlier run left (`unread`), and the rest by how long before each was last read (`byAge`: under 1, 3, 10, 30 and 120 s, and longer). What went to the disk, by space (`spacesWritten`: `times`, `bytes`, and `unread`, `unreadBytes`, what left it never read). Why the segments hold more than is placed in them: whole pages free between bodies (`freeInsideBytes`) and past the last (`freeEndBytes`), and room in pages a body lies in (`holeBytes`); `memoryBytes`: the length of the memory they lie in, which never shrinks. `touched`: the bytes of it ever touched, which a tab pays for to the end (`bytes`, `freeBytes` of them free now), and who held them as they last grew (`most`: the program's `frames`, the `cache`, the engine's own `placed` and `taken`, `free`); null for a cache in a memory of its own. `persistent`: whether its disk is the origin's store, what it keeps the next run's; `storeLost`: why the store did not open (null where it did, or there is none; also a `loss`); `saves`: the saves of its index made and those not whole; `diskLost`: why the cache has no disk in the run's folder it fell back to (null where it has one, or the run has no folder; also a `loss`). A process joined to a run kept elsewhere answers `not measured` with the reason. What each owner of `ownersOut` holds, and any space past the 24 counted as their bodies come and go, is added up record by record each time: for a tool or the end of a run, not to be asked while a program plays. |
| `storeModules()` | The compiled modules the run's thread keeps alive for its processes, so a process compiling the same bytes is handed the code compiled (`sharedModuleBytes`): `held` and their wasm `bytes`, `hits`, `added`, `dropped` (let go for room, cold, or replaced) and of those `retired` (released immediately on a runtime’s replacement or eviction request). A run that keeps none answers `not measured` with the reason. |
| `trace()`, `traffic()` | The last host calls as text; messages counted by kind. |
| `log.*` | The journal and counters: `recent`, `drain`, `setLevel`, `setDefaultLevel`, `areas`, `profile`, `frames`, `drops` (the frame rate, the slowest 1% and 0.1% as rates, and each frame over twice the median and longer than a 60 Hz refresh named by what grew in it), `counters`, `table`, `zones`, `threads`, `guestByModule`, `stats`, `memory`, `live`. With `concurrency` above 1, `frames`, `drops`, `profile`, `counters`, `table`, `threads`, `guestByModule` and `live` are the presenting process's (of the processes standing, the one with the most frames among its last 240, the later of two alike), read where its worker keeps them and never asked of it; where no process has a frame to read, `drops` and `profile` answer `notMeasured` and no rates, and `frames` an empty list. |
| `log.zones()` | The run's memory by zone, read where the run keeps it, nothing asked of the engine's thread: `guest` and `translation` as the run's accounts hold them now (`bytes`), `heaps` - what no account counts - as the sum of the pools the layers publish (`pools` by `<layer>.<pool>`, each bytes or `'not measured'`; `notMeasured` the pools its `bytes` does not hold), over every process standing. A zone nothing published says `'not measured'`, never 0; `null` before the engine has published anything. Beside it, through `counters`: `cpu` - `instructions` (also between frames, for a load that presents none), `executorReports` (reports asked of other executors' workers), `executorReportsRefused` (those of them their link refused, each said in its executor's row as `not answered: <why>`); `loader` - `images` loaded; `app` - `bundle.distinct` blocks read and `bundle.rangeBytes` fetched. |
| `log.live()` | What a view that follows the run reads, typically once a second: `instructions` retired, every profiler phase (`phases`, name, kind, count, `selfMs`), the guest's `threads` (id, name, instructions, state), the memory layer's `regions` (name, base, size), the cpu sampler's 64 heaviest 64-byte buckets (`samples`, address and instructions), the sidecar `hooks` (name, calls, ms) and `graphics`: canvas copies (`shown`, `shownBy` by surface), the device that draws (`device`: `draws`, `gpuFrames`, those timed on the GPU, not all, and their `gpuMs`; `null` where it keeps none: Direct3D 7, OpenGL, no GPU), its `lastFrame` (draws, of them offscreen and into how many targets, clears, `clearColor` or -1, the viewport and the target's size) and the graphics worker's thread (`worker`: `batches`, `readSelfMs`, `sweepMs`; `null` without one). Every figure is cumulative since the start: take two and subtract. Answered by the log keeper from the tables the layers fill as a frame closes (the phases also between frames, at most 100 ms after they moved, for a run that presents nothing), never by the engine's thread. `null` before the program's process stands. |
| `guestProfile.*` | Where the guest ran, by address (`available`, `start`, `read`, `stop`). |

## Events

| Event | Payload | When |
| --- | --- | --- |
| `frame` | `{ width, height, presented }` | A frame reached the canvas, the first or after a resize. Always sent. |
| `exit` | `{ code }` | The program ended. |
| `message-box` | `{ id, text, caption, type, buttons, defaultButton, icon }` | The program shows a message box; answer it with `answerMessageBox`. |
| `program-error` | `{ text, caption, type, trace }` | The program shows a box that reports it is going down: one after it handed an exception to error reporting (`ReportFault`), or one with the stop icon modal to the whole task or system, as the system's and the C runtime's fatal boxes are. The box is still drawn on its desktop; this is for the page to put in front of the person. `trace` is the engine's last account of the run, the exception's among it. |
| `output` | `{ handle, text }` | The program wrote to a standard handle. |
| `cursor` | `{ width, height, hotSpot, bgra, shown }` | The program's cursor changed. Of several processes the last to change its own is told, and as one ends the last still standing's; the page's own, `{ shown: true }`, once none is left. |
| `cursor-moved` | `{ x, y }` | The cursor moved, by the pointer or by the program: its position as a fraction of the viewport each way. A locked pointer has no browser cursor, so the page draws the program's here. |
| `clipboard` | `{ text }` | The program put text on the clipboard. |
| `open-url` | `{ url }` | The program asked the shell to open an address (a link, a `.url` shortcut); the page decides whether to open it. |
| `divergence` | `{ api, detail }` | A call answered differently from Windows: accepted, and not all of it done. Said once; journalled as a warning. |
| `loss` | `{ api, detail, seen?, code? }` | Something the program made did not happen at all: a draw or a frame dropped, an object the GPU refused. `code` `'DISK_FULL'`: the run's cache has no room for what the program writes; it holds as much as the smaller of `memorySize` and `machineMemory`. Said the first time and every 256th with `seen`, the count; journalled as an error. The program is not stopped. With the engine in a worker, the page says its own as `api: 'page'` (a subscription or the input's attach that failed), on the console where no handler listens. |
| `error` | the failure | A failure inside the engine. A handler may return an `Error` for `run()` to reject with in its place; anything else it returns, an async handler's promise too, is no answer (said once, as a `divergence`), and is not waited for. |
| `windows` | `{ windows, because }` | `windows: 'auto'` chose this Windows for the run; `because` says what of the program's image decided it. |
| `present-failed` | the failure | A frame could not be shown. |
| `bundle-fetching` | `{ fetching }` | The program waits on bundle data not yet on this device (`true`), or has all it asked for again (`false`): a page can say a stall is the download. |
| `bundle`, `bundle-*` | details | The bundle was opened; a fetch is retried, a block is unavailable, prefetch, translations it carries. A layer's carry its `layer` (its id). |
| `layer-files-unmounted` | `{ files, layer }` | A layer holds files outside its system files, which are not on the volume. |
| `layer-needed` | `{ layer, program? }` | The machine lacks a runtime a layer carries: a managed program (`program`, its path) is loaded on a volume with no .NET Framework that runs it, or a program started the .NET Framework 4's setup, which succeeds (A249). `layer` names it: `dotnet48-x86`, the .NET Framework 4.8 for a 32-bit program or machine, `dotnet48-amd64` for a 64-bit one. The program goes on as it would without; mount the layer (`bundle.layers`, or `layers` for an install) from the next start. |
| `storage-full` | `{ reason }` | A body of the run's cache (a block, a translation) could not be written to the origin's store for lack of room; said once a run, the store's keeper letting its least recently used packs go for what comes next. The run goes on, the block held in memory. |
| `libraries`, `libraries-missing`, `library-*`, `import-unresolved`, `unimplemented` | names | Which DLLs were bound, which are missing, which imports nothing implements. |
| `libraries-not-found` | `{ names, program }` | A program's static import names a library found nowhere and carried by no Windows: the process ends at its start with STATUS_DLL_NOT_FOUND (0xC0000135), as on Windows, and `run` answers that code (A256). |
| `process-*` | details | A child process was created, started or ended. `process-resumed` carries its exit code and, as `diagnostics`, each of its layers' name, status and the numbers and flags of its metrics (and of a metric's fields), not their lists or text; an `error` about a process in a worker carries the same on its error. |
| `session` | `{ changes }` | The program changed files on the volume; the session is saved shortly after. |
| `sound-table`, `sound-table-closed` | `{ id, table }`, `{ id }` | A sound table the speaker mixes: the run's (`id: 'run'`), made at the program's first sound device, or one of a process beside another, closed as it goes. |
