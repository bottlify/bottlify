# Threads: who starts whom, and why

A tab runs nine kinds of thread, three of them several times over. The page starts three: the
engine thread, the log keeper and the AudioWorklet. The engine thread starts the graphics thread, a
process thread for each process past the first where processes run at once, the run's pool of translation
threads, which it lends to the processes, and the one a bundle's blocks are brought, checked and unpacked on. The thread a
process runs on starts that process's executors: one worker for each processor core the program is
given past the first.

Nearly all the work happens on the thread the program runs on: the engine thread, or, where
processes run at once, the process's own thread. The others take from it what can run in parallel,
or what the browser only allows off the main thread.

The engine runs on a cross-origin isolated page and only there: the program's memory, the run's
cache, the log and the sound's voice table are `SharedArrayBuffer`s every thread below reads in
place, and `createApp` refuses a page without them (`core/src/concurrency.js`):

![Processes and cores run at once over shared memory](../runs-isolated.svg)

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 56, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TB
  P["<b>Page main thread</b><br/>launcher · createApp<br/>core/src/host/create.js"]
  E["<b>Engine thread</b><br/>core/src/host/engine.worker.js"]
  K["<b>Log keeper</b><br/>core/src/host/log.worker.js"]
  A["<b>AudioWorklet</b><br/>core/src/layers/audio/output/worklet.js"]
  G["<b>Graphics thread</b><br/>core/src/host/graphics.worker.js"]
  T["<b>Translation threads</b><br/>cork/src/runtime/translator-rust.worker.js"]
  R["<b>Process threads</b><br/>core/src/host/process.worker.js"]
  C["<b>Ahead compiler</b><br/>cork/src/runtime/ahead.worker.js"]
  X["<b>Executors</b><br/>core/src/layers/cpu/internal/executor.worker.js"]
  W["<b>Bundle unpacker</b><br/>core/src/process/unpacker.worker.js"]
  P -->|"new Worker"| E
  P -->|"new Worker"| K
  P -->|"audioWorklet.addModule<br/>new AudioWorkletNode + sound directory"| A
  E -->|"new Worker<br/>at start, if there is a canvas"| G
  E -->|"new Worker<br/>the run's pool"| T
  E -->|"new Worker<br/>with concurrency, a child process"| R
  E -->|"new Worker<br/>a compressed block"| W
  E -->|"new Worker<br/>its process's cores"| X
  R -->|"new Worker<br/>its process's cores"| X
  E -->|"new Worker<br/>functions to compile ahead"| C
  X -->|"new Worker<br/>functions to compile ahead"| C
```

| Thread | Started by | When | Why a thread of its own |
| --- | --- | --- | --- |
| Page main thread | the browser | always | The launcher's interface, the `createApp` call and DOM events live here. Per frame it does one thing only: polls the gamepads (`requestAnimationFrame` → `input.poll`) |
| Engine thread | the page, [`core/src/host/create.js`](../../modules/core/src/host/create.js) | always. With `?host=thread` the engine runs on the page's thread instead, over the same protocol | The program runs in long quanta. On the page's thread it would be interrupted by garbage collection and the interface's rendering, and a click would wait for the quantum to end. Synchronous OPFS access also exists only in a worker. A WebGPU device cannot move between threads, so the worker opens its own and gets the canvas as an `OffscreenCanvas` |
| Log keeper | the page, [`core/src/host/remote.js`](../../modules/core/src/host/remote.js) | once a page first reads the journal's records (`app.log.recent`, `drain`, `stats`), never where none does; the counters, the zones, the frames and the other tables are read on the page, where they lie: a thread that sleeps all of a game keeps what WebKit's engine would let go of. What was written before is read from the run's memory, as far back as its ring reaches. Without `Worker`, the keeper opens the same link on the page | The engine writes its journal, counters and tables into shared memory, names the run's accounts where they lie, and answers no questions. The keeper drains the ring before it laps, keeps the history and works out frames, the profile and the per-module breakdown, and answers a view that follows the run (`log.live`: instructions, phases, threads, the hottest code, hooks, frames shown, draws, the GPU's and the graphics worker's time) from the tables the layers fill as each frame closes, and the run's memory by zone (`log.zones`) from the accounts and the pools the layers publish. Logging and watching then cost neither the page nor the engine anything; `diagnostics()` and `report()` are the engine's thread describing itself, for a report, not for a poll |
| Graphics thread | the page where there is a canvas ([`core/src/host/page-graphics.js`](../../modules/core/src/host/page-graphics.js)), which hands each engine a port to it, else the engine thread; asked to draw by [`graphics-worker.js`](../../modules/core/src/host/graphics-worker.js) (called from `serve.js`) | at start, if the engine has a canvas and `device.graphicsWorker: false` is not set (`?graphicsWorker=off` in the launcher). Made when the run starts, joined to the run's memory by its `attach` (`joined` in the worker). It is given the canvas for good, so at the run's end it leaves it (Cellar's `run.leave`): its roots, its device and all it holds of the run go, and it joins the next one in the same canvas with a device of its own. One that does not come out in 5 s is ended, and the canvas with it; one with no canvas is ended with its run. If it opens no device within 10 s, everything draws on the engine thread | Its job is to draw all the graphics, so the engine thread only keeps state and answers the program. Today Direct3D 7, 8, 9, 10, 11 and OpenGL are played here on a WebGPU device of its own; Vulkan will move here too. Measured on a scene of Direct3D draws (2026-10), the engine thread spent 0.69 ms a frame instead of 2.95 |
| Translation threads | the run's pool, [`core/src/host/pool/pool.js`](../../modules/core/src/host/pool/pool.js) (made in `app.js`) | when the engine is cork and a translator would use a worker; elsewhere each process opens a translator of its own. A process is lent one at its start, however many the run holds (one left waiting interprets nearly all it runs), and the pool's driver adds more while its translation lags (section 5) and the run holds fewer than the host's cores less two (`cork.poolCapacity`); a process whose workers sat idle 5 s gives back its first, translates on its own thread, and is lent one again as soon as it does and one is free; under `emitRust: 'alone'`, where it emits nothing itself, it keeps its first once it has had code translated. One sleeping worker is kept; the others are closed. The pool lends to the process's own thread and, for a process on the pool's thread, to its other executors as well, each taken as one more borrower; an executor of a process in a worker of its own opens a translator of its own. Until the first answers `ready`, code runs in the interpreter; with the emitter in JavaScript, which a package has not, regions are translated on the process's own thread | Emits wasm for regions, builds a module and compiles it. The process's thread does not wait for it: it posts a batch and publishes the result between frames, whenever it arrives. A translation thread works for one process at a time, over a port of its own; one that works for none sleeps and holds nothing of any process |
| Ahead compiler | the thread translated code runs on, [`cork/src/runtime/ahead-compiler.js`](../../modules/cork/src/runtime/ahead-compiler.js) | under cork on V8, while there are functions to compile ahead of their first call; ended after 64 modules, the next opened by then, and after a second with none | V8 compiles a function at its first call, on the calling thread. It is a thread of its own that ends, as a thread holds every module it was handed until it collects: with it goes all it held, and the module keeps its code |
| Executors | the thread a process runs on, [`core/src/layers/cpu/internal/executor.js`](../../modules/core/src/layers/cpu/internal/executor.js) | under cork, when the process has more than one core ([`cpu.cores`](../core/configuration.md#cpu)): one for each core past the first, opened by need and let go by the lack of it (`executor-need.js`, `cpu.executorNeed`; [decision A328](../../roadmap/decisions.md)), its threads going to the open ones or opening it again; in a space its state page and tables, 16 MiB, are a run of pages taken as it opens and given back once it is closed, and with none free it does not open: that is never waited for, and asked again a second later; its worker ends its translator, whose tables may be the program's next, and lets go of the run on its own thread (Cellar's `leave`), so closing leaves the process's nothing to repair. One that does not leave in 2 s is said in the journal and ended by force, and its place is used again only after its last turn (`LAST_TURN_MS`: a page's worker writes on for 2 s past `terminate()`). A bundle's next run opens at its start as many as its threads last ran on at once (`cpu/executors-opened` in the translation store), a count that falls as well as rises | Runs the program's threads at once with the process's own thread, over the process's memory itself. A call into Win32 or the kernel, and a fault, waits while the process's thread answers it over the executor's registers. Each opens a translator of its own and takes translations from the run's store through the process, over its Cellar link (`store-relay.js`); a batch module, whose bytes never change under its key, the process lays once in the run's cache from where the store reads it (`layRecord` into the cache space's `fill`: a compressed record inflated straight into the body the cache reserves; a store without it is refused when executors start), and every executor compiles it there in place, inside the read, rather than being sent a copy; a compressed record an executor reads the process inflates into a room of that space for the one read (`inflate`), given back once it is compiled, and a record the process writes it lays in the cache itself, sending only its key; one an executor writes the executor frames into a room the process reserves for it there (`room`; one writer a key at a time, another executor told it is under way), only its key and place crossing the link. If an executor stops with a module or function still open for writing, the process releases its name and room once the worker can no longer write, including during startup and disposal. An image the process maps from the bundle (`mapFile`) is described in the process's own range, and each executor fills a frame of it from the bundle's blocks where they lie in the run's cache; a block gone cold it asks the process to bring back (`warm`). What an executor asks of the process's account alone (room, a frame put out or read back, a block warmed) is answered inside every wait of the process's thread too: an executor holds a frame busy while it asks, and the process may be waiting for that frame |
| Bundle unpacker | the engine thread, [`core/src/process/unpacker.js`](../../modules/core/src/process/unpacker.js) | with the first block of a bundle to check or unpack, and closed after 10 s with none; a bottle on this device whose blocks are all stored opens no such thread | A browser's inflate runs on the thread that asks, and so did a block's checksum. It takes a block's packed bytes from the run's memory, checks them and unpacks them into its room there. It makes a server's range requests too, their bytes copied into the rooms as they come: what the platform makes for them is its garbage, not the engine's; the engine's thread only commits. A block of 256 KiB held that thread 0.77 ms, and 0.05 now (Chrome 158). One a read waits for goes first; while the worker starts, or if it is lost, the engine's thread does it |
| AudioWorklet | the page, `ui/src/engine/session.js` | if sound is on | The Web Audio thread reads Cellar’s seqlock when the active tables change. The engine returns retired tables after the block using them finishes. The device never waits for the engine |
| Process thread | the engine thread, [`core/src/host/process-worker.js`](../../modules/core/src/host/process-worker.js) (called from `app.js`) | with `concurrency` 2 or 4 under cork, once per child process, for as long as it runs; none while the program the page started is alone | A child (the game a launcher starts) runs on a thread of its own, beside its parent, with its own memory and translator. It blocks while it waits instead of taking turns with the engine's event loop. The first program is on the engine thread at any concurrency ([decision A349](../../roadmap/decisions.md)) |

How the threads exchange data. ⇄ means both ways; SAB is `SharedArrayBuffer`, that is, shared
memory.

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 70, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart LR
  P["Page"] -->|"Cellar link ⇄<br/>OffscreenCanvas, file transfers"| E["Engine thread"]
  P -->|"Cellar link ⇄"| K["Log keeper"]
  E -->|"SAB: journal ring"| K
  E -->|"Cellar rings and links ⇄<br/>postMessage: the canvas, Vulkan's ImageBitmap"| G["Graphics thread"]
  E -->|"MessagePort ⇄<br/>SAB: the run's cache, busy cells"| T["Translation threads"]
  E -->|"SAB: voice table<br/>or MessagePort: the mix"| A["AudioWorklet"]
  E -->|"link: two rings in SAB"| R["Process threads"]
  E -->|"SAB: the program's memory,<br/>channel words"| X["Executors"]
  R -->|"SAB: the program's memory,<br/>channel words"| X
```

- **What the host's threads share** - an executor's state words and the process's bell, the
  routines no slice ends inside, a translation thread's busy cell, the run's window cells, the count
  a translator raises as it posts, a log journal's records and dictionary - lies in the run's memory
  (`system/placed-words.js`, Cellar's `place`): under its one budget and report, no buffer of its
  own. What crosses is the place, and each thread opens Cellar's words over it (`openWords`: its
  loads, stores, `add` and waits, one mechanism for every such word). A journal is the run's and its maker never gives it back: every
  process of a thread writes into the first one's, and its places go with the thread's hold on the run.
- **Every Cellar link of the run** - page, log keeper, graphics thread, a process in a worker of
  its own, an executor - is opened through one side of core's (`system/run-link.js`
  `linkSide`). A value that may measure past 16 KiB (an upper bound of what the codec writes,
  taken on the value as it goes: a report, a record of the store, a file read) crosses in a place
  of the run's memory, named by its range, and the side that reads it gives the place back - the
  page and the log keeper, which hold no part of the run's memory, through the side that laid
  it; Cellar copies a value through its ring only up to the record the other side gathers (64 KiB
  to 1 MiB here) and refuses a longer one at the sender. What a pump, a serve or an idle turn
  meets sending a record Cellar gave up is said as a loss and the side goes on: a pump inside a
  host call never becomes a fault of the program. The page and the keeper place nothing, so what
  they send is bounded by the record the other side gathers.
- **What tells of the engine crosses in parts** (`system/answer-parts.js`): `report()`, the layers'
  tables, a process's and an executor's account, a process's last word. They grow with the run and
  are wanted most where memory is short, so none asks the run's memory for a range: the answer is
  encoded once and taken 32 KiB at a time, and one broken off is an error, never a part of it.
- **Page ⇄ engine.** As the run's memory is made, the engine places a Cellar link in it and hands
  the page its end, once (`host/page-link.js`). Only the initial start request precedes the
  link. All later requests, including `run`, use it. The exit code, registry and system library
  names return on the link. A nonempty export transfers its file buffers separately, once per
  buffer even when several pieces share it. The page waits for both parts in either order.
  On a single thread the engine receives arguments directly. Only an explicit transfer
  list opens a temporary port, closed on receipt before the engine builds the run.
  Shared byte views of the run travel as live ranges, including sound tables.
  Native handles outside the link's mapping still require structured clone.
  The canvas is handed over once (`transferControlToOffscreen`), and from then on only the engine and its graphics thread draw into it.
- **Engine → log keeper.** Shared memory only: the keeper waits on the journal's doorbell for each record and reads it (Cellar's `waitForAsync`). The
  page reads the keeper's history over a Cellar link the engine places in the run's memory beside
  the page's. The keeper receives only its link end when it joins. Each journal, including
  the first, travels as offsets over both links. Readers use the run's current buffer and
  retain the dictionary's WebAssembly.Memory across growth. A process in a worker of its own hands
  over where its tables lie the same way as its machine is built, and takes them back before it
  goes, so a view that follows a run asks nothing of the program's thread. The page keeps where the journal
  lies and hands it to the keeper as that opens; replacements follow on the same link.
- **Engine ⇄ graphics.** Each Direct3D 7, 8, 9, 10 (with 11, which shares its device) and OpenGL
  root has two rings in shared memory of its own, one each way (`remote/ring.js`). Calls are
  written into the ring as they are made, a batch a record, and read there by the graphics thread;
  back come the answers to calls only the renderer knows, the presents it played and what it says
  of itself. Multipart records use a range in the run until the last reader releases it.
  A side that finds no room waits on its thread, the
  engine reading what comes back meanwhile, woken by room freed or a record written back on one
  doorbell, so the graphics thread waiting on the ring back goes on. The
  engine says each frame it took in the run's memory and rings a Cellar doorbell the graphics
  thread waits on while a frame is in flight (`remote/shown.js`). The run's `attach` of the
  graphics thread places a Cellar link between the two (`remote/connect.js`
  `attachGraphicsWorker`): on it go where frames are said taken, a frame read back - its place
  in the run's memory and its numbers, a call of a fixed schema -, the switch to frames as
  bytes and the GPU's losses (lost, a frame refused, a frame with no room). The guest's memory
  grown goes in each lending root's ring of calls instead, its place in the run's and its length:
  read in its order among the batches, it waits for nothing said elsewhere. The link carries debugger
  commands, their replies and deferred dumps and snapshots. Pixel picking waits for the
  processes to acknowledge their pause and for the renderer to finish the published batches
  and presents. The worker acknowledges its cache channel on the link before clients start.
  Each process has its own link for roots. A root names its rings, cache
  channel, lending and RAM by place. The engine requests the device over this link after
  the worker joins the run. Only the canvas, once a run, and an
  `ImageBitmap` (a Vulkan frame; a played frame where the engine's thread has the canvas) need a
  separate transfer.
- **Engine ⇄ translation.** Regions to translate go one way; a module's bytes come back.
  The engine compiles them and is the module's one owner. A module whose functions are to be
  compiled ahead of their first call is the exception: a translation thread is handed it, and
  holds it too until it collects.
- **Engine → AudioWorklet.** No messages at all. The voice table lives in shared memory: the page
  gets it in the answer to the start request and hands it to the `AudioWorkletNode`.
- **A process ⇄ its executors.** The program's memory is shared with them as it is; a few words
  of shared memory per executor carry its turns. The process asks for a slice, and every call into
  Win32 or the kernel and every fault the slice reaches waits while the process's thread answers it
  with its own handlers, the executor's registers swapped into its state block for the answer
  (`executor.js`). A report's question to an executor - its translator's diagnostics - goes on
  the same Cellar link and is answered between its runs of guest code; while no slice is out
  the process pumps its side for the answer, woken by its bell. How the executors share
  translations and the store is in section 5. Each
  executor also counts its runs of guest code in those words, which the graphics recorder's write
  watch reads (section 7), and `FlushProcessWriteBuffers` waits on: it returns once every executor
  running guest code when it was called has ended that run, an atomic operation that orders the
  plain loads and stores of translated code on both sides. `GetThreadContext` and
  `SetThreadContext` of a thread running on another executor answer once it has stopped there,
  their caller parked meanwhile; a context set is applied where the thread next runs, through the
  same resume a wait's end uses. To stop an executor the process closes its link, waking even
  a worker waiting for a trap answer. The worker signals in its shared words once it has left
  the slice loop and released its locks. Only then does the process terminate it, so Cellar can
  repair any sibling that exits first without waiting on a lock held by a terminated worker.
  An executor whose worker exits or fails (an error in it is told
  on its link ahead of the close of its side, read by the process even where it finds the link
  closed first; one before it joined the run is thrown to the worker's runtime, whose `error`
  ends its attach) is lost: the slice out on it ends with what its block
  holds, its thread runs on the others, the process ends its worker, and the run keeps a loss
  naming why. The process's side of a closed link is pumped no more, and the program goes on.

**Processes.** How many processes run at once is `createApp({ concurrency })`; what 1, 2 and 4
give is in [`core/README.md`](../core/README.md#how-many-processes). The program the page
started runs on the engine thread. With 1, the default, a child process runs beside it there from
`CreateProcess` on, the two machines taking turns. With 2 or 4 each child has a thread of its own,
and one past that many takes turns with its parent on the parent's thread. A call a parent makes in its child
(`VirtualAllocEx`, `ReadProcessMemory`, `SuspendThread` or `NtQueryInformationThread` on its
thread and the like; the thread's rights are the parent's handle's) is sent to the
child and made there with its own kernel32, between its turns, whichever way it runs
([`kernel32/cross-process.js`](../../modules/core/src/layers/win32/kernel32/cross-process.js)); only
bytes cross. A copy of memory between them is one copy for both libraries' calls
([`kernel32/process-memory.js`](../../modules/core/src/layers/win32/kernel32/process-memory.js)):
the child reads or writes its own pages through their protection, the parent its side, and the
process block a call made between the child's turns reads is the child's, no thread of it running. The other way, a child its parent started with `DEBUG_PROCESS` reports its debug
events to the parent as values - its start (the process, every library mapped with it, the loader's
breakpoint), a library loaded or unloaded, a thread made or ended, `OutputDebugString`, an exception
first and, unhandled, again - and the whole child stops, its threads frozen (their suspend counts
untouched) until the status `ContinueDebugEvent` answers, called directly: a child its parent
debugs is always started beside it, on its thread or
in its worker, never in a worker of its own, so its parent always hears it. While a
thread waits on an exception's answer the exception's context is its context, so a debugger's
`GetThreadContext` and `SetThreadContext` read and change the context it goes on from
([`kernel32/debug-events.js`](../../modules/core/src/layers/win32/kernel32/debug-events.js)). A
debuggee belongs to its debugger's debug object, a kernel object kept in the debugging thread's
block; a wait through an object hears only its debuggees, the event handed out as the state
change the native wait gives and `WaitForDebugEvent` converted from it, and with the object's last
handle, or the debugger's end, its debuggees end where it says `DEBUG_KILL_ON_CLOSE` and go on
otherwise. A child run beside its parent always carries its parent's ear and is heard only while
its record says it is debugged, so `DebugActiveProcess` attaches by marking it and asking it, as
a cross-process call no program can name, to tell what it already is and break in on a thread of
its own. What `NtQueryInformationProcess` says of a process's debugger - its port, a handle to its
debug object, its debug flags - and whether `UnhandledExceptionFilter` leaves the exception to the
debugger are read from that same record, never answered to suit the program that asks.

What the processes of a run share stays on the engine thread: the registry, the volume and the
sharing of its open files, the window directory, ids, named events, semaphores and mutexes and
the object directories and links a native call names them through, the bundle, COM's class table and the services it started ([`core/src/com-link.js`](../../modules/core/src/com-link.js)), the run's directory of processes, the translation store ([`core/src/layers/cpu/internal/store-link.js`](../../modules/core/src/layers/cpu/internal/store-link.js)),
and the batch modules the processes in workers compile: each is posted to the engine thread,
which keeps it alive (`withHeldModules`, as many wasm bytes as `sharedModuleBytes`) in the one
holder cork keeps for the store on that thread, where its own runtimes keep and find theirs, paid
from the tab's account (`translation`) as each is kept and given back as it goes, so a later process that compiles the same bytes from the store gets the code V8 compiled and
tiered up for the first, since V8 keeps one compiled module for the bytes of any module still
alive in the browser's process. When a process replaces a module in a relink or evicts it, it asks the holder to
retire the code too (`retire`). One no process compiled again for cork's `coldMs` goes by a timer,
whether or not another comes. A module in use stays until its last user releases it. Where
another engine runs, none being known to do so, no module is posted or kept.
The run's two accounts, Cellar's ([account](https://github.com/bottlify/cellar/blob/dev/docs/account.md)),
made once by the run ([`cache/account.js`](../../modules/core/src/layers/cache/account.js)
`createRunAccount`), count every process's memory by kind, whichever thread holds it: the
machine's - the guest's memory beside the run's cache's segments - against the machine's memory
(`machineMemory`, the bottle's RAM where unset), and the tab's - the engine's own parts and the
translator's modules - against `tabMemory` (no limit where unset), each process on one holder
number in both. A memory is made or grown only by a compare-exchange that keeps the machine's sum
within it. A take of the machine's that does not fit asks the run's keeper
for room (directly on the engine thread, across the cache's link from a process's worker), which
lets cold bodies go to the run's folder or out; only where that makes none is the take refused,
the guest's allocation answering as on a machine out of memory, and said as a loss. A process
takes what its start needs before it is built, waiting for another to end while there is no room.
A process that ends gives back what it held of these, as an exit closes every handle at once: its
references to named objects go (a name no other process holds is free again), a mutex one of its
threads held is abandoned to the next waiter, and an object another process still holds keeps its
state and nothing of the gone process - not its memory, its scheduler or its link
([`core/src/system-objects.js`](../../modules/core/src/system-objects.js),
[`kernel32/named-objects.js`](../../modules/core/src/layers/win32/kernel32/named-objects.js)).
An object goes by the number its name was given, never another's in the run, and a process reads
names and numbers in the run's memory without asking
([`system/object-names.js`](../../modules/core/src/system/object-names.js)). A thread's wait on one
goes by a word the run lends the link: the run writes the result there and then tells the thread,
so a wait whose time ran out in that moment still finds it was handed the object
([`system/wait-words.js`](../../modules/core/src/system/wait-words.js)). A wait on several of the
run's objects is one wait there, ended for all of them at once by the first to come.
A name is one key in that table whatever its spelling: kernel32's `Global\X`, `Local\X` and a
native call's `\BaseNamedObjects\X` take the object namespace's one walk to the same object
(decisions.md A271).
The engine thread answers a process thread across a link: two rings in shared memory, one each
way, with a doorbell word per side (Cellar's `link`, values encoded by its `codec`). The
process thread blocks on its doorbell for each answer and answers what it is asked meanwhile (the
engine asks it about its windows); a message longer than a ring holds goes in parts. Each side
looks at its doorbell for a few microseconds before it sleeps on it, since a thread woken from
sleep costs far more than the answer. The rings and every wait between two threads of a run - the
link, the page's input ring, the executors' links, the graphics worker's rings and lends - are one
mechanism, Cellar's bell: a wait looks, then sleeps counted beside its word, and whoever moves the
word notifies only when one sleeps. The executors' time-stamp counter takes no lock: its last count is moved on
by one exchange, in Rust ([`tsc.js`](../../modules/core/src/layers/cpu/internal/tsc.js)). A lock the
host's threads share - the sharing table's - is Cellar's owned lock (`lockOwned`), in the run's memory: it holds
its holder's id, so a thread gone while it holds one is repaired, never waited on for good. The run's memory is Cellar's
([memory](https://github.com/bottlify/cellar/blob/dev/docs/memory.md), `createMemory` in
`app.js`'s `runMemoryOf`): a process's worker, an executor's and the graphics worker are attached by it (`attach`,
`joined` in the worker), which places their link in it, hands them their start, and says the
worker gone when it ends or is ended (`end`), so what it held - its place, its link, the pages it
took - is given back. A child process reads an unchanged bundled executable by offset
from its original blocks. The run passes their location at attachment. The worker asks
for a missing block through its link and uses the same location to map the image. A file
written on the volume has no such location, so the parent transfers its fresh read.
Caller-owned program bytes remain with the caller.
When a process runs on the thread fetching its bundle, a synchronous read cannot
wait on the same event loop. Before mapping an EXE or DLL, the loader brings
the blocks covering its PE headers and mapped ranges into the run cache. It
skips the archive following the image. Bundle read-ahead can still fetch adjacent
bytes. If a local child's ranges cannot stay resident, the loader reads a private
snapshot from the handle it opened at launch, even if the name has since changed.
The process receives its graphics link and display acknowledgement
by place when it joins. The graphics worker releases outstanding batches before the process
leaves the run. The process returns its exit status, diagnostics, journal and spare memory
layouts through its link. Only after the run accepts those layouts does the worker send the
corresponding WebAssembly.Memory objects by structured clone. A failed join or a broken
link can still report a startup or transport error by message.
When a process ends, however it ends, its link is closed:
every call still waiting on it fails (a COM call into it answers `RPC_S_CALL_FAILED`), a call made
after fails at once, and the run detaches the windows the process answered for, so nothing asks a
gone process again. The translation workers lent to it and the graphics thread let go of what they
kept for it (the translator port, its graphics roots and rings, and their view of
its memory), whether it said goodbye or failed.

A process thread seldom asks the volume: every change to a drive moves that drive's word in the
run's memory (one word per drive letter), and what a process thread read of a drive - its sizes,
entries and listings, and the 64 KB pieces of its files - is bodies of the run's cache, named by
the drive's word, which every process standing on the drive reads in place until that word moves;
the first process to see it move lets them go. The sharing every open is
settled against is a table in the run's memory under a lock, and a process thread settles its own
opens against it ([`core/src/layers/filesystem/internal/volume-link.js`](../../modules/core/src/layers/filesystem/internal/volume-link.js), `shared-sharing.js`).

A process's Direct3D devices draw on the graphics thread through a Cellar link. Its DirectDraw
and GDI pictures stay in the cache until the engine uploads them and acknowledges their serial
number on the shared display word. Its sound is mixed on the run's voice
table in a span its parent lends it, and the page's input reaches it as the run's window manager
routes it (section 7): what is told a process still being made is kept until it stands, and what is
told one coming down is nobody's
([`core/src/system/standing.js`](../../modules/core/src/system/standing.js)). What it cannot have yet is in [`core/limits.md`](../core/limits/processes.md).

**Shared memory.** The graphics thread reads what the program wrote between `Lock` and `Unlock`
straight out of its memory and writes read-backs into it in place, the program's threads run on
several cores over it, and the page reads the log and the frame clock out of it. `createApp` checks
for it before anything is built ([`core/src/concurrency.js`](../../modules/core/src/concurrency.js),
`roadmap/decisions.md`).
