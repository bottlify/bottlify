# Storage

OPFS is the browser's file system, and each origin (scheme, host, port) has its own. So the launcher
should always be opened at the same address: at another address there is another OPFS, with other
saves. The default is `http://127.0.0.1:5180`. With `TLS_DIR` the server listens for https on every
address: from another machine, without a secure context, there is neither OPFS nor
`SharedArrayBuffer`.

The run's cache is guest memory: its keeper holds everything - its index, every body - in the
run's one memory, Cellar's (`createMemory`, `runMemoryOf` in `app.js`), its pages taken from the
account every process's frames are taken from, the memory growing with what is given. Its
`hot` is the bottle's RAM rounded up to a power of two (16 GiB at most); its `limit`, the commit limit,
is that and a page file twice as large, within what the disk has room for, and the RAM alone where the run has
no disk (`pageFile: false`, or no origin file system on its thread). With a disk the cache keeps a floor
of the RAM, a 64th and 4 MiB at most (`cacheFloorOf`), that no program's page takes. The run's accounts lie in it too,
and every worker the run attaches opens it. A process's space is Cellar's frames over those pages
(`openFrames`, in `cork-host.js`): a frame cold when room is wanted goes to the keeper as a body
under `frames/<n>/`, the run cache disk its page file, and comes back on its next access. What
the program says of its memory goes to those frames, whole frames only: `MEM_RESET` and
`DiscardVirtualMemory` let the contents go with nothing written (zeros after),
`OfferVirtualMemory` lets them go when room is wanted and `ReclaimVirtualMemory` takes them back
(`ERROR_BUSY` where they went), `PrefetchVirtualMemory` reads them back now.

A thread sees this memory through typed arrays, taken again as it grows. The end of its
bytes is kept as a number, or where it is asked seldom is `byteLength`, never `length`: Node 24's V8 can compile a comparison with
the `length` of a view that was short once so that from 2^31 elements on it is negative, and
bytes that are there read as past the end (`tools/checks/check-view-lengths.mjs` by the source,
`tools/lib/view-lengths.mjs` in a run).

A [cache writer](../../modules/core/src/layers/cache/writes.js) owns a whole name on its reader
from the start of a write until it commits or abandons the body. This includes time spent in a
fill callback or waiting for an executor. A mutable hold keeps its name until release. A competing
`put`, `fill` or `room` returns false and a competing `hold` returns null. Dropping a prefix removes
published bodies by name across all readers of the keeper. A reservation stays with its writer
until completion or abandonment. A body published after the walk can remain under the old prefix
until another drop or eviction. Process-private holds use separate names. Within one process, release a
hold before reusing its key. Releasing the old handle again leaves the new hold intact.

| Store | Where | What it holds | How it works |
| --- | --- | --- | --- |
| Block cache | The run's cache, space `blocks/<id>-<fingerprint>/`: shared memory, and the origin's store (`bottlify-cache.v1`) | bundle blocks already fetched from the server, decoded | A bottle on this device (`bundle.local`, a `fetch` that reads at once: `fetch.now`) is not kept here: a program's read of a stored block goes straight from its file into the program's buffer where possible, and nothing fills the store with it; only a compressed block, or one an image is mapped from, is a body. Otherwise, a body of the run's Cellar keeper a block, named by its index, as a read hands it out (a deflate block inflated, a zstd block unpacked, as it is fetched), kept for later runs (`disk: 'kept'`). Hot, it lies in the run cache's shared memory within its one budget, and a read copies it from there into what the program asked for; a read that reached its end cools it at once (`coolNow`), to the store or the run's disk where there is one, so it is not held beside the bytes the program has; the 128 used last stay (32 MiB), and any other, one idle 10 s, or one pushed out for room goes cold into the store's packs, and a read brings it back from there at once. Every two seconds at most, and as the run ends, the keeper saves its index, which the next run's keeper reads; `order` beside the blocks is the order a start first read them in. `bundle.store: null` keeps none for a later run: idle or pushed out, a block goes to the run's own disk (`disk: 'run'`); where the run's cache has no disk it leaves for room alone, never for idling, and is fetched again. A program's image or library from the bundle is mapped from its blocks where they lie: each frame of it is filled from them as it is first touched, on whichever executor touches it, and a block missing is fetched as it is touched, the thread that touched it waiting for it by name - a host call in a process on a thread of its own waiting across its link while the run's thread fetches it (`bringNow`, `fetchNow`); in a process on the bundle's own thread a bundle on this device is read at once (`bringNow`), and another's blocks are fetched before the image is mapped (decisions.md A297). A program's view of a bundle's file is backed the same way ([`mapping.js`](../../modules/core/src/layers/win32/kernel32/mapping.js) `framesOf`): a clean frame is let go of under pressure and filled again, a written one is the process's own, and what it wrote goes back to the file, a copy in the session (decisions.md A303). |
| cork translations | The run's cache, space `records/<id>/`: shared memory, and the origin's store (`bottlify-cache.v1`) | translated regions, each keyed by its entry, the x87 stack top it was made for (any, for a region with no x87 in it) and the run's modes, and a version of other bytes at the same entry (code patched as it runs) beside it under its bytes' hash; the modules their code is in; and a map from every stored block to the region holding it, so a run that meets a block first in another order takes that region | A body of the run's Cellar keeper a record (`translation-store.js`), named by a hash of its key, after a byte that says how it is stored: as it is (kind 0), or a four-byte little-endian length and raw deflate (kind 2). The reader also accepts raw deflate without a length (kind 1). [Framing](../../modules/cork/src/runtime/record-frame.js) runs synchronously with one reusable compression workspace per thread. The writer borrows the input until it fills the body, compressing again if another record used that workspace while it waited for room. Kept for later runs (`disk: 'kept'`): one idle 10 s, or pushed out for room, goes cold into the store's packs, and a lookup brings it back at once. Cellar keeps their places, the index the next run reads and the packs' compaction; a seed exported from it is made of the records the cache names under its space (`reader.names`), and `.seeded` keeps the last seed taken in. A process in a worker of its own reads the records in place through its own reader of the cache (`recordsIn`); only what it writes crosses to the store's thread. |
| D3DX shader compiles | The run's cache, space `d3dx-compiles/`: shared memory, and the origin's store (`bottlify-cache.v1`) | what `D3DXCompileShader` and an effect's passes compiled to, refusals too | A body is keyed by the source, the entry, the profile, the flags, the macros and a digest of the compiler's own files (`compiler-version.js`, written by `npm run build`), so an answer of another build is never given; the files it included are asked for again and compared, and a body whose sum is wrong is compiled again |
| Render pipelines | The run's cache, space `pipelines/<id>/`: shared memory, and the origin's store (`bottlify-cache.v1`) | the descriptor of every render pipeline a run asked the GPU for, with its WGSL texts once each | One body for a device's features, written by the graphics worker ten seconds after the last was asked for and as the last device of the program goes: JSON of this run's, in the order they were asked for, then of those only the run before asked for; 1,024 and 4 MB of text at most. A pipeline is handed over where the descriptor and both texts are the same to the letter, so a build that translates a shader otherwise finds nothing of another's |
| Shader modules of Direct3D 7 to 9 | The GPU's process | each WGSL text a pipeline was made of | 50 MB by what one takes there, some 0.4 MB and 100 bytes a character of its text: past it the one asked for longest ago goes alone, never by the clock, as the next pipeline of a known shader is asked for in the midst of a frame |
| Session | OPFS: `<id>.files/` | the files the program wrote, its registry, its hard links, its reparse points and its files' numbers and attributes | One entry per file, named by a hash of its path, which it holds inside; the registry is an entry of its own. A file with more than one name (`CreateHardLink`) is one entry under the path its bytes are kept at, and a `<links>` entry lists its other names; a reparse point (`FSCTL_SET_REPARSE_POINT`: a junction, a symbolic link, a tag of a program's own) is a record there too, its buffer in base64 and the place it names beside it, and a junction recorded before buffers were kept reads back as the mount point it is; a file's number on the volume (FileInternalInformation, an open by id), given the first time a program asks and kept across renames and under every name, is a record there too, saved as soon as it is given, so the file has the same number in the next run, and a file a session numbered nothing for is numbered anew when asked; the attributes a program set on a file (`SetFileAttributes`, a create's), which every name of the file shows, go in the same record, and a session saved before they were kept reads its files as never set; a record changed alone saves the `<links>` entry and not the file; a session with no links has no such entry, as before links existed. Laid under `C:`'s writable layer and over the bundle before the first instruction, nothing of it read: a file is read when the program reads it, a megabyte piece at a time, each piece kept in the run's cache under the space `session` (read in place by the run's processes on that thread, under its one budget, never written to its disk: the session is the copy) and let go of idle 30 s or for room, to be read from the session again; copied into the writable layer when the program writes it, and a deletion leaves a tombstone; a file on another drive, or one a hard link names, is applied whole. Restoring saves nothing back; 250 ms after the program stops writing, only the files it changed are written or removed, at a run's first save too (with the registry and any file the folder has no entry for) when the run read its session from the folder; a program that keeps writing is saved at most a tenth of the time, the next save waiting nine times as long as the last took. An older `<id>.session` (one deflate-raw stream) is read once and replaced. The bundle itself never changes |
| Page file | The run's cache, space `pages/`: shared memory, and the run cache disk for room | what the program wrote | The volume's writable layer keeps a file in pieces of 1 MiB (a small file's first piece from one of the cache's 512-byte grains, doubling). A piece being written is memory the cache holds for it (`hold`, counted in its budget, never on its disk), 8 MiB of them at most; past that the least recently written is put in the run's cache as a body of its own, the only copy for the run (`disk: 'run'`), replacing the body it had, and read from there in place when the program reaches it. The cache keeps those bodies in its shared memory, inside its budget, and writes them to its disk in the run's folder for room or when idle 30 s, never letting one go; a body let go of with its piece (a file deleted or cut). A saved file is read a piece at a time as the session's writer reaches it. Where the cache will not take a put (its disk refusing too, or no folder), that is said once and the pieces stay held until it has room again (a body of the page file let go of, or another space's, looked for every 256 writes). Where it has no room to hold a piece a write needs even once the pieces being written are put, the write is refused before any of it lands (`DISK_FULL`: ERROR_DISK_FULL to WriteFile, _lwrite and CopyFile, STATUS_DISK_FULL to NtWriteFile, ENOSPC to the C runtime, and to every library that writes a file its own code: LZERROR_WRITE, STG_E_MEDIUMFULL, VIF_OUTOFSPACE; a file one of them saves whole, a profile, a link or a hive, stays as it was or holds the new bytes, never a part, `win32/common/save-file.js`), said once as a loss; a piece its disk holds is brought back for room the pieces being written make as they are put, and one that cannot come back (the cache's memory all held, its disk full) is a read refused, said once as a loss. One body a piece: nothing of the program's writes is kept anywhere else. Every writable layer, a read-only disc's included, stands on the page file; a volume handed none refuses one, and no store in memory stands in (`filesystem/module.js`) |
| Constant tables | The run's cache, space `tables/`: shared memory alone | tables derived from constant data, the same for every process: GetStringType's three (128 KiB each), a code page's characters and its reverse (up to 128 KiB each) | One body a table (`win32/common/run-tables.js`), made by the first process that asks for it and read in place by every process after, inside each call; never on a disk, and left idle (`idle: 'stay'`) until its room is wanted, to be made again by the next that asks. A table the cache has no room for is read for the call that made it and made again by the next, as one it let go of is: no process keeps one of its own. What a process made, read and was refused room for is its win32 `runTables` figures |
| Scratch | The run's cache, space `scratch/`: shared memory alone | what a layer works in between calls: a DirectDraw blit's rooms, a texture level decoded or converted on its way to the GPU, a staging copy of a GPU ring | Held memory (Cellar's `hold`), one block of a power of two from 4 KiB a scratch, which the keeper never takes back or cools, counted in the budget like a body; grown by holding a larger block and letting the old go, and kept between calls, so a call that asks for what it asked for before makes nothing (`cache/scratch.js`). A process's scratches are held under names of its own (`scratch/<n>/`, the number the run's), wherever it runs; the run's presenter and the graphics worker's backend have their own the same way. Let go of by its layer, or with the process. A hold (`hold`) is the same memory of one length, in whole pages, kept for an object's life, zero as new memory is; one past a quarter of a segment (4 MiB) is a segment of its own, sized to it. Room for a scratch or hold is room that must be had (Cellar's urgent room: busy bodies waited for, pages the guest's frames hold asked of their spaces); one the cache still has no block for (its budget spent on memory held) is refused, saying why; a process always has the run's cache, and its cache layer built without one is an error: `NoRoom` is thrown where it was asked for and counted (`refused`), and no memory of another kind stands in for it - a Direct3D 10 resource's bytes, a renderer's rooms. A played Direct3D 8 or 9 root that lends guest memory holds as every other does: the program's thread waits on it only for a lend being read, which asks the keeper nothing. What is held, refused and how often each grew are the cache layer's `scratch` figures, what is held now also by the name it was asked under (`byName`: `gl/level`, `blit/snapshot`). An owner of names of its own (a graphics root, below) holds memory under its names, in the graphics worker too: the worker waits for the room as for a cold body, which the keeper's thread answers between its turns as well as in its waits (`run-cache.js` `answerAsked`), and a store made anew at about its size (a GL buffer's, every frame) keeps its room rather than asking (`Held.again`), and the owner's going takes back what it still held |
| Run cache disk | OPFS: the origin's store `bottlify-cache.v1/`, one for every run; where another run holds it, `bottlify-runs/<name>/cache/` in the run's own folder | every body of the run's cache that goes to a disk: blocks and translations kept for later runs, the bodies that are the only copy for the run (texels the GPU was given, the page file's pieces), and the translator's emitted functions (`cork/`, `disk: 'run'`) pushed out for room, which a relink reads back | The run's Cellar keeper writes a body to its packs when it is idle 30 s or pushed out for room, and reads it back when it is read; a body kept for later runs (`disk: 'kept'`) is named in the index it saves every two seconds at most and as the run ends, one that is the run's alone (`disk: 'run'`) is not, and the next run's open lets it go; a body the cache can make again (`disk: 'never'`) is never written. One keeper holds the store at a time: a run that finds it held keeps its disk in its own folder, gone with it, and says so (a `loss`). A page clears a bottle's blocks or translations by naming them for the next keeper to let go of as it opens the store (`forgetLater`). |
| Settings | localStorage | the launcher's settings, time to first frame | |

How the program reads a file:

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 40, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TD
  RD["The program's ReadFile"] --> W{"Did the program<br/>write this file?"}
  W -->|"yes"| OV["Layer of writes over the bundle"]
  W -->|"no"| DEV{"Stored block of a bottle<br/>on this device, not hot?"}
  DEV -->|"yes"| DIRECT{"Can fetch.now fill the<br/>destination in place?"}
  DIRECT -->|"yes"| ADOPT["Read into the program's buffer<br/>and record the write"]
  DIRECT -->|"no"| PASS["Read through a temporary cache hold"]
  ADOPT --> OUT
  PASS --> OUT
  DEV -->|"no"| BIT{"Block kept,<br/>hot or cold?"}
  BIT -->|"yes"| SL["Read where the keeper holds it,<br/>brought back from OPFS first if cold"]
  BIT -->|"no"| F["Range request into the block's room<br/>the program thread parks, others run"]
  F --> CRC["CRC-32 check where it landed"]
  CRC --> DEC["Decoded into its room: deflate inflated,<br/>zstd unpacked"]
  DEC --> PUT["Committed in the bundle's keeper (Cellar)"]
  PUT --> SL
  SL --> OUT["Bytes to the program"]
  OV --> OUT
```

- **A bottle on this device is read straight into the program's buffer.** With a synchronous file
  handle (a worker's `createSyncAccessHandle` or Node's file), `fetch.now` fills the requested part
  of each stored block in place. The frames stay resident for the read. The memory layer charges
  the write and invalidates translated code over the bytes written.
  The destination must be one contiguous, writable range. Missing, guarded, held or watched pages
  take the ordinary write path, as does a view the device refuses (such as a growable buffer in
  the browser). The cache holds the bytes just for that copy (`passing`). Neither path keeps a
  block or starts a background fill. Without a synchronous handle (a page's own thread or a
  `Blob`), blocks are kept as a server's are.
- **A bottle kept on this device is read as it is:** its file (`bundle.local`) is the only copy,
  so a block read from it is not checked against its CRC-32 nor read again on a mismatch - the
  same bytes would come back. Only a block fetched from a server is checked, and asked for again
  when it arrived damaged.
- **A block's bytes go straight to where they are kept:** before a range is asked for, each of
  its blocks is given its room in the run's cache, and the source puts the bytes there
  (`bundle.fetch(offset, places)`, [`bundle-fetch.js`](../../modules/core/src/bundle-fetch.js)):
  a response's or a file's byte stream read into one buffer of the request's own and copied
  from there (a stream of another kind chunk by chunk), a file on a host's disk read into each
  room. A server's ranges are asked for and read on the bundle's own thread, once it is there. No array of the range is made. A compressed block's packed bytes are held in the cache until
  a thread of the bundle's own has checked them and unpacked them into the block's room, deflate by
  the engine's own unpacker ([`inflate.js`](../../modules/core/src/system/inflate.js), Rust over that
  memory: a platform's answers with an array for each piece, 2.6 MB made for each MB), and a
  stored block is checked there where it lies ([threads](threads.md)); one
  unpacked on the engine's thread is an array of its own where it is deflated, as the platform's
  inflate takes no view of shared memory. A block fetched ahead that has no room is not asked for at either end of its request, and a block a read
  waits on is given its room before those fetched ahead of it. A range that fails, short or
  damaged, is asked for again into the same rooms. A block is committed once its own checksum
  passes, and those that came whole beside a damaged one stay. A room is one request's: a block on
  its way is waited for, and a read of a bottle on this device that wants one waits for that
  request's commit of that block alone (Cellar's `waitForAsync`, woken by the commit), not for the
  wider read behind it; where that request ends without it, the read fetches it itself.
- **Small reads are the guest's own:** an open handle read twice near the same place has 16 KB of its
  file, 64 KB where the reads follow one another or are of thousands of bytes, in the program's memory ([`file-rows.js`](../../modules/core/src/layers/win32/kernel32/file-rows.js)),
  and `ReadFile`, `SetFilePointer` and `GetFileSize` answer from there with no call of the host - a seek
  anywhere in a file below 4 GB, unless two threads read the handle - till
  the file changes: each process lends words of its memory that a change of a file by any process
  raises ([`change-words.js`](../../modules/core/src/layers/filesystem/internal/change-words.js)), and
  every such call looks at its file's (`roadmap/decisions.md` A370). A stream of the C runtime has
  the same in what it read ahead ([`stream-rows.js`](../../modules/core/src/layers/win32/msvcrt/stream-rows.js)):
  `fread`, `fgets`, `getc`, `ungetc`, `fseek` and `ftell` are the guest's own there, 4 KB at first and
  up to 256 KB where the reads follow one another; as on Windows, a change of the file is seen past
  the 4 KB a stream has read, and within them once it seeks.
- **The block cache does not keep the bundle in memory:** a program can be larger than a gigabyte.
  What is hot is under the keeper's budget; the rest is on the disk, or fetched again.
- **Synchronous handles** (`createSyncAccessHandle`) exist only in a worker. In return, a read from
  OPFS waits for nothing, and `ReadFile` on a block already fetched answers at once.
- **A bottle's Windows** is kept with the session's registry, and a user's folders are on the
  volume under both Windows' names, the files where they were first written
  ([`process/profile-links.js`](../../modules/core/src/process/profile-links.js), A347).
- **The session** is read asynchronously (`getFile`), and an entry of it is written as a draft beside
  the old one and moved over it. What a run wrote is in its report (the `app` table's
  `saved`): saves, files, bytes, and the files with the most of them, as a program that changes a
  byte of a large file has all of it written.
- **One writer:** every store above writes through one module, which says once how: a
  synchronous handle is taken in one place; a write the disk takes in part is a failure, as a
  refused one is (a translation record so written breaks the store for the run, a block stays
  in memory and is fetched again once pushed out); an entry of the session is
  written beside the old one and moved into place, so a save cut short leaves the last one whole
  (`roadmap/decisions.md` A372), and one refused for room is taken away, and the next save is
  written once there is room; a translation store's
  `current` cut short names no generation, and nothing is removed for it.
- **What the program writes is not held in memory whole:** an installer that unpacks a gigabyte
  holds the 8 MiB of pieces it is writing in memory of its own and the rest in the run's cache,
  inside its budget and on its disk past it; a file the bundle carries that it writes into, cuts,
  renames or links is laid over the bundle's: the pieces (1 MiB) it changes are held, the rest read
  where the bundle keeps them. One a session holds is brought in whole at its first change, as a
  save puts another in its place. A view of a file it wrote is filled as it is touched, from the
  file's pieces as they were at the mapping; a piece written over meanwhile is there twice, until
  the view goes.
- **The run's cache is one kind of the machine's account** (`createRunAccount` in
  [`cache/account.js`](../../modules/core/src/layers/cache/account.js)): its segments and its
  keeper's records count against the machine's memory beside the guests' memories, and a take of
  theirs that does not fit has its keeper let cold bodies go to the run's folder, or out, first.
  The engine's own parts and the translator's modules are the tab's account, and take no room of
  the machine's.
  A block a read waits on asks its room as room that must be had (Cellar's urgent room: busy
  bodies waited for, the least recently used let go, and where the run's memory is held by spaces
  of frames, their coldest frames put out to the cache's disk for it, as the run's cache is opened
  with the memory's account of pages); a block fetched ahead of any read asks plain room and is
  passed over without one. A session's piece a read waits on is put as room that must be had too.
  A block or a piece the cache refuses even so is kept nowhere else, and the read waiting on it
  fails as a device error does, with Cellar's reason (`ReadFile` answers FALSE with
  ERROR_IO_DEVICE, said as a loss); a block so refused is said as a loss of the bundle's as well.

Where to look in the code: [`core/src/layers/filesystem/internal/bundle/cache.js`](../../modules/core/src/layers/filesystem/internal/bundle/cache.js) (blocks),
[`core/src/process/bundle-mount.js`](../../modules/core/src/process/bundle-mount.js) (fetching them),
[`core/src/layers/filesystem/internal/opfs-disk.js`](../../modules/core/src/layers/filesystem/internal/opfs-disk.js) (the keeper's disk),
[`core/src/bundle-saved.js`](../../modules/core/src/bundle-saved.js) (what a page reads of it:
a file or folder not there is no block, any other refusal of the origin's rejects),
[`core/src/layers/filesystem/internal/page-file.js`](../../modules/core/src/layers/filesystem/internal/page-file.js) (the page file),
[`core/src/layers/filesystem/internal/run-folder.js`](../../modules/core/src/layers/filesystem/internal/run-folder.js) (the run's folder),
[`core/src/process/run-cache.js`](../../modules/core/src/process/run-cache.js) (the run cache),
[`core/src/layers/cache/scratch.js`](../../modules/core/src/layers/cache/scratch.js) (scratch),
[`core/src/layers/cpu/internal/translation-store.js`](../../modules/core/src/layers/cpu/internal/translation-store.js) (translations), [`core/src/storage.js`](../../modules/core/src/storage.js)
(sessions), [`core/src/system/opfs-file.js`](../../modules/core/src/system/opfs-file.js) (how every one of them writes).
