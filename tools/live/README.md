# Watching a game a person plays: the reference

What `live.mjs` attaches to and the switches of the running engine. Every tool by the
question it answers is in [the catalog](../README.md); the order to look in when a run is
slow, flickers or stops is [DIAGNOSING.md](DIAGNOSING.md).


A person plays in the shared headed browser; these scripts attach to it over
CDP (port 9333, `CDP_PORT` to change) and read the launcher tab and its
workers while it runs. Nothing here drives the page but `live.mjs drive`, which
keeps a headless launcher tab of its own. A worker is reached through the
page's auto-attach (`connect.mjs`), because a cross-origin-isolated page's
workers answer nothing to a direct attach.

The scripts are in the index above. `tools/read/wav-scan.mjs <file.wav>` reads a recording for what is wrong in it: gaps of
silence inside sound, clicks (a step far beyond the signal's own), and exact repeats.

### Switches on the running engine

`window.__bottlify__.app.debug.<name>(...)` in the launcher tab (through `live.mjs eval`), each a
promise of what the engine answers; they act on the game as it runs, no restart. The graphics
ones need the graphics worker.

| switch | what it does |
|---|---|
| `pick(x, y)` | which draws painted that pixel of the shown frame (the centre by default), in their order: `painted` has for each its pass, its call, its pipeline, its target and the texel before and after (`NaN` said as such), a clear or a copy between passes among them. The next whole frame of the running program is taken apart as it is drawn, every draw of it in a pass of its own; a target of another size is read at the same share of its width and height; `unread` names the targets that could not be read. In a build with its instruments alone: `BOTTLIFY_DIAGNOSTICS=1 npm run build` |
| `divide(name)` | leaves out a part of the GPU's work, in either renderer, so that the frame time says what it costs: `'no fixed'` (draws without a pixel shader), `'flat fixed'`, `'flat shaded'`, `'flat'` (their pixels, or all, one colour), `'no small'` (viewports up to 256 pixels), `'no pixels'` (the vertices alone); `divide()` back. The picture breaks, and counts of samples with it |
| `checkDraws(on)` | every draw from a buffer compares what it reads with what the graphics worker was sent, from now on; the report's `drawChecks` gains an entry each time it is turned on (`stale` draws, the first ones as samples; `sentAgain` of `sentBytes` were there already) |
| `captureFrames(n)`, then `captured()` | in a run whose graphics worker captures what it is sent (`game.mjs --graphics-capture`): the frames to measure begin here and the capture ends n presents later; `captured()` ends it if it has not ended and answers `{ counts }`, how many batches, presents and bytes it saw and kept, and why it stopped early if it did; the file is the driver's |
| `handleWords(on)` | `false`: every wait on an event, mutex or semaphore, SetEvent, ResetEvent, ReleaseMutex and ReleaseSemaphore crosses into the host, as with `win32.handleWords: false`; `true` gives the guest its answers back |
| `windows()`, `desktop()` | every live window as the window manager lists it; the desktop picture |
| `modules()`, `moduleAt(address)` | every image mapped and where; which image an address is in |
| `read(address, length)` | guest memory |
| `hook(address, how)` | a watch in front of a routine: its calls in the trace with arguments and answer |
| `ringTrace(n)` | keeps the last n Direct3D calls the guest's command rings carried (calls that never cross to the host one by one), 0 stops; answers what was kept |
| `ringPlay(on)` | `true` counts from now on what plays the Direct3D 8 and 9 command rings on the engine's thread and where the time goes, `false` stops; answers the lines so far, a second: plays, calls and ms by what asked, a run's objects found, calls made and recording, how often each call no routine in the guest answers came to the engine, which of their buffers the program may be writing as it draws, and each kind's calls with its time from one run in sixteen, the clock's own read in it |
| `lendPlay(on)` | the same for the pieces of the program's memory lent to the graphics worker: how many lie in one it has yet to read, how many in one written since, and how many begin where the last ended. It walks the lends out at each, up to tens of microseconds: counts only, never beside a time |
| `bufferRules(on)` | `true` counts from now on which buffers of Direct3D 8 and 9 the program writes after its draws of this frame or the last one read them: with no lock, under NOOVERWRITE, under a lock with neither flag, each judged by bytes that are others, and what share of the reads the first two have. In the report too while it is on. Every lock comes to the engine meanwhile, so the frames are slower: counts only, never beside a time |
| `callRingSkip('A,B')` | names kept out of the bridge's call ring, the one `app.debug.tables()` reads as the bridge's `recentDetailed` (each call with its caller `from`, arguments and answer) |
| `processes()`, `diagnosticsOf(id)`, `readOf(id, address, length)`, `hookOf(id, address, how)` | every process standing, those running beside their parent (children, COM servers, services) marked `beside`; one process's diagnostics (`log.frames`, `log.drops`, `log.profile` and `log.live` read the process that presents, with nothing asked of it), its pipes among them (`win32.pipes`: each handle and what holds the other end); its memory; a watch (`hook`) in front of one of its routines, its calls in the `guest-return` events |
| `accounts()` | every process of the run, standing or ended, with its image, its translators' counts and their sum; what did not answer says `not measured` and why |
| `figures('sharedTime,runCache')` | any part of the layers' diagnostics by name, of every process, and what the run keeps, as JSON; no name lists the names ([which to ask for](DIAGNOSING.md#the-figures-by-name)) |
| `registry`, `exported(lib, name)` | the program's registry; whether a system library exports a name |
| `start(commandLine)` | a program of the bottle started beside the running one as its `CreateProcess` would start it, e.g. `ngen.exe install "C:\App\Game.exe"`; answers the child's process id (null when the line names no image). Its writes reach the session like the program's own |

These are read by the renderers of Direct3D 7 to 9 in JavaScript alone, which are in the tree for
the gates and in no package (`graphics.rust: false`, run from the source). In a run that draws in
Rust each answers with an error that says so, never with silence:

| switch | what it does |
|---|---|
| `dumpFrames(n)`, then `dumped()` | the next n frames written down, every draw with its shaders, stages and state, and every clear with its colour, rectangles and target; `dumped()` is the last |
| `snapshot('t4414')`, then `snapped('t4414')` | a texture as the GPU holds it at the end of the next frame, or a target that is no texture by the name a dump gives it (`s12`, after a dump); what could not be read says why in `info`, and one past 48 KB comes as every so many texels, the mean of all beside |
| `shader('ps585')` | a shader the program drew with, by the id a dump names it: its bytecode and every WGSL translation made of it, each under its variant (fog, sampling, alpha test); `live.mjs shader` prints the bytecode disassembled beside them |
| `freeze(on)` | shows the last frame over and over, the program paused (a running one is paused here and `freeze(false)` resumes it), so a cut or a switch is seen on a still picture |
| `maxDraws(n)` | keeps the first n draws of every frame (-1 all): bisects which draw paints a region |
| `skipTexture('t12,t40')` | drops every draw sampling those textures (names as a dump gives them) |
| `skipShader('vs12,ps40')` | drops every draw made with those shaders |
| `srgb(false)` | reads and writes every texel as stored, D3DSAMP_SRGBTEXTURE and D3DRS_SRGBWRITEENABLE ignored; `srgb()` back |
| `stageLimit(n)` | keeps the first n texture stages of fixed-function draws |
| `textureStats('t642')` | adds to each dump what that texture's top level holds in guest memory, its first bytes among it |
| `occlusion(mode)` | how occlusion counts are answered from now on ('' as measured) |
| `bufferLocks(mode)` | how buffer locks are taken ('' as asked, 'rename' renaming at each) |

One more is on `app.log` rather than `app.debug`, since it reads the profiler's frames:
`app.log.drops(n)` (default 1000; the engine keeps the last 240, about four seconds) answers
the mean frame rate, the slowest 1% and 0.1% as rates, the worst frames, and every frame over 16.7 ms
and twice the median named by the part that grew past an ordinary frame's: `translation` (more
modules instantiated, more translating on the engine's thread, or more interpreted), `guest work` (more instructions), `guest slower` (the
same work, slower), `host <phase>`, `fetch` or `waiting` (parked), `outside the engine` (wall
time no phase accounts for: `garbage collection` when the heap shrank). GPU time is not in the
frame record yet, nor the heap in a worker, and each is said to be not measured (`modules/core/src/frame-drops.js`).

#### A wrong picture in a running game, step by step

The person at the game holds the pause; nothing here presses resume or reloads the tab.

1. Start `live.mjs console > dbg/console.log` before anything else and read it grouped by kind: a
   WebGPU validation error drops a whole frame, and Chrome stops printing them after a few
   hundred per device, so a log started late shows nothing.
2. `live.mjs eval "window.__bottlify__.app.debug.pick(x, y)"` at a wrong pixel and at a right one
   beside it, the program running: the first draw whose texel comes out otherwise is the one, and
   what it read was written by an earlier line or by none. A `NaN` spreads from the line it first
   stands in.
3. Ask again a few times: a target painted in every other frame, a shadow cascade or a cached map,
   is in one answer and not in the next.
4. `divide('flat shaded')` and the other parts, to see what is left of the picture without them.
5. A visual bisect is the person's to judge, not a screenshot's (a VM's GPU driver distorts
   them): switch a group off and leave it, say what is off, wait for the verdict.
6. Before blaming the data, work the shader out on what it read: if the GPU's answer follows from
   its inputs, they or the state around the draw (stencil, which pixels it reaches) are wrong;
   if not, the translation is.

`app.debug.tables()` is the whole engine's account (what a report holds), and two reports of
one run diffed (`live.mjs diff`) are a scene's window.
