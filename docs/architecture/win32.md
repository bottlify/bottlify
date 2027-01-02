# Win32 in JavaScript: how a DLL comes about

Each system library is a set of tables in JS. For every function they record which handler runs it,
how many bytes of arguments to take off the stack, and its calling convention (stdcall unless
stated). For example, `AddAtomA: { argBytes: 4, handler: ([p]) => add(p) }` in
[`core/src/layers/win32/kernel32/atoms.js`](../../modules/core/src/layers/win32/kernel32/atoms.js).

The loader makes real PE32 images of `kernel32.dll`, `d3d9.dll` and the rest from these tables
(PE32+, AMD64, in a 64-bit process). Each has a place of its own before it is made: its span in
the modules' window, its part of the engine's span for the code and data its routines take
(`engineCode` in [`app.js`](../../modules/core/src/app.js)), and its slots of the stub table
([`library-layout.js`](../../modules/core/src/process/library-layout.js), sized by `library-sizes.js`,
which the build writes from making every library on every Windows version). So a library, its
routines and its stubs lie at the same addresses in every process, whatever else it loads and in
which order, and a translation made in one is taken in another (A281). A library that needs more
than its place is an error naming it.

At the start only the spans are held. A library is made, and its bytes written, when something
first loads it or is first handed one of its addresses
([`process/system-modules.js`](../../modules/core/src/process/system-modules.js), decision A280),
and its code is loaded then too: [`library-code.js`](../../modules/core/src/layers/win32/library-code.js)
names the modules each is written in, the libraries its functions call at once (`needs`, held to
the code by `tools/checks/check-library-needs.mjs`), its import numbers and the COM classes it
serves. Whoever may wait brings them (`bring` in
[`module-table.js`](../../modules/core/src/process/module-table.js)): the start, for every library the
program and its own DLLs import, the delay-loaded ones too; `LoadLibrary`, whose thread waits as it
does for a file; and `CoCreateInstance`, for the server of a class nobody registered yet. The x86
or x86-64 a library's routines are compiled to comes in the same wait. In the built package a
library is several files; the build lists them all, and an import asks for them at once
([`ahead.js`](../../modules/core/src/ahead.js)), one wait for the network rather than
one after another. A class this machine's Windows does not have (`since`) is not asked for.
Whatever cannot wait finds
the code there, or an error that names the library; code that does not come fails the load with
ERROR_MOD_NOT_FOUND and is said as a loss. Six libraries are always here: kernel32, ntdll, msvcrt,
advapi32, user32 and gdi32 - every process loads the first two, and each of the six calls the
others in the middle of a call.
To the program they are ordinary DLLs, with headers, an export table and code. So the address
`GetProcAddress` returns is the one the import was bound to.

One table can be two libraries. comctl32 is system32's 5.82 to a program without Common Controls 6
in its manifest and version 6 to one with it, as on Windows: the same controls, two modules
(`commonControlsFaces` in [`comctl32/functions.js`](../../modules/core/src/layers/win32/comctl32/functions.js)).
The loader binds the second where the activation context puts the name in the engine's assembly
(`faceFor` in [`app.js`](../../modules/core/src/app.js)), for an import, `LoadLibrary` and
`GetModuleHandle` alike, and user32 makes a window by the class name the context redirects:
version 6's Button, reported as `Button` (`roadmap/decisions.md` A257).
Its code comes when a process loads it, as any library's; user32 knows its window classes by name
from the start ([`comctl32/classes.js`](../../modules/core/src/layers/win32/comctl32/classes.js)), and
a window of one made without it brings the code with its first message.

| Where | What lives there |
| --- | --- |
| Engine thread (a child's own thread with `concurrency` above 1) | The function tables, image building, the bridge and the handlers |
| Program memory | The DLL images; the stub table from `0x100000` (16,384 slots of 16 bytes); COM objects and their method tables |

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 46, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TB
  subgraph E1["Engine thread · when a process starts"]
    TBL["Function tables in JS<br/>win32/dll/*.js: name → argBytes, handler"]
    SYN["Image synthesis<br/>loader/internal/synth.js"]
  end
  subgraph IMG["A system DLL in program memory, a real PE32"]
    H1["MZ and PE headers"]
    H2["Export table: names, ordinals, addresses"]
    H3["A 16-byte slot per function: mov edi, edi, JMP to the stub, int3"]
    H4[".data, msvcrt's: _iob, __pioinfo, _environ"]
    H5["Functions written as x86 machine code"]
  end
  subgraph STB["Stub table, 0x100000"]
    TH["mov dx, 0xB077 · mov eax, id<br/>out dx, eax · ret N"]
  end
  BR["Bridge → JS handler"]
  IAT["The program's IAT, GetProcAddress"]
  TBL --> SYN --> H1
  H1 ~~~ H2 ~~~ H3 ~~~ H4 ~~~ H5
  IAT -->|"addresses from the exports"| H2
  H3 --> TH --> BR
```

A stub is 16 bytes, one per function:

```
66 BA 77 B0      mov dx, 0xB077     ; the trap port
B8 xx xx xx xx   mov eax, id        ; the function's number in the bridge
EF               out dx, eax        ; cork calls the bridge
C2 nn nn         ret N              ; C3 for cdecl
CC ...           int3 up to 16 bytes
```

ntdll's system calls (`Nt*`, `Zw*`) are not slots: each export is its stub's own bytes. On Windows
a system call is a few position-independent instructions, and a program may copy one elsewhere and
call the copy; a slot's relative JMP, copied, lands nowhere, while a stub carries its id and runs
wherever it is (`trapExport` in [`process/system-modules.js`](../../modules/core/src/process/system-modules.js), `stubAt` in `cpu/internal/thunks.js`).

How many bytes `ret N` takes off, the bridge decides from the calling convention: stdcall takes all
of `argBytes`, cdecl none, and thiscall and fastcall leave out the arguments passed in registers.

A handler is written once, in the 32-bit layout, and a 64-bit program's call is read back into it.
There every argument is one slot (RCX, RDX, R8, R9, then the stack), so an argument wider than a
dword says so in its table entry, by the dword it starts at: `quadwords` for an eight-byte integer or
a POINT by value (two dwords here, one slot there), `floats` for a float or a double (an XMM
register among the first four), `structs` for a structure wider than eight bytes by value, a GUID or
a VARIANT (a pointer to the caller's copy there, read where it lies, past 4 GiB too). One decode reads a 64-bit call by these kinds, a slot at a time, for the dispatcher and for every test that calls a handler as a 64-bit caller ([`bridge/internal/arguments.js`](../../modules/core/src/layers/bridge/internal/arguments.js)); its gate holds it to the decode it replaced on seeded registers and stacks; [arguments and answers](arguments.md) is the whole of it, the answer's kinds too. `IStream::Seek` is
`{ name: 'Seek', sig: 'HRESULT Seek(LARGE_INTEGER move, DWORD origin, ULARGE_INTEGER *pos)', ... }`,
counting `this` as 0: the signature is the declaration, and the bridge reads `argBytes: 20` and
`quadwords: [1]` from it (`shapeOf`, [arguments and answers](arguments.md)). `npm run
check:boundaries` runs `tools/checks/check-wide-arguments.mjs`, which holds the fields a spec
still names beside its `sig`, and the comments that are left, to the signature.

A dword argument reaches the handler as its slot's low half; an address reaches it whole. The
dwords that carry one are the function's `addresses` (`CreateThread` names `addresses: [2, 3]`
beside its `sig`), which the bridge joins to their high half when a 64-bit program keeps the
address past 4 GiB. A spec that does not name them gets them from its own signature (a `P`, `LP`
or `REF` typedef, a `*`, a `va_list`: `declarationOf`), read when the function is registered - a
C++ member's `this` among them. No table by name stands between: each spec says its own, so one
name in two libraries is two declarations. So a handler keeps an address with `wholeAddress`, never `>>> 0`,
and memory takes it whole. An answer typed an address is written into RAX whole as well, past
4 GiB too. The same check holds each declared dword to an address of the signature, and fails a
handler that cuts one back to a dword: under its signature (`checkTableCuts`), and by its
own source in every win32 library as built, a helper's spec too (`check-wide-addresses.mjs`'s
`cutHandlers`). An undeclared argument whose high half names an address past 4 GiB is watched
while its handler runs: a high half the handler never read (`pointerArg` reads it) is a loss,
said once a function - its bytes would be read or written 4 GiB below.

When the machine has no memory for a call, the program gets Windows' own answer and the run goes
on. The bridge takes it from the type its `sig` returns (`noRoomFor` in `system/signature.js`):
E_OUTOFMEMORY for an HRESULT, STATUS_NO_MEMORY for an NTSTATUS, 0 with the last error
ERROR_NOT_ENOUGH_MEMORY for a BOOL or a pointer. Where the type does not tell - WaitForSingleObject's
DWORD, whose 0 is success - the entry says it by `noRoom`. A function that tells neither way answers 0
and is a loss in the journal; `check-no-room.mjs` keeps their number from growing. Each function is
said once and counted in the report (`refusedRoom`). A handler takes its memory before it changes
anything: the bridge undoes nothing.

The memory layer's `readInto` fills the requested span of a caller's buffer and returns the
number of bytes read. After disposal it clears just that span and returns zero. A counted
ANSI read then returns an empty string, while a live read keeps any embedded NULs.

Every layer reads and writes guest memory through one port, the memory layer's `port(pointerSize)`
([`system/port.js`](../../modules/core/src/system/port.js)), made once per width over its checked
accessors: `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32`, `f64` and `ptr` read a
value where it lies, `f32s` a fixed count of floats into an array the caller keeps for them (a
matrix, a shader's constants: their span checked once) and `i32s` as many dwords, signed (a ring
record's words, none made a heap number on the way), `set8` to `setPtr` and `set32s` write
one (a quadword in one store, so one that faults on its second half writes nothing of its
first), `setWords` up to four dwords in a row (a RECT, a POINT), which the memory looks at once, in
Rust, as it does at any dword ([`word-stores.js`](../../modules/core/src/layers/cpu/internal/word-stores.js)):
what is out of the ordinary there goes the long way, `snapshot` copies a block into a
buffer it is given (at an offset in it, no view made on the way) or one it makes, `view` is the block in place until anything else runs,
`setBytes`, `fill` and `copy` (as memmove) write one, and `load32` and `compareExchange32` are
the memory's ordered read and indivisible swap of a dword, against the guest's threads on other
executors (a device's lock, a ring record's length). An address not there, or not for this, is
the memory layer's `GUEST_ACCESS` fault, at the first such byte: an access across regions side by
side that permit it is one access, as on Windows, and a write that runs on into code is told to
the translator; an unaligned access answers as its bytes do, as x86
does; `ptr` and `setPtr` are as wide as the process's pointers, and an address past 4 GiB is
reached. The gate is [`memory/port.itest.js`](../../modules/core/src/layers/memory/port.itest.js):
seeded accesses of every kind through the port and through a plain model of memory, answers,
faults, bytes and the write path told compared. A port made over another one `observed`
(`observed(port, { read, writing, wrote })`) is told each access by address and length, a write
before and after it is made: a graphics recording sends the played side what its device read
and wrote that way, taking the bytes itself only where it needs them; the gate runs half its
seeds through such a port. A handler has it as `host.guest`
([`common/guest.js`](../../modules/core/src/layers/win32/common/guest.js)), with the process's
text beside it, which the win32 layer builds once per process and hands to each library, and to
the sound and input layers through its api. Its text is `guest.A`, the
process's ANSI page, and `guest.W`, UTF-16, the same calls on both
([`common/text.js`](../../modules/core/src/layers/win32/common/text.js)): `read` a string to its
terminator or a limit (cut there, a fault only where memory ends; `optional`, null for NULL), `counted` one of a count whole,
`write` one cut to its room, terminated or, for a call that counts its output, not, and `length`,
`fit`, `encode` and `decode` for a text not in memory yet. Every count is in the text's own units,
bytes or words. A function with an A and a W form is given one of the two
([a pair's declaration](arguments.md#a-pairs-declaration)). `text`, `setText`, `cstr`, `wstr`,
`writeAnsi` and `writeWide` are the same two under the names of callers not yet given a width of
their own, their read limits in bytes. `guid` and `setGuid` read and write a
GUID in its canonical form. A write whose length is
the program's is never made on the host first: `fill` is the memory layer's own, and `setMade`
(`writeMade` for a library handed only a write, `writeZeros` for zeros) makes a pattern or random
bytes a 64 KiB chunk at a time as it writes them, so a length the destination does not have
faults where it ends, as Windows' loop does, rather than allocating gigabytes first
(`tools/checks/check-guest-pointers.mjs` fails a call that grows the host's memory by more than
64 MiB). A layer makes no accessor of
its own and copies no read again: `tools/checks/check-guest-access.mjs` (`npm run
check:boundaries`) fails a new one in any layer but memory; its baseline is empty, so
every definition is a failure. A routine that runs in the guest answers through the same view when it is asked as
a handler ([`msvcrt/guest-code.js`](../../modules/core/src/layers/win32/msvcrt/guest-code.js)
`guestEntry`), so the C runtime's libraries are handed the view and nothing else; a structure
they lay out in guest memory, `__pioinfo`'s entries among them, is declared once with
[`system/layout.js`](../../modules/core/src/system/layout.js)'s `struct` and laid out at the
process's width, its fields read and written through the port (or `bufferPort`'s, the same calls
over a host buffer, for a structure put together before it is written whole).

The port is the border of what is called memory access, and no more: how a value is read or
written where a pointer says, at what width and sign, with what check and fault, and what a write
tells the observer. What argument is at which slot, how a call's arguments are decoded (a 64-bit
value split in two stack slots, a pointer whose high half is dropped, an output pointer that may
be NULL) and what a function's signature says belongs to the signature work (the W cards), which
decodes the arguments and then reads memory through this port. A handler never reads a stack
slot or builds a reader of its own to do the port's work, and the port never knows what a
function's arguments mean.

## One call, from the program to JS and back

```mermaid
%%{init: {"theme": "base", "sequence": {"mirrorActors": false, "messageMargin": 24, "noteMargin": 8}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "actorBkg": "#FFFFFF", "actorBorder": "#2F3A40", "actorTextColor": "#1B2328", "actorLineColor": "#9AA6AC", "signalColor": "#5C6970", "signalTextColor": "#1B2328", "noteBkgColor": "#F3F5F6", "noteBorderColor": "#9AA6AC", "noteTextColor": "#1B2328", "labelBoxBkgColor": "#F3F5F6", "labelBoxBorderColor": "#9AA6AC", "labelTextColor": "#1B2328", "loopTextColor": "#1B2328"}}}%%
sequenceDiagram
  participant X as Program code
  participant K as kernel32 in memory
  participant Z as Stub
  participant C as cork
  participant B as Bridge
  participant H as JS handler
  X->>K: call [IAT]: ReadFile, 5 arguments
  K->>Z: JMP rel32
  Z->>C: out dx, eax
  C->>B: bridge call from the region, registers in the state block
  B->>H: ECX and EDX by convention, arguments from the stack
  alt the answer is ready
    H-->>B: result
    B-->>Z: EAX = result
    Z-->>X: ret 20
  else waiting for a file block, an event, the GPU
    H-->>B: Promise
    Note over B: the program thread parks in the scheduler,<br/>the other threads carry on
    B-->>X: when ready, the thread resumes at the return address, EAX = result
  end
```

- **COM objects** (Direct3D, DirectSound, DirectInput) live in the program's memory too. The
  object's first word points at its method table, and each method there is a stub like any
  other, except those that run in the guest: IUnknown's `AddRef` and `Release` for an object
  whose count lives in guest memory, and the Direct3D 8 and 9 methods a program calls most
  (section 7). A count's crossings of zero are the host's, but for an object whose first
  reference is one on its owner (a device's back buffer, depth surface, swap chain): the
  guest moves the owner's count with it, unless that is the owner's last reference. Methods are stdcall, with the interface pointer as the first argument on the
  stack. An object whose documented layout goes on past that first word (Media Foundation's
  `MFASYNCRESULT`, whose status and callback a program reads and writes itself) is given the
  bytes it needs after it, zeroed, and keeps its fields there.
  A library whose objects count their own references (Direct3D, DirectDraw, DirectSound,
  DirectInput) hands them to the bridge through one adapter,
  [`bridge/com-seam.js`](../../modules/core/src/layers/bridge/com-seam.js): one identity per
  object, one method table per interface description, QueryInterface's answer and the way
  back from a pointer to its object are written there once, and the library gives only how its
  objects count.
  An input device's GetDeviceData is answered in the guest while nothing waits in its buffer
  (`dinput/inguest.js`), as a game reads its keyboard and mouse several times a frame: the host
  keeps a word for the device in the program's memory (`dinput/device-rows.js`), which goes to 0
  before anything is told of an input, and as the device is let go of or another window is
  activated. A count that is not on the caller's own stack is the host's.
  A class that may be aggregated (DirectShow's graphs, filters and clocks) is made inside the program's
  controlling unknown when CoCreateInstance is given one: the program gets the object's own
  IUnknown, which counts the object alone, and every other interface it hands out answers
  QueryInterface, AddRef and Release through the controlling unknown, as COM's aggregation
  rules have it. Any other class answers CLASS_E_NOAGGREGATION.
  quartz's own filters (File Source, the WAVE Parser, the AVI Splitter, the AVI Decompressor
  over msvfw32, the ACM Wrapper over msacm32, the Color Space Converter, the renderers) are one base, `quartz/filter.js`: pins, media type
  negotiation, allocators. If `IEnumPins::Skip` asks for more pins than remain, it returns
  `S_FALSE` and leaves the cursor in place for a retry.
  IEnumFilters holds the graph and returns referenced filters, newest first.
  Both graph classes delegate their public interfaces to the controlling unknown
  when aggregated. The enumerator retains the inner graph until its own release.
  After the graph changes, Next and Skip give VFW_E_ENUM_OUT_OF_SYNC until
  Reset. A clone shares the graph but has its own cursor.
  AddFilter uses the supplied name or the filter's own name. The graph assigns
  a numeric suffix to resolve duplicates and a number to an unnamed filter.
  FindFilterByName reads the live names and returns one filter reference.
  The graph holds its site until replacement, clearing or final release.
  GetSite queries that object or returns E_NOINTERFACE if it has no site.
  ConnectDirect calls the output pin once. Connect also tries free pins on
  transforms already in the graph, newest first. It preserves the direct
  result on success. A leading tilde in a pin name excludes it from automatic
  selection. If a route fails, the graph disconnects both ends of each link
  it made on that route. After exhausting joined filters, it gives each
  offered type to the mapper and tries registered transforms by merit.
  Failed candidates leave the graph before the next attempt.
  The graph follows connected pins to pause, run and stop downstream filters
  first. A producer can send a segment and samples before Pause returns.
  Stopping a running graph pauses all its filters before stopping any of
  them. A failed pause cannot prevent Stop. Repeating Stop does nothing.
  GetState writes the requested graph state and checks each filter's state.
  A filter still paused on the way to Run or Stop means the transition is
  pending. A source that cannot cue takes precedence over that status.
  A conflicting final state fails the query.
  If there is no memory for that ordering, Pause and Run fail. Stop still
  reaches every filter in list order, including during rollback and release.
  Both passes of Run stay on the calling thread. Before pausing its filters
  the graph selects a connected filter's reference clock or the system clock.
  The system clock refreshes guest time on each read because timeGetTime
  can cross a millisecond before the next scheduler turn.
  An explicit SetSyncSource(NULL) disables that choice until SetDefaultSyncSource.
  The graph and each filter hold their own references. Run gives every filter
  the same 64-bit start time, 50 ms ahead of the selected clock on first run.
  Pause freezes stream time, so resuming advances the start by the pause duration.
  IMediaFilter::Run can supply its own nonzero origin instead.
  A graph without a clock passes zero.
  For graphs assembled by the program, IMediaSeeking asks the filters for
  duration and stop position separately. Each is the latest time reported
  by any stream. If none can answer, the graph returns E_NOTIMPL.
  IMediaPosition expresses the same limits in seconds.
  The graph advertises the seeking capabilities shared by all responding
  streams. CheckCapabilities leaves the supported part of the request in
  the caller's mask and returns S_FALSE for a partial match.
  The current position follows the graph clock from the start passed to Run.
  It stays at zero during the startup lead and freezes on Pause. After
  completion it reports the stream's stop position. SetPositions pauses
  running filters for a seek and resumes them afterward. Each filter gets
  two writable times. Only requested return times go back to the caller.
  An accepted seek starts a new segment. Stop resets elapsed time to that
  segment's start.
  A film the graph itself shows goes back to its start only: its file is opened
  again, and a running one plays on. Any other place answers E_NOTIMPL.
  The graph waits for all renderers before reporting EC_COMPLETE, even
  when the first renderer finishes before Run returns.
  IAMFilterMiscFlags takes precedence over a filter's pin layout. A program
  that cancels default handling receives each completion with its original
  result and renderer pointer until it restores default handling.
  An audio renderer calls the sample on the thread that entered Receive
  or ReceiveMultiple, even after waiting for Run or an earlier sample.
  The AVI Splitter uses the stream header's sample size. Its buffer hint affects
  allocation only. For 32-bit RGB it offers ARGB32 first, then RGB32.
  AVI and WAVE pins share seek limits in media time. Each pin converts at its own
  rate. A video pin can use frame numbers. A seek past the end keeps the requested
  positions and delivers no packets. Neither parser provides a preroll interval.
  IPersistPropertyBag on the DirectSound renderer reads DSGuid. The default
  playback and voice aliases and the installed device use the same output.
  A capture endpoint cannot be selected for playback.
  The graph and audio renderers expose IBasicAudio. Volume spans -10000 to 0 and
  balance spans -10000 to 10000 in hundredths of a decibel. Positive balance
  attenuates the left channel. The graph adjusts decoded PCM in place. The
  DirectSound and waveOut renderers propose audio with an unspecified subtype.
  A WAVEFORMATEX can supply the encoding. They feed PCM or float samples into the
  mixer's ring and apply the levels on its track. They narrow 64-bit floats to
  the mixer's 32-bit precision in that ring. A flush discards queued sound.
  If the browser suspends the device, Receive waits for ring space until playback
  resumes, the stream stops or flushes, or the device goes away. A missing output
  gives VFW_E_NO_AUDIO_HARDWARE.
  An audio sample marked as preroll satisfies a pending pause. It returns
  without waiting for Run and never reaches the output. Flushing a held frame
  leaves the paused renderer waiting for another. A completed preroll survives
  the flush. Run reports S_FALSE if its initial pause is pending.
  The video renderer commits its input pool on leaving Stop and
  decommits it on return. A new Pause needs a fresh presentation
  sample or the end of the stream. Run keeps a pending transition
  until that sample arrives. Stopped or flushing video rejects
  Receive with E_FAIL, and video after EndOfStream with E_UNEXPECTED.
  Empty video samples leave the last picture in place. A nonempty
  sample shorter than the negotiated picture counts as one dropped
  frame. Both return S_OK so the source can deliver the next picture.
  EndOfStream closes the renderer to new samples until a stop or flush. An
  unconnected renderer reports completion each time the graph enters Run.
  With a reference clock, a renderer waits for the final sample's stop
  time before raising EC_COMPLETE. Pause suspends that deadline. Stop
  and flush discard it. GetEvent and WaitForCompletion take the next
  queued event or wait up to the caller's timeout, with zero for a poll
  and INFINITE for no deadline.
  IMediaEvent and IMediaEventEx share one pointer and the IMediaEvent dispatch
  type. Event handles and parameters follow the process width. The event code
  stays 32 bits. IBasicAudio and IBasicVideo also publish dispatch
  types through oleaut32. Name lookup and Invoke use the same description as the returned
  ITypeInfo, which holds a reference to its containing library until Release.
  The video renderer draws each sample on its window by GDI's StretchDIBits (`quartz/painting.js`),
  at the time the sample says by the graph's clock; one whose time has gone by is passed over, but
  for one every 200 ms. A paused film's window redraws the sample the renderer holds. YV12, I420,
  NV12, YUY2 and UYVY are made RGB in Rust (`quartz/yuv-rust`) by BT.601.
  The graph and the video renderer share IBasicVideo and IBasicVideo2.
  The renderer reads size, frame time and bit rates from the connected
  VIDEOINFOHEADER. The bitmap depth determines the stride even if the
  subtype disagrees. I420 frames include both chroma planes.
  Until connection, the renderer returns VFW_E_NOT_CONNECTED for stream
  properties. An indexed DIB yields PALETTEENTRY colors in caller memory.
  A default destination follows the client area on resize. An explicit
  destination keeps its dimensions even if it originally filled that area.
  GetCurrentImage can report the DIB size before Pause.
  It writes the header and pixels directly to the caller's buffer only
  while Receive holds a paused frame. Run, Stop and flushing release it.
  The video input pin exposes the renderer's USER32 window through IOverlay.
  Closing it hides the window, releases a paused Receive and sends EC_USERABORT.
  Stop clears the abort. The renderer destroys the window on its last release.
  GetVideoPosition uses the same rectangles as IBasicVideo. The software renderer
  has no hardware overlay key, palette, clip list or change notifications.
  For the built-in player the graph retains its own caption, cursor
  flag, border colour and background palette setting. It accepts and
  reports requests that need a separate video window, including focus
  changes and forwarded owner messages.
  IVideoWindow uses the renderer's window for placement, visibility and
  captions. A renderer needs a connected input before it can control the
  window. AutoShow shows it on entering Pause or Run. The graph's built-in clip
  uses the same placement rules, with no separate caption window.
  The Color Space Converter can infer an omitted bit depth from an RGB subtype.
  It offers ARGB32, RGB32, RGB24, masked RGB565 and RGB555, then indexed RGB8.
  It reads the palette in place. Its own RGB8 table combines ten system colors
  with a six-level color cube. A matching output palette uses the cube formula.
  For other palettes the connection indexes candidates by RGB region in guest memory.
  Each pixel still selects the nearest color, breaking ties in palette order.
  The converter's input allocator reserves a downstream
  sample when it hands out an input buffer. It checks the format again on delivery
  and releases an unused reservation on the input sample's last Release. A paired
  input reports whether its downstream receiver can block. An input or output sample
  can change its pin's format. The pin keeps the type returned by GetMediaType until
  another type replaces it or the connection closes. A rejected type is freed at once.
  The AVI Decompressor checks the input subtype against the bitmap header. Its output pin
  proposes CLJR, UYVY, YUY2 and RGB formats before the codec's current choice. The codec
  decides which proposals it accepts. An output pin tries the receiver's preferred types
  first. The AVI allocator uses the negotiated sample size for fixed-size samples only.
  For a crop or a scale, the decompressor passes source and target rectangles through
  the extended codec calls. Preroll updates the decoder without displaying a frame.
  If the codec refuses to start a new output format, the filter restarts the
  previous format before decoding again. It reports a damaged frame as a loss,
  keeps the stream running and waits for a key frame as after any other gap.
  Allocation errors and downstream failures still reach the source.
  During ReceiveConnection the output pin reports its proposed peer and type.
  Any successful HRESULT from the receiving pin accepts the proposal. A refusal
  releases the peer and clears the proposal before the next attempt, even if
  the receiver ran out of memory. A failure to allocate the proposal locally
  stops negotiation.
  A type is partial if the major type or format type is GUID_NULL. A null subtype
  alone leaves the type complete. File Source accepts a parser's concrete subtype
  even if it differs from the one inferred from the file. An aligned read starting
  at or beyond EOF sets the actual length to zero. An asynchronous request for
  bytes there fails with ERROR_HANDLE_EOF and leaves no completion to collect.
  A request that crosses EOF completes with the remaining bytes and their count.
  When a decoder cannot open a film, AddSourceFilter loads File Source and joins
  it to the graph so the caller can connect a parser to its byte stream.
  A pin that exhausts the choices for a partial type
  returns `VFW_E_NO_ACCEPTABLE_TYPES`. A rejected complete type gives `VFW_E_TYPE_NOT_ACCEPTED`.
  A filter commits its output allocators before streaming. If one fails, the filter
  returns its error, decommits the previous outputs and stays stopped. If Pause or Run
  fails, the graph stops its filters and returns the first failure.
  Allocator calls stay on the thread that requested the state change, even when
  Stop has to wait for a delivery on the streaming thread. Disconnecting an
  output decommits its allocator before dropping the reference.
  Each filter is registered as DllRegisterServer registers it, its moniker's
  property bag answering the FilterData a program reads (`devenum.js`); the devices devenum
  lists itself (the audio renderers, each installed video compressor) are `@device:cm:` monikers
  whose bags answer what their keys hold (`registrations.js`). A filter pushes its
  samples downstream from the graph's streaming thread - the same guest thread that feeds a
  renderer the program wrote - so a call into a peer never runs on the thread that started it.
- **Callbacks:** a window procedure, a COM callback, `DllMain`. The bridge stops the thread, builds a
  frame on the program's stack and runs the program's code until it returns into a sentinel trap.
  A 64-bit routine is handed an address past 4 GiB whole, and answers RAX whole: the call's
  promise carries its high half (`high`), which a 64-bit exception dispatch reads where a catch
  block answers where its function goes on.
  Where Windows calls the program inside an `__except` of its own (`DllMain` in the loader, a COM
  method a stub runs for another process, a `TIMERPROC` in `DispatchMessage`), the host puts a
  frame of its own on the chain just above the callback (`kernel32/dllentry.js`): an exception the
  routine leaves unwinds to it and ends the call with a fixed answer instead of reaching the
  caller's handlers. A host call that calls the program back many times in a row (a D3DX effect's pass setting each
  state through the program's own state manager) is written as steps (`bridge.drive`): a generator
  that yields each guest call. The bridge sends the thread into each routine in the slice the call
  came in and takes its answer at the sentinel there, with no park and no turn of the run loop
  between them. Through promises every guest call of a pass was a turn of the run loop of its own,
  and a frame of effect passes spent more time in turns than in the program. The steps are on by
  default (`driveGuestCalls`); off, the same calls run through promises, and
  `effect-steps.itest.js` holds the two to the same results. The bridge's `driveMs` and
  `driveCallMs` split the steps' time between the steps and the guest.
- **A call whose last act is a routine of the program's goes on in it** (`bridge.goOn`):
  `SendMessage`, `DispatchMessage` and `CallWindowProc` of a window of the caller's own thread
  whose procedure is the program's. The thread is sent into the procedure in the same slice, the
  host keeps nothing, and the procedure returns to the program. A 32-bit one returns by a few
  instructions that give back the caller's registers and stack, as Windows does whatever the
  procedure did to them. A window of another thread, a message whose text is converted and a
  procedure of the engine's go by the road that waits; `message-roads.itest.js` holds the two alike.
- **Some code runs in program memory directly.** Some exports and methods are x86 machine code
  the program runs itself, with no trap, at cork's speed; only what they cannot handle goes to the
  bridge. Some are written as x86: msvcrt's and kernel32's functions a program calls most, among
  them the interlocked calls, critical sections, slim reader/writer locks, one-time
  initialisation, SLists, the heap's small blocks (up to 4 KiB; the caches
  they come from are filled by [Rust](../../modules/core/src/layers/win32/kernel32/heap-rust/lib.rs)
  over the run's memory) and its freed blocks up to 1 MiB, which wait on a shelf of their heap for
  the next of their size ([long-blocks-guest.js](../../modules/core/src/layers/win32/kernel32/long-blocks-guest.js):
  eleven megabytes a heap at most, the arena's again after ten seconds untouched or once it has no
  other room), and events, mutexes and semaphores nobody waits on. An event has a word of its own in program memory:
  SetEvent and ResetEvent change it and a wait on it alone (WaitForSingleObject,
  WaitForMultipleObjects of one handle, and their Ex forms) takes a signalled one with
  `lock cmpxchg`, and a poll of one that is not
  signalled times out there, so a thread on another executor handing work to another, or polling
  for it, does not wait for the process's executor to answer. The host takes the word over (one
  flag) while a thread is queued on the event, since only the host wakes a waiter. A mutex nobody
  else wants is taken and given back in the guest the same way, on a word of the mutex's own,
  which the host takes over as soon as anyone waits, the mutex is abandoned or the host otherwise
  touches it. With several executors a wait looks at a mutex another thread holds some thousands
  of times before the host queues it: its owner may be running beside it, and a queued thread is
  given the mutex while off the processor. A semaphore's count is taken and given back so too.
  An alertable wait asks the host while any thread has a routine queued (QueueUserAPC), as it
  runs before the object is looked at. All of these run in 32-bit and
  64-bit processes alike. Sleep(0) answers in the guest while no thread waits to run, read from a count the scheduler
  keeps. user32 has words of its own there (`win32.userWords` says which calls they answer, all
  below by default). GetCursorPos reads the cursor from a word the host writes at each move, into a POINT on the
  calling thread's stack (any other pointer is the host's to answer), and ShowCursor
  changes its count there, and the host sees whether the cursor shows by it as its next turn begins, before
  the page goes on: a cursor hidden and shown again in between is told of to no one. GetForegroundWindow reads a word the run's thread keeps in every process's memory,
  written with the run's own as the foreground moves. GetWindowRect, GetClientRect, ClientToScreen,
  ScreenToClient, GetFocus and GetActiveWindow are the host's the first time and the guest's from then
  on, into the calling thread's stack, until any window of the program changes, comes or goes; where the
  desktop lies, or a window with a menu, is the host's always. Its arithmetic on rectangles (SetRect to
  UnionRect) is the guest's whole, and a pointer that faults the host's. PeekMessage that names no window answers there while the thread's word says the queue
  is empty: the host says so after a look that found nothing or took the last message, and takes it back at anything that may
  be found - a post, a sent message, a paint owed, a timer set, something drawn and not yet shown.
  While a timer is set the word holds till the moment it is due, which the guest tells by `rdtsc`
  ([`user-words.js`](../../modules/core/src/layers/win32/user32/user-words.js)). Others are written once in JavaScript, marked `@guestCode`, and compiled to i386 by the
  build ([`core/scripts/guest-code/`](../../modules/core/scripts/guest-code/)): the compiled bytes sit beside the source as `*.x86.js`. The
  JavaScript stays the host's handler and the reference a test holds the x86 to, and
  `return host()` hands a rare case to that handler. For a 64-bit process the same source is
  compiled to x86-64 too (`*.x64.js`): a parameter declared a pointer (`ptr`) is carried whole
  there, past 4 GiB as well, and the handler answers a 64-bit caller's RAX as the code does, by
  the type the source declares. The build also declares each module's functions (`*.calls.js`),
  what the engine imports; the bytes are loaded for the one width a process runs, before its layers
  are made ([`guest-code.js`](../../modules/core/src/system/guest-code.js)), and code asked for at
  a width not loaded is an error naming it. D3DX's vector, matrix and quaternion math and
  its effect setters, msvcrt's string, float and math functions and GLU are written so.
- **What a call into the host costs.** In a loop that does nothing else under a microsecond and a
  half ([`call-cost.mjs`](../../tools/bench/call-cost.mjs)). In a game several times more, as its own
  data has put the engine's code and tables out of the processor's cache by the next call: with
  16 MB stored into between two calls IsWindow took 7.0 us in the host and GetCursorPos 13.5, medians,
  against 0.5 and 0.9 in a loop (node 24.24, a 4-core VM at 2.1 GHz, 2027-01-01). So what counts there
  is how much a call touches. A thread on another executor waits for the engine's thread besides.
- **When a function is missing.** Each name has a stub of its own. If it is known how many bytes of
  arguments to take off (an `@N` decoration, a C++ name, a cdecl library, or a library the program
  brought), it simply returns 0. Otherwise the program stops with `unimplemented import`, and the
  error names the function needed and its caller. Of the engine's own libraries, the first call is
  a loss: an error in the journal with the library and the name, kept in the run's report.

## Which DLL the program gets

```mermaid
%%{init: {"theme": "base", "flowchart": {"curve": "step", "nodeSpacing": 30, "rankSpacing": 40, "padding": 10}, "themeVariables": {"fontFamily": "Inter, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "13px", "primaryColor": "#FFFFFF", "primaryBorderColor": "#2F3A40", "primaryTextColor": "#1B2328", "lineColor": "#5C6970", "clusterBkg": "#F3F5F6", "clusterBorder": "#9AA6AC", "edgeLabelBackground": "#FFFFFF"}}}%%
flowchart TD
  A["The program needs a DLL: an import or LoadLibrary"] --> B{"A KnownDLL, or a library<br/>an engine layer replaces?"}
  B -->|"yes"| OUR["Ours: a synthesised image"]
  B -->|"no"| C{"File found?<br/>.exe folder → system32 → C:\WINDOWS<br/>(only for a name with no table) → current folder"}
  C -->|"yes"| REAL["The real DLL: relocations, dependencies,<br/>imports, DllMain. cork runs its code"]
  C -->|"no"| D{"Does the engine<br/>have a table for it?"}
  D -->|"yes"| OUR
  D -->|"no"| X["Not loaded:<br/>LoadLibrary returns 0"]
```

- **Always ours:** the KnownDLLs (`kernel32`, `user32`, `msvcrt`, `ole32` and others), the
  runtimes the engine stands in for whoever's copy it is (`DSETUP.dll`, `MSVCR80.dll`,
  `Mp3dec.asi` for sound and `ijl15.dll` for media), and the C runtime's API sets
  (`api-ms-win-crt-*`), which are `ucrtbase.dll` under the names they are imported by.
- **The bottle's Visual C++ runtime before ours:** 2003's `MSVCR71.dll` and `MSVCP71.dll`, 2008's
  `MSVCR90.dll` and `MSVCP90.dll`, 2013's `MSVCR120.dll` and `MSVCP120.dll`, and 2015 to 2022's
  `MSVCP140.dll`. Asked once as a
  process starts (`runtimesOf`, decision A330): where the bottle has the C runtime's file (the
  `.exe` folder, `system32` - `SysWOW64` for a 32-bit program on a 64-bit Windows - the current
  folder, PATH), both names are files, for the program's imports and a library loaded later
  alike, and one that is not there is missing; where it has none, ours answer. A C++ library's
  file alone stands over our C runtime, `MSVCP80.dll`'s too, but for `MSVCP120.dll`'s, which asks
  for more than ours has and is passed over. An assembly the program's manifest names is looked
  in first.
- **Ours when the bottle has no copy:** the runtimes above (the registry names no
  redistributable, so a setup still puts its own) and
  the libraries Windows ships that a setup never installs, among them `OLEDLG.dll`, which every MFC
  program imports: its dialogs are not shown and answer Cancel, each said as a loss; and Visual
  C++ 6's `MSVCP60.dll`, whose `std::string` and `std::wstring` keep that compiler's layout and
  share their text by count, as its headers inline; a position past the end or a string too long
  throws out_of_range or length_error into the program, as the library does. Its iostreams
  (stringstreams, fstreams over the C runtime's FILE, `cin`/`cout`/`cerr`/`clog` laid out
  whole as static objects) are in that compiler's layout too, a stream reaching its virtual
  `basic_ios` through its vbtable; a locale says the decimal point Windows' locale data gives.
  A stream buffer or manipulator of the program's own class, whose virtual functions are its
  code, is not run from the library: the call reads as end of stream, said once as a loss.
  It is the 32-bit library alone - its names, layouts and throw data are 32-bit x86's - so a
  64-bit process finds it with no exports, its imports of it missing; MSVCP71, 80 and 90 give
  a 64-bit process their members under its compiler's names, in its layout. The old iostream
  library, `MSVCIRT.dll`, is the same: 32-bit names and layouts, nothing for a 64-bit process.
- **2013's two are not whole:** `MSVCP120.dll` throws the headers' exceptions, names error codes,
  makes a locale's id and has, at both widths and over kernel32's own, the threads of the headers
  (`std::thread`, mutexes, condition variables, `call_once` and their clock,
  `msvcrt/cxx-threads.js`), the files of `<filesystem>` and of a stream's opening
  (`msvcrt/cxx-files.js`), the exponentials of `<complex>` (`msvcrt/cxx-math.js`) and
  `std::random_device`; its streams and locales, and the Concurrency classes of both, are missing
  exports.
- **Nor is 2015's `MSVCP140.dll`** (`msvcrt/msvcp140.js`): the same exceptions, `system_category`
  and `regex_error` beside them, threads whose mutexes and condition variables lie in the program's
  own objects, `call_once` over InitOnceExecuteOnce, the opening of a stream's file and
  `std::random_device`. Streams, locales, `exception_ptr`, futures and `<experimental/filesystem>`
  are missing exports, as `MSVCP140_1.dll`, `_2`, `_ATOMIC_WAIT` and `CONCRT140.dll` are missing
  libraries.
- **The C runtimes share msvcrt's functions** and differ where Windows' do: an argument a function
  of `MSVCR80.dll` or `ucrtbase.dll` refuses calls that runtime's invalid-parameter handler, or
  with none set ends the process with 0xC0000417 and an error naming the call; msvcrt.dll answers
  EINVAL alone (decisions.md A255, `msvcrt/invalid-parameter.js`). In a 64-bit process
  `time_t` is an `__int64`: `time`, `localtime`, `gmtime`, `mktime`, `_mkgmtime`, `ctime`,
  `_wctime`, `difftime` and `_ftime` are the 64-bit forms there, as a 64-bit msvcrt.dll exports
  them, and `_tzname` and `__lc_time_data` hold pointers of the process's width.
- **Where `LoadLibrary` looks:** the `.exe` folder, then `C:\WINDOWS\system32\`, `C:\WINDOWS\` and
  the current folder. A relative name with a folder in it (`plugins\x.dll`) is looked for under
  each of those in turn; a full path, one from a drive's current folder (`C:x.dll`) or one that
  starts with `.\` or `..\` names one file. `LoadLibraryEx`'s `LOAD_LIBRARY_SEARCH_*` flags (or
  the default `SetDefaultDllDirectories` set) replace the whole search with their folders - the
  library's own for its imports, the `.exe` folder, those `AddDllDirectory` named (the last added
  first) and `SetDllDirectory`'s, `system32` - for the library and its imports alike; the engine's own libraries count as
  `system32`'s. `LdrGetDllPath` answers that list. Static imports are looked up the same way, without the current folder. For
  a name the engine has a table for, the system directories are skipped: a copy an installer put
  there would be a second library of the name in the process beside the engine's.
- **A file that is no image** (no optional header, a `SizeOfImage` of zero, a file alignment
  coarser than its section alignment, a section or relocation past the image's end) fails
  `LoadLibrary` and `NtCreateSection(SEC_IMAGE)` alike with `ERROR_BAD_EXE_FORMAT`
  (`loader/internal/image.js`); `NtCreateSection(SEC_IMAGE)` first tells the other kinds apart as
  Windows does - no MZ, an unreadable or unknown new header, a 16-bit NE file, a PE32+ image on a
  32-bit Windows (`kernel32/mapping.js` `imageRefusal`) - and answers `SectionImageInformation`
  from the headers. An image is mapped in whole pages, one aligned below a page flat
  (the file as it lies), and an optional header cut short has no data directory past its end.
  A library with no relocation directory goes to its own base; where that is taken it is
  refused if its relocations are marked stripped (`IMAGE_FILE_RELOCS_STRIPPED`), and otherwise
  moved as it lies, nothing fixed up, as Windows' loader moves one (`app.js` `placeLibrary`).
  Once mapped and bound, an image's copy-on-write pages are watched by the engine's page marks:
  the first write to one makes it the process's own, `PAGE_READWRITE`, as `VirtualQuery` then
  answers on Windows (`win32.imageMapped`, decisions.md A248; 32-bit).
  A `DllMain` (or TLS callback) that raises on `DLL_PROCESS_ATTACH` is ended by the loader's
  own frame, and one that answers FALSE is told `DLL_PROCESS_DETACH`: either way the library is
  unloaded and `LoadLibrary` fails with `ERROR_DLL_INIT_FAILED`. A library file is read sharing
  reading and deletion, as Windows' loader opens it: one held open for writing fails the load with
  `ERROR_SHARING_VIOLATION`. A name's trailing spaces are dropped (`"kernel32   "` is kernel32).
  `LdrLoadDll` with a search path ends at the first file it finds: a file no image section takes
  answers that section's refusal, a failed `DllMain` `STATUS_DLL_INIT_FAILED`. A load as data
  (`LOAD_LIBRARY_AS_DATAFILE`) is of a file: a path not there is `ERROR_FILE_NOT_FOUND` even when
  a module of its name is loaded (one of the engine's answers its path in `system32`), an empty
  file `ERROR_FILE_INVALID`, any other that is no image `ERROR_BAD_EXE_FORMAT`. One made
  `LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE` holds the file open against writers until its last
  `FreeLibrary`. `LdrRegisterDllNotification`'s callbacks hear of every library read off the
  volume after it is mapped and before its `DllMain`, and on unload after it.
- **`GetProcAddress(NULL, ...)`** looks in the program's own image; what it does not export is
  `ERROR_PROC_NOT_FOUND`.
- **An export forwarder** (`"LIB.Name"`, `"LIB.#7"`) is followed to the library it names by one
  resolver (`exportOf` in `app.js`) for `GetProcAddress`, `LdrGetProcedureAddress` and the import
  tables. `GetProcAddress` loads a target not yet loaded, the caller waiting; an import through a
  forwarder has its target planned before the library at the start (`planDependencies`) and loaded
  before a run-time library is bound. The forwarding library then holds its target, a reference
  given back when it is unloaded, so a `FreeLibrary` of the target by name leaves it loaded while
  the forwarder stands. A missing target is `ERROR_MOD_NOT_FOUND`, a name it lacks
  `ERROR_PROC_NOT_FOUND`; past 32 forwarders, or back to itself, `ERROR_BAD_EXE_FORMAT`.
- **A DLL already loaded** is handed back with its count raised. A bare name finds the first module
  of that name; a path finds only the module read from that file, so a second file of a loaded
  module's name is a module of its own (the .NET Framework loads a mixed assembly's native image
  so while the assembly is loaded).
- **A real DLL** is parsed and relocated by the loader, its dependencies are loaded first (one
  loaded at run time holds the libraries its import table names, and gives them back when it is
  unloaded, as Windows counts a dependency; the program's own imports stay for the run), its
  imports (delayed ones included) are bound, and its `DllMain` is called through the bridge as
  program code. Every image's TLS is supported, a library's loaded at run time too: a slot, a
  copy of its block in every thread (those already running when it is loaded included), and TLS
  callbacks for every reason its `DllMain` hears, before it. `FreeLibrary` gives the slot and the
  copies back. A module keeps no copy of its file for its resources or its TLS directory: both are
  read where it lies in guest memory, as Windows reads them, and a DLL's file and mapped image are
  let go once it is bound.
- **Shell.Application** (`shell32/automation.js`) reads the volume's folders, what is in them and
  where their shortcuts lead, saves a shortcut changed, and starts a program; Explorer's windows,
  verbs, services and a file's date and type are declared members that answer E_NOTIMPL, said.
- **DirectX's redistributables** (`d3dx9_*` and the rest) are not part of the engine: a game brings
  them, through its installer's DirectX setup, which puts them in `C:\WINDOWS\system32\`, or as DLLs
  beside its `.exe`. A copy beside the `.exe` is loaded as the real DLL; for every other the
  engine's table answers `d3dx9_*`, `d3dx10_*` and `d3dx11_42`/`_43`, the copy in `system32`
  included, whether the search, PATH, the current folder or a `LoadLibraryEx` flag names it. D3DX 10 and 11 are one library over two devices: the image loaders make their
  textures through the device's own creates, the compiles go to `D3DCompile`.
- **Where an engine library stands as a file:** in the system folder, as a file a setup or a
  program can find, read and replace (`withSystemLibraries`). The programs the engine runs in
  place of the system's (`msiexec`, `rundll32`, `regsvr32`, `reg`, `regedit`, `notepad`, `winver`)
  stand the same way
  where Windows keeps them: a setup checks that the Windows Installer service's `msiexec.exe` is
  there before it installs anything. On a 64-bit machine the system folder's are 64-bit and
  SysWOW64's 32-bit, and the engine's libraries stand in SysWOW64 too.
- **WOW64's file system redirection** (`wow64-files.js`): a 32-bit process on a 64-bit machine
  that names `%windir%\System32` reaches `SysWOW64`, except System32's folders both widths share
  (catroot, catroot2, driverstore, drivers\etc, logfiles, spool), and names the 64-bit folder as
  `Sysnative`. It is the process's view of the volume (the filesystem layer's `redirect`), so
  every path it names goes through it - an open, a search, a library's load, a child's image.
  Wow64DisableWow64FsRedirection and its siblings turn it off and back on for the calling
  thread. The volume as the system reaches it - the machine's own folders, what the embedder
  reads and writes, and the Windows Installer's files, a 64-bit service's - goes through no view
  (`unredirected`).
- **WOW64's registry redirection** (`wow64-registry.js`): on a 64-bit machine each process reaches
  the run's registry through its width's view. A 32-bit one's HKLM\SOFTWARE is under
  `Wow6432Node`, but for the keys both widths share (Windows 7's list), and in the classes only
  CLSID, DirectShow, Interface, Media Type and MediaFoundation have a 32-bit view, under
  `Classes\Wow6432Node`. KEY_WOW64_32KEY and KEY_WOW64_64KEY name a view per call, and a key keeps
  the view it was reached through for the keys opened under it. A path that names `Wow6432Node`
  itself is the 32-bit view's key for a process of either width, and one of its own keys opened
  in that view has no 64-bit ones under it, KEY_WOW64_64KEY or not. Every layer of the process gets
  the view, so COM's lookups and the rest read what the process's own calls would. A 64-bit
  machine's own keys are in both views, as its setup writes them (`bothViews`). The Windows
  Installer writes each component's keys where its width's view has them (`registryPath`), as
  the 64-bit service does, and describes the 64-bit machine (`VersionNT64`, `Msix64`,
  `System64Folder`, `ProgramFiles64Folder`; `SystemFolder` is SysWOW64 there).
- **Program Files (x86)**: on a 64-bit machine a 32-bit process's program folders are
  `Program Files (x86)` - SHGetFolderPath's, the `ProgramFiles` variable's, the Windows
  Installer's `ProgramFilesFolder` and the `ProgramFilesDir` its registry view reads - and both
  widths' are named (`ProgramFiles(x86)`, `ProgramW6432`, CSIDL_PROGRAM_FILESX86,
  `ProgramFilesDir (x86)`), as `shellFolders` lays them out for the process's width.
- **A custom action library of the other width** - a 64-bit one in a 32-bit installation, as the
  .NET Framework's x64 package has - runs as Windows Installer runs it: in a custom action server,
  `msiexec.exe -Embedding` of the library's width, which loads it and calls its entry while the
  session stays in the installation (`msi/remote.js`). The installation places a Cellar link in
  the run and gives its location to that child alone. The server calls the session over the
  link, both beside the installation and in a separate worker. A fetched record names its
  database streams. An input record serves ranges on demand during a call. The installation
  releases the link after the server exits.
- **An interface between processes** crosses by what describes it: its type library
  (`oleaut32/marshal.js`), or the proxy and stub MIDL made, whose generated code and format
  strings run over the engine's NDR runtime ([`core/src/layers/win32/rpcrt4/`](../../modules/core/src/layers/win32/rpcrt4/)).
  Memory is each process's width and what is sent has none, so a client and a server of
  different widths reach each other.
- **The Windows Imaging Component** (`windowscodecs.dll`) is the engine's too, its factory a COM
  class as on Windows: its decoders reuse the D3DX and media layers' readers, and a bitmap's
  pixels live in guest memory, since its lock hands the program a pointer into them. The
  `<Interface>_<Method>_Proxy` exports .NET calls go straight to the object's method when the
  object is the engine's and through its vtable when the program wrote it.

- **DirectWrite** (`DWrite.dll`) is a table of the engine's over the same faces gdi32 draws:
  the system collection's files are TrueType tables written from the font engine's measurements,
  a program's own files and loaders are read through their streams, and a glyph run is drawn
  from the browser's glyphs as GDI's text is. A bitmap render target is a gdi32 memory context
  with a DIB section ([`core/src/layers/win32/dwrite/`](../../modules/core/src/layers/win32/dwrite/)).

Where to look in the code: [`core/src/layers/loader/internal/synth.js`](../../modules/core/src/layers/loader/internal/synth.js) (the image),
[`core/src/layers/cpu/internal/thunks.js`](../../modules/core/src/layers/cpu/internal/thunks.js) (the stubs), [`core/src/layers/bridge/`](../../modules/core/src/layers/bridge/) (the bridge), the
tables in `core/src/layers/win32/<dll>/`, the search order in [`core/src/app.js`](../../modules/core/src/app.js)
(`libraryCandidates`, `answeredByEngine`).
